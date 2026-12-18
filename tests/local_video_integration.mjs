import { spawn, spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'ltx-production-'));
const servicesRoot = path.join(root, '.local-services');
const cacheRoot = path.join(servicesRoot, 'downloads');
const runtimePython = path.join(root, '.runtime', 'python', 'python.exe');
const comfyPython = path.join(servicesRoot, 'comfyui-directml-venv', 'Scripts', 'python.exe');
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

function launch() {
  logs = '';
  server = spawn(process.execPath, ['server/index.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      CONTENT_ENGINE_DATA_DIR: dataDir,
      CONTENT_ENGINE_API_PORT: String(port),
      CONTENT_ENGINE_PYTHON: runtimePython,
      CONTENT_ENGINE_LOCAL_SERVICES_ROOT: servicesRoot,
      CONTENT_ENGINE_INSTALLER_CACHE: cacheRoot,
      CONTENT_ENGINE_COMFY_BASE_URL: 'http://127.0.0.1:8188',
      CONTENT_ENGINE_COMFY_CHECKPOINT: 'DreamShaper8_LCM.safetensors',
      CONTENT_ENGINE_COMFY_DEVICE: 'directml',
      CONTENT_ENGINE_COMFY_IMAGE_WORKFLOW: '',
      CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW: '',
      CONTENT_ENGINE_COMFY_POLL_INTERVAL: '0.25',
      CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
      CONTENT_MACHINE_LLM_API_KEY: '', CONTENT_MACHINE_IMAGE_API_KEY: '',
      CONTENT_ENGINE_VIDEO_API_KEY: '', CONTENT_ENGINE_AUDIO_API_KEY: '', RUNWAYML_API_SECRET: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (chunk) => { logs += chunk; });
  server.stderr.on('data', (chunk) => { logs += chunk; });
}

function killServer() {
  if (!server || server.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else server.kill('SIGTERM');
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

async function waitForApi() {
  for (let attempt = 0; attempt < 160; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`Server exited: ${logs}`);
    try { return await request('/api/content-engine/providers'); } catch { await delay(250); }
  }
  throw new Error(`Server did not start: ${logs}`);
}

async function stopManaged() {
  try { await request('/api/content-engine/local-comfy/stop', 'POST', {}); } catch { /* Already stopped. */ }
}

const watchdog = setTimeout(() => {
  timedOut = true;
  killServer();
  writeFile(path.join(root, 'diagnostics', 'local-video-integration-timeout.txt'), `Test exceeded 285 seconds.\n${logs}`).finally(() => process.exit(1));
}, 285000);

let installation;
let cancelled;
try {
  const initial = await (launch(), waitForApi());
  if (!initial.localComfy.installations.directml.available || initial.localComfy.installations.directml.root !== servicesRoot) throw new Error(`Existing DirectML runtime was not detected: ${JSON.stringify(initial.localComfy)}`);
  if (initial.configured.comfyVideo) throw new Error('Fresh test data unexpectedly discovered a video workflow.');

  await request('/api/content-engine/local-video/install', 'POST');
  cancelled = await request('/api/content-engine/local-video/install', 'DELETE');
  if (cancelled.status !== 'cancelling') throw new Error(`Video cancellation did not begin: ${JSON.stringify(cancelled)}`);
  for (let attempt = 0; attempt < 160; attempt += 1) {
    cancelled = await request('/api/content-engine/local-video/install');
    if (cancelled.status === 'cancelled') break;
    await delay(250);
  }
  if (cancelled.status !== 'cancelled') throw new Error(`Video cancellation did not finish: ${JSON.stringify(cancelled)}`);

  const installStartedAt = Date.now();
  await request('/api/content-engine/local-video/install', 'POST');
  for (let attempt = 0; attempt < 480; attempt += 1) {
    installation = await request('/api/content-engine/local-video/install');
    if (['ready', 'error', 'cancelled'].includes(installation.status)) break;
    await delay(500);
  }
  if (installation?.status !== 'ready') throw new Error(`LTX installation failed: ${JSON.stringify(installation)}`);
  if (installation.files.length !== 2 || installation.files.some((file) => file.status !== 'verified' || file.receivedBytes !== file.totalBytes || !/^[A-F0-9]{64}$/.test(file.sha256))) throw new Error(`Model checksum status is incomplete: ${JSON.stringify(installation.files)}`);
  const installElapsedSeconds = Math.round((Date.now() - installStartedAt) / 1000);

  const installedProviders = await request('/api/content-engine/providers');
  if (!installedProviders.configured.comfyVideo || installedProviders.settings.CONTENT_ENGINE_COMFY_DEVICE !== 'directml') throw new Error('Installed LTX provider was not configured.');
  await stopManaged();
  killServer();
  await delay(1000);
  if (await listening(port)) throw new Error('The first test API did not stop.');

  const restartedProviders = await (launch(), waitForApi());
  if (!restartedProviders.configured.comfyVideo || !restartedProviders.workflows.video) throw new Error(`Installed video workflow was not rediscovered: ${JSON.stringify(restartedProviders)}`);
  const installedWorkflow = JSON.parse(await readFile(path.join(dataDir, 'comfy-video-workflow.json'), 'utf8'));
  if (installedWorkflow['7'].inputs.steps !== '{{steps}}' || installedWorkflow['10'].class_type !== 'ContentEngineLTXVDecodeCPU') throw new Error('The installed native LTX workflow is incomplete.');

  const generationStartedAt = Date.now();
  const created = await request('/api/content-projects', 'POST', {
    prompt: 'A small red sailboat moves through rolling turquoise waves at golden hour. A water-level tracking camera follows the hull as white spray breaks across the bow. Natural realistic motion, cinematic live-action footage, no text.',
    contentType: 'short-film', aspectRatio: '16:9', duration: 1, quality: 'draft', reviewMode: false,
    useAiImages: false, imageProvider: 'comfy', videoMode: 'ai-video', videoProvider: 'comfy', providerFallback: false,
  });
  let production;
  let runtimeGuardsVerified = false;
  for (let attempt = 0; attempt < 480; attempt += 1) {
    production = await request(`/api/content-projects/${created.id}`);
    if (production.status === 'running' && !runtimeGuardsVerified) {
      for (const action of ['start', 'stop']) {
        const response = await fetch(`${api}/api/content-engine/local-comfy/${action}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        });
        const result = await response.json();
        if (response.status !== 409 || !result.error?.includes('production is active')) throw new Error(`Active-job ${action} guard failed: ${response.status} ${JSON.stringify(result)}`);
      }
      runtimeGuardsVerified = true;
    }
    if (production.status !== 'running') break;
    await delay(500);
  }
  const generationElapsedSeconds = Math.round((Date.now() - generationStartedAt) / 1000);
  if (!runtimeGuardsVerified) throw new Error('The active-job runtime guards were not exercised.');
  if (production?.status !== 'completed') throw new Error(`Native video production failed: ${JSON.stringify(production)}\n${logs}`);
  const shot = production.media.aiVideoShots?.[0];
  if (production.media.aiVideoShots?.length !== 1 || shot?.provider !== 'ComfyUI' || shot?.model !== 'LTX Video 2B 0.9.5') throw new Error(`Native provider record is wrong: ${JSON.stringify(production.media)}`);
  if (production.media.videoGenerationMode !== 'ComfyUI AI video' || production.media.aiVideoWarnings?.length || production.media.aiKeyframes) throw new Error(`Production used an unintended fallback: ${JSON.stringify(production.media)}`);
  if (shot.generationWidth !== 384 || shot.generationHeight !== 256 || shot.generationFrames !== 25 || shot.diffusionSteps !== 8) throw new Error(`LTX generation settings were not applied: ${JSON.stringify(shot)}`);

  const projectRoot = path.join(dataDir, 'content_engine', 'projects', created.id);
  const native = path.join(projectRoot, 'clips', 'clean', shot.nativeVideoName);
  const clean = path.join(projectRoot, 'clips', 'clean', 'shot-01.mp4');
  const master = path.join(projectRoot, 'master.mp4');
  for (const target of [native, clean, master]) {
    const bytes = await readFile(target);
    if (bytes.length < 10000 || bytes.subarray(4, 8).toString() !== 'ftyp') throw new Error(`Invalid generated video: ${target}`);
  }
  const nativeDiagnostic = path.join(root, 'diagnostics', 'ltx-production-native.mp4');
  const masterDiagnostic = path.join(root, 'diagnostics', 'ltx-production-master.mp4');
  const contactSheet = path.join(root, 'diagnostics', 'ltx-production-contact-sheet.jpg');
  await copyFile(native, nativeDiagnostic);
  await copyFile(master, masterDiagnostic);
  const inspection = spawnSync(comfyPython, ['-c', `
import av, json, sys
import numpy as np
from PIL import Image, ImageDraw

def inspect(target):
    frames = []
    with av.open(target) as container:
        stream = container.streams.video[0]
        fps = float(stream.average_rate)
        for frame in container.decode(video=0):
            frames.append(frame.to_ndarray(format="rgb24"))
    differences = [float(np.abs(frames[i].astype(np.float32) - frames[i-1].astype(np.float32)).mean()) for i in range(1, len(frames))]
    return {"width": frames[0].shape[1], "height": frames[0].shape[0], "frames": len(frames), "fps": fps, "minimumAdjacentDifference": min(differences), "meanAdjacentDifference": float(np.mean(differences))}, frames
native, frames = inspect(sys.argv[1])
clean, _ = inspect(sys.argv[2])
master, _ = inspect(sys.argv[3])
assert native["width"] == 384 and native["height"] == 256 and native["frames"] == 25 and native["fps"] == 24, native
assert native["minimumAdjacentDifference"] > 0.05, native
assert clean["frames"] >= 24 and master["frames"] >= 24, (clean, master)
selected = [frames[round(i * (len(frames)-1) / 5)] for i in range(6)]
thumbs = [Image.fromarray(frame).resize((384, 256)) for frame in selected]
sheet = Image.new("RGB", (384 * 3, 286 * 2), (12, 16, 20))
draw = ImageDraw.Draw(sheet)
for i, image in enumerate(thumbs):
    x, y = (i % 3) * 384, (i // 3) * 286
    sheet.paste(image, (x, y))
    draw.text((x + 10, y + 264), f"Native LTX frame {round(i * 24 / 5) + 1:02d}", fill=(235, 235, 235))
sheet.save(sys.argv[4], quality=92)
print(json.dumps({"native": native, "clean": clean, "master": master}))
`, native, clean, master, contactSheet], { cwd: root, encoding: 'utf8' });
  if (inspection.status !== 0) throw new Error(`Video inspection failed: ${inspection.stderr}`);
  const videoMetrics = JSON.parse(inspection.stdout.trim().split('\n').pop());
  await stopManaged();
  if (await listening(8188)) throw new Error('Managed ComfyUI did not stop.');

  const report = {
    status: 'passed', projectId: created.id, dataDir,
    installer: { cancellation: cancelled.status, resumedStatus: installation.status, elapsedSeconds: installElapsedSeconds, verifiedFiles: installation.files, restartDiscovery: true },
    production: { status: production.status, elapsedSeconds: generationElapsedSeconds, mode: production.media.videoGenerationMode, warnings: production.media.aiVideoWarnings, proceduralFallback: false, shot },
    videoMetrics,
    artifacts: { native: nativeDiagnostic, master: masterDiagnostic, contactSheet },
    servicesStopped: !(await listening(8188)),
  };
  await writeFile(path.join(root, 'diagnostics', 'local-video-integration-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  await writeFile(path.join(root, 'diagnostics', 'local-video-integration-error.txt'), `${error.stack || error}\n\nInstaller: ${JSON.stringify(installation, null, 2)}\n\n${logs}`);
  throw error;
} finally {
  clearTimeout(watchdog);
  try {
    const current = await request('/api/content-engine/local-video/install');
    if (current.active) await request('/api/content-engine/local-video/install', 'DELETE');
  } catch { /* Already stopped. */ }
  await stopManaged();
  killServer();
  await delay(1000);
  await writeFile(path.join(root, 'diagnostics', 'local-video-integration-app.log'), logs);
  if (!timedOut && (await listening(8188) || await listening(port))) throw new Error('A native-video validation service is still running.');
}
