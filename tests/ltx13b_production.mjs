import { spawn, spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const diagnostics = path.join(root, 'diagnostics', 'quality-upgrade');
const dataDir = await mkdtemp(path.join(diagnostics, 'ltx13b-production-data-'));
const servicesRoot = path.join(root, '.local-services');
// Fixed app port 7498 is part of the documented managed-port contract (release/verify_2_9_0.py
// managed_ports): this suite stays its sole owner; cinema_benchmark.mjs now takes an OS-assigned
// port instead. Run it alone.
const port = 7498;
const api = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let server;
let logs = '';
let installation;

function listening(targetPort) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: targetPort });
    socket.setTimeout(400);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
  });
}

async function request(route, method = 'GET', body) {
  const response = await fetch(`${api}${route}`, {
    method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${method} ${route}: ${JSON.stringify(data)}`);
  return data;
}

function launch() {
  server = spawn(process.execPath, ['server/index.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      CONTENT_ENGINE_DATA_DIR: dataDir,
      CONTENT_ENGINE_API_PORT: String(port),
      CONTENT_ENGINE_PYTHON: path.join(root, '.runtime', 'python', 'python.exe'),
      CONTENT_ENGINE_LOCAL_SERVICES_ROOT: servicesRoot,
      CONTENT_ENGINE_INSTALLER_CACHE: path.join(servicesRoot, 'downloads'),
      CONTENT_ENGINE_COMFY_BASE_URL: 'http://127.0.0.1:8188',
      CONTENT_ENGINE_COMFY_CHECKPOINT: 'DreamShaper8_LCM.safetensors',
      CONTENT_ENGINE_COMFY_DEVICE: 'directml',
      CONTENT_ENGINE_COMFY_IMAGE_WORKFLOW: '',
      CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW: '',
      CONTENT_ENGINE_COMFY_POLL_INTERVAL: '0.25',
      CONTENT_MACHINE_LLM_BASE_URL: 'https://api.openai.com/v1',
      CONTENT_MACHINE_LLM_API_KEY: '', CONTENT_MACHINE_IMAGE_API_KEY: '',
      CONTENT_ENGINE_VIDEO_API_KEY: '', CONTENT_ENGINE_AUDIO_API_KEY: '', RUNWAYML_API_SECRET: '',
      CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  server.stdout.on('data', (chunk) => { logs = `${logs}${chunk}`.slice(-60000); });
  server.stderr.on('data', (chunk) => { logs = `${logs}${chunk}`.slice(-60000); });
}

function killServer() {
  if (!server || server.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else server.kill('SIGTERM');
}

async function waitForApi() {
  for (let attempt = 0; attempt < 160; attempt += 1) {
    try { return await request('/api/content-engine/providers'); } catch { await delay(250); }
  }
  throw new Error(`Server did not start: ${logs}`);
}

async function stopManaged() {
  try { await request('/api/content-engine/local-comfy/stop', 'POST', {}); } catch { /* Already stopped. */ }
}

const watchdog = setTimeout(() => {
  writeFile(path.join(diagnostics, 'ltx13b-production-timeout.txt'), `Test exceeded 30 minutes.\n${logs}`).finally(() => {
    killServer();
    process.exit(1);
  });
}, 1800000);

try {
  if (await listening(8188)) throw new Error('Port 8188 must be free before the managed production test.');
  const initial = await (launch(), waitForApi());
  if (!initial.localComfy.installations.directml.available) throw new Error('The DirectML runtime was not detected.');
  installation = await request('/api/content-engine/local-video/install', 'POST', { videoModel: 'ltx13b' });
  if (installation.videoModel !== 'ltx13b' || installation.totalBytes !== 25482121164) throw new Error(`Wrong 13B installation selection: ${JSON.stringify(installation)}`);
  const installStartedAt = Date.now();
  for (let attempt = 0; attempt < 600; attempt += 1) {
    installation = await request('/api/content-engine/local-video/install');
    if (['ready', 'error', 'cancelled'].includes(installation.status)) break;
    await delay(500);
  }
  if (installation.status !== 'ready' || installation.files.length !== 2 || installation.files.some((file) => file.status !== 'verified' || file.receivedBytes !== file.totalBytes)) throw new Error(`13B installation failed: ${JSON.stringify(installation)}`);
  const providers = await request('/api/content-engine/providers');
  if (!providers.localVideoInstall.models.ltx2b.installed || !providers.localVideoInstall.models.ltx13b.installed) throw new Error(`Installing 13B did not retain both models: ${JSON.stringify(providers.localVideoInstall.models)}`);
  const installedWorkflow = JSON.parse(await readFile(path.join(dataDir, 'comfy-video-workflow.json'), 'utf8'));
  if (installedWorkflow['1'].inputs.ckpt_name !== 'ltxv-13b-0.9.8-distilled-fp8.safetensors' || installedWorkflow['15'].class_type !== 'ContentEngineLTXDirectMLFP32') throw new Error('The production 13B workflow was not installed.');
  const installElapsedSeconds = Math.round((Date.now() - installStartedAt) / 1000);

  const generationStartedAt = Date.now();
  const created = await request('/api/content-projects', 'POST', {
    prompt: 'A full-size crimson sailing yacht with white sails travels through detailed turquoise water at golden dawn. Photorealistic live-action footage, coherent rigging and natural reflections, no text.',
    contentType: 'short-film', aspectRatio: '16:9', duration: 2, quality: 'cinema', reviewMode: true,
    useAiImages: false, imageProvider: 'comfy', videoMode: 'ai-video', videoProvider: 'comfy', videoModel: 'ltx13b', providerFallback: false,
  });
  let production;
  for (let attempt = 0; attempt < 240; attempt += 1) {
    production = await request(`/api/content-projects/${created.id}`);
    if (production.status !== 'running') break;
    await delay(500);
  }
  if (production?.status !== 'awaiting-approval') throw new Error(`13B planning failed: ${JSON.stringify(production)}\n${logs}`);
  const directedPackage = structuredClone(production.package);
  Object.assign(directedPackage.shots[0], {
    visual_prompt: 'One full-size crimson sailing yacht with white sails on detailed turquoise water at golden dawn, photorealistic live-action, natural reflections, no text.',
    shot_size: 'medium', camera_angle: 'three-quarter front', subject_placement: 'right third', screen_direction: 'left-to-right',
    camera: 'Slow locked-off observation with no zoom', motion: 'The yacht sails steadily from left to right', continuity_mode: 'previous-and-anchor', seed: 1729,
  });
  Object.assign(directedPackage.shots[1], {
    visual_prompt: 'The same full-size crimson sailing yacht with white sails on detailed turquoise water at golden dawn, photorealistic live-action, natural reflections, no text.',
    shot_size: 'wide establishing', camera_angle: 'three-quarter rear', subject_placement: 'left third', screen_direction: 'right-to-left',
    camera: 'High slow lateral dolly with no zoom', motion: 'The yacht sails steadily from right to left', continuity_mode: 'previous-and-anchor', seed: 987654321,
  });
  production = await request(`/api/content-projects/${created.id}/package`, 'PUT', { package: directedPackage });
  if (production.package.shots[0].seed !== 1729 || production.package.shots[1].camera_angle !== 'three-quarter rear') throw new Error('Directed camera contracts were not saved.');
  await request(`/api/content-projects/${created.id}/approve`, 'POST', { package: production.package });
  const providerGuard = await fetch(`${api}/api/content-engine/providers`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { CONTENT_ENGINE_COMFY_DEVICE: 'cpu' } }),
  });
  const stopGuard = await fetch(`${api}/api/content-engine/local-comfy/stop`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  if (providerGuard.status !== 409 || stopGuard.status !== 409) throw new Error(`Active production runtime guards failed: provider=${providerGuard.status}, stop=${stopGuard.status}`);
  const runtimeGuards = { providerChangeRejected: providerGuard.status === 409, comfyStopRejected: stopGuard.status === 409 };
  for (let attempt = 0; attempt < 3600; attempt += 1) {
    production = await request(`/api/content-projects/${created.id}`);
    if (production.status !== 'running') break;
    await delay(500);
  }
  if (production?.status !== 'completed') throw new Error(`13B production failed: ${JSON.stringify(production)}\n${logs}`);
  const shots = production.media.aiVideoShots;
  if (shots?.length !== 2 || shots.some((shot) => shot.model !== 'LTX Video 13B 0.9.8 distilled' || shot.diffusionSteps !== 8 || shot.generationFrames !== 25 || shot.generationWidth !== 768 || shot.generationHeight !== 512)) throw new Error(`Wrong production model metadata: ${JSON.stringify(shots)}`);
  if (shots[0].referenceGuided || !shots[1].referenceGuided || shots[1].referenceSource !== 'previous-shot-final-frame' || !shots[1].subjectAnchorGuided || production.media.aiVideoWarnings.length) throw new Error(`Reference-guided production was not applied: ${JSON.stringify(production.media)}`);
  for (let index = 0; index < shots.length; index += 1) {
    const shot = shots[index];
    const directed = directedPackage.shots[index];
    if (shot.generationSeed !== directed.seed || !shot.cameraDirection?.includes(directed.shot_size) || !shot.cameraDirection?.includes(directed.camera_angle) || !shot.cameraDirection?.includes(directed.subject_placement) || !shot.cameraDirection?.includes(directed.screen_direction) || !/^[a-f0-9]{64}$/.test(shot.directionSha256) || shot.workflowIdentity !== 'ltx-video-13b-api.json' || !/^[a-f0-9]{64}$/.test(shot.workflowSha256) || shot.checkpointName !== 'ltxv-13b-0.9.8-distilled-fp8.safetensors') {
      throw new Error(`Camera or provenance contract missing from shot ${index + 1}: ${JSON.stringify(shot)}`);
    }
  }
  const runtime = (await request('/api/content-engine/providers')).localComfy;
  if (!runtime.managed || runtime.runningVideoProfile !== 'ltx13b') throw new Error(`The 13B runtime profile was not retained: ${JSON.stringify(runtime)}`);
  const projectRoot = path.join(dataDir, 'content_engine', 'projects', created.id);
  const artifacts = [];
  for (let index = 1; index <= 2; index += 1) {
    const native = path.join(projectRoot, 'clips', 'clean', `shot-${String(index).padStart(2, '0')}-native.mp4`);
    const target = path.join(diagnostics, `production-13b-shot-${String(index).padStart(2, '0')}.mp4`);
    const bytes = await readFile(native);
    if (bytes.length < 10000 || bytes.subarray(4, 8).toString() !== 'ftyp') throw new Error(`Invalid native 13B shot: ${native}`);
    await copyFile(native, target);
    artifacts.push(target);
  }
  const generationElapsedSeconds = Math.round((Date.now() - generationStartedAt) / 1000);
  await stopManaged();
  if (await listening(8188)) throw new Error('Managed ComfyUI did not stop.');
  const report = {
    status: 'passed', projectId: created.id, dataDir,
    installer: { model: installation.model, videoModel: installation.videoModel, totalBytes: installation.totalBytes, elapsedSeconds: installElapsedSeconds, files: installation.files, retainedModels: providers.localVideoInstall.models },
    production: { elapsedSeconds: generationElapsedSeconds, status: production.status, quality: created.quality || 'cinema', directedShots: directedPackage.shots.map((shot) => ({ shot_size: shot.shot_size, camera_angle: shot.camera_angle, subject_placement: shot.subject_placement, screen_direction: shot.screen_direction, continuity_mode: shot.continuity_mode, seed: shot.seed })), shots, referenceGuided: shots[1].referenceGuided, subjectAnchorGuided: shots[1].subjectAnchorGuided },
    runtimeGuards,
    runtime: { managed: runtime.managed, profile: runtime.runningVideoProfile }, artifacts, servicesStopped: true,
  };
  await writeFile(path.join(diagnostics, 'ltx13b-production-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  await writeFile(path.join(diagnostics, 'ltx13b-production-error.txt'), `${error.stack || error}\n\nInstaller: ${JSON.stringify(installation, null, 2)}\n\n${logs}`);
  throw error;
} finally {
  clearTimeout(watchdog);
  await stopManaged();
  killServer();
  await delay(1000);
  await writeFile(path.join(diagnostics, 'ltx13b-production-app.log'), logs);
  if (await listening(8188) || await listening(port)) throw new Error('A production-test service is still running.');
}
