import { spawn, spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'managed-runtime-'));
const port = 7494;
const api = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let logs = '';
const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: root,
  env: {
    ...process.env,
    CONTENT_ENGINE_DATA_DIR: dataDir,
    CONTENT_ENGINE_API_PORT: String(port),
    CONTENT_ENGINE_PYTHON: path.join(root, '.runtime', 'python', 'python.exe'),
    CONTENT_ENGINE_COMFY_BASE_URL: '',
    CONTENT_ENGINE_COMFY_CHECKPOINT: '',
    CONTENT_ENGINE_COMFY_DEVICE: 'directml',
    CONTENT_ENGINE_LOCAL_SERVICES_ROOT: '',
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

async function request(route, body) {
  const response = await fetch(`${api}${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${route}: ${JSON.stringify(data)}`);
  return data;
}

async function start(backend) {
  const data = await request('/api/content-engine/local-comfy/start', { backend });
  if (!data.localComfy.running || !data.localComfy.managed || data.localComfy.runningBackend !== backend) throw new Error(`Backend did not start: ${JSON.stringify(data.localComfy)}`);
  if (!data.localComfy.logTail.includes(backend === 'directml' ? 'Device: privateuseone' : 'Device: cpu')) throw new Error(`Backend device was not confirmed: ${data.localComfy.logTail}`);
  if (!data.configured.comfyImage || !data.settings.CONTENT_ENGINE_COMFY_CHECKPOINT) throw new Error(`Checkpoint was not configured: ${JSON.stringify(data)}`);
  return data;
}

async function listening(targetPort) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: targetPort });
    socket.setTimeout(500);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
  });
}

async function stopManaged() {
  try { await request('/api/content-engine/local-comfy/stop', {}); } catch { /* The server may already be stopped. */ }
}

try {
  let initial;
  for (let attempt = 0; attempt < 160; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`Server exited: ${logs}`);
    try { initial = await request('/api/content-engine/providers'); break; } catch { await delay(250); }
  }
  if (!initial) throw new Error(`Server did not start: ${logs}`);
  if (initial.settings.CONTENT_ENGINE_COMFY_DEVICE !== 'directml') throw new Error('DirectML is not the default managed backend.');
  if (!initial.localComfy.installations.directml.available || !initial.localComfy.installations.cpu.available) throw new Error(`Isolated backends were not detected: ${JSON.stringify(initial.localComfy.installations)}`);

  const invalidResponse = await fetch(`${api}/api/content-engine/providers`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { CONTENT_ENGINE_COMFY_DEVICE: 'cuda' } }),
  });
  if (invalidResponse.status !== 400) throw new Error('Unsupported compute setting was accepted.');

  const directml = await start('directml');
  const startedAt = Date.now();
  const created = await request('/api/content-projects', {
    prompt: 'A lone astronaut discovers a glowing crystal forest beneath Europa’s ice, cinematic wide shot, volumetric blue light, realistic photographic detail',
    contentType: 'short-film', aspectRatio: '16:9', duration: 1, quality: 'draft', reviewMode: false,
    useAiImages: true, imageProvider: 'comfy', videoMode: 'local', providerFallback: false,
  });
  let production;
  let lastProgress = '';
  for (let attempt = 0; attempt < 480; attempt += 1) {
    production = await request(`/api/content-projects/${created.id}`);
    const progress = JSON.stringify(production.progress);
    if (progress !== lastProgress) { console.log(`Managed production: ${progress}`); lastProgress = progress; }
    if (attempt % 20 === 0) {
      const runtime = await request('/api/content-engine/providers');
      await writeFile(path.join(root, 'diagnostics', 'managed-local-runtime-live.json'), JSON.stringify({ production, localComfy: runtime.localComfy }, null, 2));
      console.log(`Managed ComfyUI: ${runtime.localComfy.logTail}`);
    }
    if (production.status !== 'running') break;
    await delay(500);
  }
  await writeFile(path.join(root, 'diagnostics', 'managed-directml-comfy.log'), directml.localComfy.logTail);
  if (production.status !== 'completed' || production.media.aiKeyframeProvider !== 'comfy' || production.media.aiKeyframes !== 1) throw new Error(`Managed GPU production failed: ${JSON.stringify(production)}`);

  const cpu = await start('cpu');
  const stopped = await request('/api/content-engine/local-comfy/stop', {});
  if (stopped.localComfy.running || await listening(8188)) throw new Error('Managed ComfyUI did not stop.');

  const projectRoot = path.join(dataDir, 'content_engine', 'projects', created.id);
  const master = path.join(projectRoot, 'master.mp4');
  const keyframe = path.join(projectRoot, 'frames', 'ai-01.png');
  await copyFile(master, path.join(root, 'diagnostics', 'managed-directml-master.mp4'));
  await copyFile(keyframe, path.join(root, 'diagnostics', 'managed-directml-keyframe.png'));
  const report = {
    defaultBackend: initial.settings.CONTENT_ENGINE_COMFY_DEVICE,
    directml: { runningBackend: directml.localComfy.runningBackend, managed: directml.localComfy.managed, checkpoint: directml.settings.CONTENT_ENGINE_COMFY_CHECKPOINT },
    cpu: { runningBackend: cpu.localComfy.runningBackend, managed: cpu.localComfy.managed },
    invalidBackendRejected: true,
    managedProduction: { id: created.id, status: production.status, aiKeyframes: production.media.aiKeyframes, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), masterBytes: (await stat(master)).size },
    projectRoot,
    servicesStopped: !(await listening(8188)),
  };
  await writeFile(path.join(root, 'diagnostics', 'managed-local-runtime-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  await writeFile(path.join(root, 'diagnostics', 'managed-local-runtime-error.txt'), `${error.stack || error}\n\n${logs}`);
  throw error;
} finally {
  await stopManaged();
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  await delay(500);
  await writeFile(path.join(root, 'diagnostics', 'managed-local-runtime-app.log'), logs);
  if (await listening(8188) || await listening(port)) throw new Error('A validation service is still running.');
}
