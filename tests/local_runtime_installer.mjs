import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testRoot = await mkdtemp(path.join(root, 'diagnostics', 'fresh-install-'));
const dataDir = path.join(testRoot, 'data');
const targetRoot = path.join(testRoot, 'local-services');
const cacheRoot = path.join(root, '.local-services', 'downloads');
const port = await findFreePort();
const api = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let logs = '';
let server;
let timedOut = false;

function listening(targetPort) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: targetPort });
    socket.setTimeout(500);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
  });
}

function killServer() {
  if (!server || server.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else server.kill('SIGTERM');
}

const watchdog = setTimeout(() => {
  timedOut = true;
  killServer();
  writeFile(path.join(root, 'diagnostics', 'local-runtime-installer-timeout.txt'), `Test exceeded 280 seconds.\n${logs}`).finally(() => process.exit(1));
}, 280000);

server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: root,
  env: {
    ...process.env,
    CONTENT_ENGINE_DATA_DIR: dataDir,
    CONTENT_ENGINE_API_PORT: String(port),
    CONTENT_ENGINE_PYTHON: path.join(root, '.runtime', 'python', 'python.exe'),
    CONTENT_ENGINE_LOCAL_SERVICES_ROOT: targetRoot,
    CONTENT_ENGINE_INSTALLER_CACHE: cacheRoot,
    CONTENT_ENGINE_COMFY_BASE_URL: '',
    CONTENT_ENGINE_COMFY_CHECKPOINT: '',
    CONTENT_ENGINE_COMFY_DEVICE: 'directml',
    CONTENT_ENGINE_COMFY_IMAGE_WORKFLOW: '',
    CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW: '',
    CONTENT_ENGINE_COMFY_POLL_INTERVAL: '0.5',
    CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
    CONTENT_MACHINE_LLM_API_KEY: '',
    CONTENT_MACHINE_IMAGE_API_KEY: '',
    CONTENT_ENGINE_VIDEO_API_KEY: '',
    CONTENT_ENGINE_AUDIO_API_KEY: '',
    RUNWAYML_API_SECRET: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', (chunk) => { logs += chunk; });
server.stderr.on('data', (chunk) => { logs += chunk; });

async function request(route, method = 'GET', body) {
  const response = await fetch(`${api}${route}`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${method} ${route}: ${JSON.stringify(data)}`);
  return data;
}

async function installerState() {
  return request('/api/content-engine/local-comfy/install');
}

async function stopManaged() {
  try { await request('/api/content-engine/local-comfy/stop', 'POST', {}); } catch { /* The server may already be stopped. */ }
}

async function hashFile(target) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(target)) hash.update(chunk);
  return hash.digest('hex').toUpperCase();
}

try {
  let initial;
  for (let attempt = 0; attempt < 160; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`Server exited: ${logs}`);
    try { initial = await request('/api/content-engine/providers'); break; } catch { await delay(250); }
  }
  if (!initial) throw new Error(`Server did not start: ${logs}`);
  if (initial.localComfy.installations.directml.root === targetRoot) throw new Error('The fresh target unexpectedly contains DirectML.');
  if (initial.localComfyInstall.active) throw new Error('An installer was already active.');

  await request('/api/content-engine/local-comfy/install', 'POST');
  const cancelling = await request('/api/content-engine/local-comfy/install', 'DELETE');
  if (!cancelling.active || cancelling.status !== 'cancelling') throw new Error(`Cancellation did not begin: ${JSON.stringify(cancelling)}`);
  let cancelled;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    cancelled = await installerState();
    if (cancelled.status === 'cancelled') break;
    await delay(250);
  }
  if (cancelled?.status !== 'cancelled') throw new Error(`Cancellation did not finish: ${JSON.stringify(cancelled)}`);

  const installStartedAt = Date.now();
  await request('/api/content-engine/local-comfy/install', 'POST');
  let installation;
  for (let attempt = 0; attempt < 520; attempt += 1) {
    installation = await installerState();
    if (['ready', 'error', 'cancelled'].includes(installation.status)) break;
    await delay(500);
  }
  await writeFile(path.join(root, 'diagnostics', 'local-runtime-installer-status.json'), JSON.stringify(installation, null, 2));
  await writeFile(path.join(root, 'diagnostics', 'local-runtime-installer.log'), installation?.logTail || logs);
  if (installation?.status !== 'ready') throw new Error(`Fresh installation failed: ${JSON.stringify(installation)}`);
  const installElapsedSeconds = Math.round((Date.now() - installStartedAt) / 1000);

  const providers = await request('/api/content-engine/providers');
  if (!providers.localComfy.installations.directml.available || providers.localComfy.installations.directml.root !== targetRoot) throw new Error(`Fresh DirectML target was not detected: ${JSON.stringify(providers.localComfy)}`);
  if (!providers.localComfy.checkpoints.includes('DreamShaper8_LCM.safetensors')) throw new Error('The installed image checkpoint was not discovered.');
  if (!providers.configured.comfyImage || providers.settings.CONTENT_ENGINE_COMFY_CHECKPOINT !== 'DreamShaper8_LCM.safetensors') throw new Error('The installed checkpoint was not selected.');

  const imageWorkflow = {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'DreamShaper8_LCM.safetensors' } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}', clip: ['1', 1] } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: '{{negative_prompt}}', clip: ['1', 1] } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width: 768, height: 512, batch_size: 1 } },
    '3': { class_type: 'KSampler', inputs: { seed: '{{seed}}', steps: 6, cfg: 1.5, sampler_name: 'lcm', scheduler: 'sgm_uniform', denoise: 1, model: ['1', 0], positive: ['2', 0], negative: ['4', 0], latent_image: ['5', 0] } },
    '6': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['1', 2] } },
    '7': { class_type: 'SaveImage', inputs: { filename_prefix: 'ContentEngineFreshInstall', images: ['6', 0] } },
  };
  await request('/api/content-engine/providers', 'PUT', { workflows: { image: imageWorkflow } });

  const directml = await request('/api/content-engine/local-comfy/start', 'POST', { backend: 'directml' });
  if (!directml.localComfy.running || !directml.localComfy.managed || directml.localComfy.runningBackend !== 'directml') throw new Error(`DirectML did not start: ${JSON.stringify(directml.localComfy)}`);
  if (!directml.localComfy.logTail.includes('Device: privateuseone')) throw new Error(`DirectML device was not confirmed: ${directml.localComfy.logTail}`);
  await writeFile(path.join(root, 'diagnostics', 'fresh-install-directml-comfy.log'), directml.localComfy.logTail);

  const generationStartedAt = Date.now();
  const created = await request('/api/content-projects', 'POST', {
    prompt: 'A lone astronaut discovers a glowing crystal forest beneath Europa’s ice, cinematic wide shot, volumetric blue light, realistic photographic detail',
    contentType: 'short-film', aspectRatio: '16:9', duration: 1, quality: 'draft', reviewMode: false,
    useAiImages: true, imageProvider: 'comfy', videoMode: 'local', providerFallback: false,
  });
  let production;
  for (let attempt = 0; attempt < 480; attempt += 1) {
    production = await request(`/api/content-projects/${created.id}`);
    if (production.status !== 'running') break;
    await delay(500);
  }
  if (production?.status !== 'completed' || production.media.aiKeyframeProvider !== 'comfy' || production.media.aiKeyframes !== 1) throw new Error(`Fresh-install GPU production failed: ${JSON.stringify(production)}`);
  const generationElapsedSeconds = Math.round((Date.now() - generationStartedAt) / 1000);

  const projectRoot = path.join(dataDir, 'content_engine', 'projects', created.id);
  const master = path.join(projectRoot, 'master.mp4');
  const keyframe = path.join(projectRoot, 'frames', 'ai-01.png');
  const installedCheckpoint = path.join(targetRoot, 'ComfyUI', 'models', 'checkpoints', 'DreamShaper8_LCM.safetensors');
  const keyframeBytes = await readFile(keyframe);
  if (keyframeBytes.length < 10000 || keyframeBytes.subarray(1, 4).toString() !== 'PNG') throw new Error('The generated keyframe is not a valid non-empty PNG.');
  const checkpointSha256 = await hashFile(installedCheckpoint);
  if (checkpointSha256 !== 'A4F3E1526C5DC4FCBE342F5C410D83AE202C7A415FCEFCBB92E0F93FCD0A87C3') throw new Error('Installed checkpoint checksum does not match the pinned model.');
  await copyFile(master, path.join(root, 'diagnostics', 'fresh-install-directml-master.mp4'));
  await copyFile(keyframe, path.join(root, 'diagnostics', 'fresh-install-directml-keyframe.png'));
  await stopManaged();
  if (await listening(8188)) throw new Error('Managed ComfyUI did not stop.');

  const report = {
    status: 'passed',
    freshTarget: targetRoot,
    cancellation: { status: cancelled.status, verified: true },
    installation: {
      status: installation.status,
      elapsedSeconds: installElapsedSeconds,
      comfyVersion: installation.comfyVersion,
      checkpoint: installation.checkpoint,
      checkpointBytes: (await stat(installedCheckpoint)).size,
      checkpointSha256,
      directmlDetected: providers.localComfy.installations.directml.available,
      verifiedDownloadCache: cacheRoot,
      note: 'The isolated target was newly installed using the verified local artifact cache; this test did not redownload every artifact from the internet.',
    },
    directml: { managed: directml.localComfy.managed, runningBackend: directml.localComfy.runningBackend, device: 'privateuseone' },
    production: { id: created.id, status: production.status, aiKeyframes: production.media.aiKeyframes, provider: production.media.aiKeyframeProvider, elapsedSeconds: generationElapsedSeconds, keyframeBytes: keyframeBytes.length, masterBytes: (await stat(master)).size },
    servicesStopped: !(await listening(8188)),
  };
  await writeFile(path.join(root, 'diagnostics', 'local-runtime-installer-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  let installation;
  try { installation = await installerState(); } catch { installation = null; }
  await writeFile(path.join(root, 'diagnostics', 'local-runtime-installer-error.txt'), `${error.stack || error}\n\nInstaller: ${JSON.stringify(installation, null, 2)}\n\n${logs}`);
  throw error;
} finally {
  clearTimeout(watchdog);
  try {
    const current = await installerState();
    if (current.active) await request('/api/content-engine/local-comfy/install', 'DELETE');
  } catch { /* The server may already be stopped. */ }
  await stopManaged();
  killServer();
  await delay(750);
  await writeFile(path.join(root, 'diagnostics', 'local-runtime-installer-app.log'), logs);
  if (!timedOut && (await listening(8188) || await listening(port))) throw new Error('A fresh-install validation service is still running.');
}
