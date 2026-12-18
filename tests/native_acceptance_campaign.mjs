import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const runRootArg = args[args.indexOf('--run-root') + 1];
if (!runRootArg) throw new Error('Use --run-root <directory>.');
const runRoot = path.resolve(root, runRootArg);
const port = Number(args[args.indexOf('--port') + 1]) || 7496;
const dataDir = path.join(runRoot, 'data');
const projectsRoot = path.join(dataDir, 'content_engine', 'projects');
const statePath = path.join(runRoot, 'campaign-state.json');
const reportPath = path.join(runRoot, 'native-acceptance-report.json');
const api = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => new Date().toISOString();
let server;
let state = {
  schema: 'content-engine/native-acceptance-v1', startedAt: now(), updatedAt: now(),
  status: 'running', scenarios: {}, events: [], failures: [], cleanup: null,
};

async function save() {
  state.updatedAt = now();
  const temporary = `${statePath}.tmp`;
  await writeFile(temporary, JSON.stringify(state, null, 2));
  await rename(temporary, statePath);
  await writeFile(reportPath, JSON.stringify(state, null, 2));
}

function event(type, details = {}) {
  state.events.push({ at: now(), type, ...details });
  console.log(JSON.stringify({ at: now(), type, ...details }));
}

function listening(targetPort) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: targetPort });
    socket.setTimeout(400);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
  });
}

async function rawRequest(route, method = 'GET', body) {
  const response = await fetch(`${api}${route}`, {
    method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60000),
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: response.status, ok: response.ok, data };
}

async function request(route, method = 'GET', body) {
  const result = await rawRequest(route, method, body);
  if (!result.ok) throw new Error(`${method} ${route}: ${JSON.stringify(result.data)}`);
  return result.data;
}

async function waitForApi() {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    try { return await request('/api/content-engine/status'); } catch { await delay(250); }
  }
  throw new Error('API startup timed out.');
}

async function launchServer() {
  if (await listening(port) || await listening(8188)) throw new Error(`Ports ${port} and 8188 must be free.`);
  const servicesRoot = path.join(root, '.local-services');
  const output = await open(path.join(runRoot, 'server.log'), 'a');
  server = spawn(process.execPath, ['server/index.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      CONTENT_ENGINE_DATA_DIR: dataDir,
      CONTENT_ENGINE_API_PORT: String(port),
      CONTENT_ENGINE_MAX_CONCURRENCY: '1',
      CONTENT_ENGINE_PYTHON: path.join(root, '.runtime', 'python', 'python.exe'),
      CONTENT_ENGINE_LOCAL_SERVICES_ROOT: servicesRoot,
      CONTENT_ENGINE_INSTALLER_CACHE: path.join(servicesRoot, 'downloads'),
      CONTENT_ENGINE_COMFY_BASE_URL: 'http://127.0.0.1:8188',
      CONTENT_ENGINE_COMFY_CHECKPOINT: 'DreamShaper8_LCM.safetensors',
      CONTENT_ENGINE_COMFY_DEVICE: 'directml',
      CONTENT_ENGINE_COMFY_IMAGE_WORKFLOW: '', CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW: '',
      CONTENT_ENGINE_COMFY_POLL_INTERVAL: '0.25',
      CONTENT_MACHINE_LLM_BASE_URL: 'https://api.openai.com/v1',
      CONTENT_MACHINE_LLM_API_KEY: '', CONTENT_MACHINE_IMAGE_API_KEY: '',
      CONTENT_ENGINE_VIDEO_API_KEY: '', CONTENT_ENGINE_AUDIO_API_KEY: '', RUNWAYML_API_SECRET: '',
      CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
    },
    stdio: ['ignore', output.fd, output.fd], windowsHide: true,
  });
  await output.close();
  state.serverPid = server.pid;
  await save();
  await waitForApi();
  event('server-ready', { pid: server.pid });
}

async function killServer() {
  if (server && server.exitCode === null) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else server.kill('SIGKILL');
  }
  server = null;
  for (let attempt = 0; attempt < 100 && (await listening(port) || await listening(8188)); attempt += 1) await delay(100);
  if (await listening(port) || await listening(8188)) throw new Error('Managed services did not stop.');
}

async function ensureInstallation() {
  let installation = await request('/api/content-engine/local-video/install');
  if (installation.status !== 'ready' || installation.videoModel !== 'ltx2b') {
    installation = await request('/api/content-engine/local-video/install', 'POST', { videoModel: 'ltx2b' });
  }
  while (!['ready', 'error', 'cancelled'].includes(installation.status)) {
    await delay(2000);
    installation = await request('/api/content-engine/local-video/install');
  }
  if (installation.status !== 'ready' || installation.files.some((file) => file.status !== 'verified' || file.receivedBytes !== file.totalBytes)) {
    throw new Error(`Model installation failed: ${JSON.stringify(installation)}`);
  }
  state.modelVerification = {
    model: installation.model, checkpoint: installation.checkpoint,
    files: installation.files.map(({ name, receivedBytes, totalBytes, sha256 }) => ({ name, receivedBytes, totalBytes, sha256 })),
  };
  await save();
  event('model-verified', { model: installation.model });
}

async function createNative(duration, label) {
  const project = await request('/api/content-projects', 'POST', {
    prompt: `${label}: one crimson sailing yacht with coherent white sails travels across turquoise water at golden dawn, realistic live-action motion, no text.`,
    contentType: 'short-film', aspectRatio: '16:9', duration, quality: 'draft', reviewMode: false,
    useAiImages: false, imageProvider: 'comfy', videoMode: 'ai-video', videoProvider: 'comfy', videoModel: 'ltx2b',
    providerFallback: false, referenceStrength: 0.85, subjectAnchorStrength: 0.20, seamBlending: false,
  });
  event('project-created', { label, productionId: project.id, duration });
  return project;
}

async function getProject(id) {
  return request(`/api/content-projects/${id}`);
}

async function waitProject(id, predicate, description, timeoutMs = 1200000) {
  const deadline = Date.now() + timeoutMs;
  let latest;
  let lastLog = 0;
  while (Date.now() < deadline) {
    latest = await getProject(id);
    if (predicate(latest)) return latest;
    if (latest.status === 'failed') throw new Error(`${description}: ${latest.error || JSON.stringify(latest)}`);
    if (Date.now() - lastLog > 10000) {
      console.log(`${id} · ${latest.status} · ${latest.queueState || ''} · ${latest.progress?.message || ''}`);
      lastLog = Date.now();
    }
    await delay(250);
  }
  throw new Error(`Timed out: ${description}; latest=${JSON.stringify(latest)}`);
}

async function sha256(target) {
  return createHash('sha256').update(await readFile(target)).digest('hex');
}

async function validateCompleted(project, duration) {
  const shots = project.media?.aiVideoShots || [];
  if (project.status !== 'completed' || project.media?.videoGenerationMode !== 'ComfyUI AI video' || project.media?.aiVideoWarnings?.length) {
    throw new Error(`Native completion mismatch for ${project.id}.`);
  }
  if (!shots.length || shots.length !== project.package?.shots?.length) throw new Error(`Shot records missing for ${project.id}.`);
  for (const shot of shots) {
    if (shot.provider !== 'ComfyUI' || shot.model !== 'LTX Video 2B 0.9.5' || !/^[a-f0-9]{64}$/.test(shot.workflowSha256 || '') || !/^[a-f0-9]{64}$/.test(shot.directionSha256 || '')) {
      throw new Error(`Native provenance mismatch for ${project.id}, shot ${shot.shot}.`);
    }
  }
  if (Math.abs(project.media.durationSeconds - duration) > 0.2) throw new Error(`Duration mismatch for ${project.id}.`);
  const projectRoot = path.join(projectsRoot, project.id);
  const master = path.join(projectRoot, 'master.mp4');
  const clean = path.join(projectRoot, 'clean-master.mp4');
  const result = {
    productionId: project.id, durationSeconds: project.media.durationSeconds,
    shots: shots.length, nativeFrames: shots.reduce((sum, shot) => sum + (shot.generationFrames || 0), 0),
    masterBytes: (await stat(master)).size, cleanMasterBytes: (await stat(clean)).size,
    masterSha256: await sha256(master), cleanMasterSha256: await sha256(clean),
    continuityWarnings: project.media.continuityWarnings || [],
  };
  if (result.masterSha256 !== result.cleanMasterSha256) throw new Error(`Neutral masters differ for ${project.id}.`);
  return result;
}

async function queueAndRuntimeScenario() {
  const first = await createNative(2, 'Active cancellation and retry');
  const second = await createNative(2, 'Queued cancellation and retry');
  const firstTask = path.join(projectsRoot, first.id, 'clips', 'shot-01.task.json');
  await waitProject(first.id, (project) => project.queueState === 'active' && existsSync(firstTask), 'first native prompt active');
  await waitProject(second.id, (project) => project.queueState === 'queued', 'second native production queued');
  const providerGuard = await rawRequest('/api/content-engine/providers', 'PUT', { settings: { CONTENT_ENGINE_COMFY_DEVICE: 'cpu' } });
  const stopGuard = await rawRequest('/api/content-engine/local-comfy/stop', 'POST', {});
  const startGuard = await rawRequest('/api/content-engine/local-comfy/start', 'POST', { backend: 'directml' });
  const statuses = { providerPut: providerGuard.status, comfyStop: stopGuard.status, comfyStart: startGuard.status };
  if (Object.values(statuses).some((status) => status !== 409)) throw new Error(`Runtime guards failed: ${JSON.stringify(statuses)}`);

  const queuedCancel = await request(`/api/content-projects/${second.id}/cancel`, 'POST');
  if (queuedCancel.status !== 'cancelled' || (await getProject(first.id)).status !== 'running') throw new Error('Queued cancellation affected the active production.');
  const activeCancel = await request(`/api/content-projects/${first.id}/cancel`, 'POST');
  if (activeCancel.status !== 'cancelled') throw new Error('Active production was not cancelled.');
  event('active-and-queued-cancelled', { activeId: first.id, queuedId: second.id, runtimeGuardStatuses: statuses });

  const retryResponses = [];
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const retry = await rawRequest(`/api/content-projects/${first.id}/retry`, 'POST');
    retryResponses.push(retry.status);
    if (retry.ok) {
      if (retry.data.status !== 'running') throw new Error(`Retry accepted without restarting: ${JSON.stringify(retry.data)}`);
      break;
    }
    if (retry.status !== 409 || !/still stopping/.test(retry.data.error || '')) throw new Error(`Unexpected retry failure: ${JSON.stringify(retry)}`);
    await delay(100);
  }
  const firstAfterRetry = await getProject(first.id);
  if (firstAfterRetry.status !== 'running') throw new Error('Active cancellation retry did not restart after the old process stopped.');
  await request(`/api/content-projects/${second.id}/retry`, 'POST');
  const firstCompleted = await waitProject(first.id, (project) => project.status === 'completed', 'active cancellation retry');
  const secondCompleted = await waitProject(second.id, (project) => project.status === 'completed', 'queued cancellation retry');
  state.scenarios.nativeCancellationAndRuntimeGuards = {
    status: 'passed', activeProjectId: first.id, queuedProjectId: second.id,
    queuedCancellationPreservedActive: true, activeCancellationConfirmed: true,
    retriesUsedOriginalProjectIds: true, runtimeGuardStatuses: statuses,
    activeRetryHttpStatuses: retryResponses,
    retryRejectedUntilPreviousProcessReleased: retryResponses.slice(0, -1).every((status) => status === 409),
    completed: [await validateCompleted(firstCompleted, 2), await validateCompleted(secondCompleted, 2)],
  };
  await save();
  event('scenario-passed', { scenario: 'nativeCancellationAndRuntimeGuards' });
}

async function assemblyRecoveryScenario() {
  const created = await createNative(8, 'Final assembly interruption');
  const projectRoot = path.join(projectsRoot, created.id);
  const brandedRendering = path.join(projectRoot, 'master.rendering.mp4');
  const cleanRendering = path.join(projectRoot, 'clean-master.rendering.mp4');
  const deadline = Date.now() + 1200000;
  let assemblyArtifact;
  while (Date.now() < deadline) {
    if (existsSync(brandedRendering) || existsSync(cleanRendering)) {
      assemblyArtifact = existsSync(brandedRendering) ? 'master.rendering.mp4' : 'clean-master.rendering.mp4';
      break;
    }
    const current = await getProject(created.id);
    if (current.status === 'completed') throw new Error('Assembly finished before interruption could be applied.');
    if (current.status === 'failed') throw new Error(current.error || 'Assembly production failed.');
    await delay(10);
  }
  if (!assemblyArtifact) throw new Error('Timed out waiting for final assembly.');
  const clips = ['shot-01.mp4', 'shot-02.mp4'].map((name) => path.join(projectRoot, 'clips', name));
  const before = await Promise.all(clips.map(async (target) => ({ target, size: (await stat(target)).size, mtimeMs: (await stat(target)).mtimeMs, sha256: await sha256(target) })));
  await killServer();
  event('assembly-interrupted', { productionId: created.id, assemblyArtifact });
  await launchServer();
  const recovered = await waitProject(created.id, (project) => project.status === 'completed', 'final assembly recovery');
  const after = await Promise.all(clips.map(async (target) => ({ target, size: (await stat(target)).size, mtimeMs: (await stat(target)).mtimeMs, sha256: await sha256(target) })));
  const clipsReused = before.every((entry, index) => entry.size === after[index].size && entry.mtimeMs === after[index].mtimeMs && entry.sha256 === after[index].sha256);
  if (!clipsReused) throw new Error('Final assembly recovery regenerated completed clips.');
  state.scenarios.finalAssemblyRecovery = {
    status: 'passed', productionId: created.id, assemblyArtifact,
    applicationAndManagedServicesInterrupted: true, completedClipsReused: clipsReused,
    completed: await validateCompleted(recovered, 8),
  };
  await save();
  event('scenario-passed', { scenario: 'finalAssemblyRecovery' });
  return recovered;
}

async function clipCorruptionScenario(recovered) {
  const projectRoot = path.join(projectsRoot, recovered.id);
  const target = path.join(projectRoot, 'clips', 'shot-01.mp4');
  const marker = path.join(projectRoot, 'clips', 'shot-01.complete.json');
  const beforeMarker = JSON.parse(await readFile(marker, 'utf8'));
  const originalSha256 = await sha256(target);
  await killServer();
  await writeFile(target, 'disposable-corruption-fixture');
  const corruptedSha256 = await sha256(target);
  const projectFile = path.join(projectRoot, 'project.json');
  const record = JSON.parse(await readFile(projectFile, 'utf8'));
  record.status = 'running';
  record.queueState = null;
  record.progress = { stage: 'resume', percent: 0, message: 'Disposable corruption recovery fixture' };
  await writeFile(projectFile, JSON.stringify(record, null, 2));
  await launchServer();
  const completed = await waitProject(recovered.id, (project) => project.status === 'completed', 'corrupted clip regeneration');
  const recoveredSha256 = await sha256(target);
  const recoveredMarker = JSON.parse(await readFile(marker, 'utf8'));
  const validCheckpoint = recoveredMarker.sizeBytes === (await stat(target)).size && recoveredMarker.sha256 === recoveredSha256 && recoveredSha256 !== corruptedSha256;
  if (!validCheckpoint || (await stat(target)).size < 1000) throw new Error('Corrupted clip was not safely regenerated and marked.');
  state.scenarios.clipCheckpointCorruption = {
    status: 'passed', productionId: recovered.id, disposableFixture: true,
    originalSha256, corruptedSha256, recoveredSha256,
    originalMarkerRecognizedInvalid: beforeMarker.sha256 === originalSha256 && beforeMarker.sha256 !== corruptedSha256,
    regeneratedCheckpointValid: validCheckpoint,
    completed: await validateCompleted(completed, 8),
  };
  await save();
  event('scenario-passed', { scenario: 'clipCheckpointCorruption' });
}

await mkdir(runRoot, { recursive: true });
await save();
try {
  await launchServer();
  await ensureInstallation();
  await queueAndRuntimeScenario();
  const recovered = await assemblyRecoveryScenario();
  await clipCorruptionScenario(recovered);
  state.status = 'passed';
} catch (error) {
  state.status = 'failed';
  state.failures.push({ at: now(), message: error.stack || String(error) });
  console.error(error.stack || error);
} finally {
  try { await request('/api/content-engine/local-comfy/stop', 'POST', {}); } catch { /* Process-tree cleanup below. */ }
  try { await killServer(); } catch (error) { state.failures.push({ at: now(), message: `Cleanup: ${error.message}` }); state.status = 'failed'; }
  state.cleanup = {
    checkedAt: now(), apiPort: port,
    apiStopped: !(await listening(port)), comfyStopped: !(await listening(8188)),
  };
  state.cleanup.servicesStopped = state.cleanup.apiStopped && state.cleanup.comfyStopped;
  if (!state.cleanup.servicesStopped) state.status = 'failed';
  await save();
  console.log(JSON.stringify({ status: state.status, scenarios: Object.keys(state.scenarios), failures: state.failures, cleanup: state.cleanup, reportPath }, null, 2));
}
