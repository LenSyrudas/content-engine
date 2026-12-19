import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'reliability-api-'));
const port = await findFreePort();
const api = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let server;
let logs = '';

function startServer() {
  logs = '';
  server = spawn(process.execPath, ['server/index.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      CONTENT_ENGINE_DATA_DIR: dataDir,
      CONTENT_ENGINE_API_PORT: String(port),
      CONTENT_ENGINE_MAX_CONCURRENCY: '1',
      CONTENT_MACHINE_LLM_BASE_URL: '',
      CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (chunk) => { logs += chunk; });
  server.stderr.on('data', (chunk) => { logs += chunk; });
}

async function stopServer() {
  if (!server || server.exitCode !== null) return;
  const child = server;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGKILL');
  for (let attempt = 0; attempt < 50 && child.exitCode === null; attempt += 1) await delay(100);
  server = null;
}

async function getProject(id) {
  const response = await fetch(`${api}/api/content-projects/${id}`);
  if (!response.ok) throw new Error(`Project request failed: ${response.status}`);
  return response.json();
}

async function waitFor(id, predicate, description, attempts = 1200) {
  let project;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    project = await getProject(id);
    if (predicate(project)) return project;
    if (project.status === 'failed') throw new Error(`${description}: ${JSON.stringify(project)}\n${logs}`);
    await delay(100);
  }
  throw new Error(`Timed out: ${description}\nLast project state: ${JSON.stringify(project)}\n${logs}`);
}

async function waitForApi() {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (server?.exitCode !== null && server?.exitCode !== undefined) throw new Error(logs);
    try { if ((await fetch(`${api}/api/content-engine/status`)).ok) return; } catch { /* Starting. */ }
    await delay(100);
  }
  throw new Error(`API startup timed out: ${logs}`);
}

async function create(prompt) {
  const response = await fetch(`${api}/api/content-projects`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, contentType: 'short-film', aspectRatio: '16:9', duration: 8, quality: 'draft', reviewMode: false }),
  });
  const project = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(project));
  return project;
}

try {
  startServer();
  await waitForApi();
  const first = await create('A glass submarine drifts through a city of coral');
  const second = await create('A paper moon rises above a tiny mountain village');
  const queued = await waitFor(second.id, (project) => project.queueState === 'queued', 'second job queued');
  const active = await getProject(first.id);
  if (active.status !== 'running' || active.queueState !== 'active') throw new Error(`First job is not the sole active render: ${JSON.stringify(active)}`);
  const status = await (await fetch(`${api}/api/content-engine/status`)).json();
  if (status.queue.active !== 1 || status.queue.queued !== 1) throw new Error(`Queue metrics are wrong: ${JSON.stringify(status.queue)}`);
  const providerGuard = await fetch(`${api}/api/content-engine/providers`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { CONTENT_ENGINE_COMFY_DEVICE: 'cpu' } }),
  });
  const stopGuard = await fetch(`${api}/api/content-engine/local-comfy/stop`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  if (providerGuard.status !== 409 || stopGuard.status !== 409) throw new Error(`Active/queued runtime guards failed: provider=${providerGuard.status}, stop=${stopGuard.status}`);

  const cancelledResponse = await fetch(`${api}/api/content-projects/${second.id}/cancel`, { method: 'POST' });
  const cancelled = await cancelledResponse.json();
  if (!cancelledResponse.ok || cancelled.status !== 'cancelled') throw new Error(JSON.stringify(cancelled));
  if ((await getProject(first.id)).status === 'cancelled') throw new Error('Cancelling a queued job cancelled the active job.');
  await waitFor(first.id, (project) => project.status === 'completed', 'first job completed');

  const retryResponse = await fetch(`${api}/api/content-projects/${second.id}/retry`, { method: 'POST' });
  if (!retryResponse.ok) throw new Error(await retryResponse.text());
  await waitFor(second.id, (project) => project.status === 'completed', 'cancelled job retry completed');

  const recovery = await create('An observatory sails slowly through a field of northern lights');
  const recoveryRoot = path.join(dataDir, 'content_engine', 'projects', recovery.id);
  const completedClip = path.join(recoveryRoot, 'clips', 'shot-01.mp4');
  const completeMarker = path.join(recoveryRoot, 'clips', 'shot-01.complete.json');
  // A visible MP4 may still be between atomic rename and marker commit. Only a
  // marker-backed clip is a completed checkpoint that recovery must reuse.
  await waitFor(recovery.id, () => existsSync(completedClip) && existsSync(completeMarker), 'first recovery checkpoint');
  const before = await stat(completedClip);
  await stopServer();
  await delay(300);
  startServer();
  await waitForApi();
  const recovered = await waitFor(recovery.id, (project) => project.status === 'completed', 'interrupted job resumed');
  const after = await stat(completedClip);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error('Recovery regenerated a previously completed clip.');
  const renderLog = await readFile(path.join(recoveryRoot, 'render.log'), 'utf8');
  if (!renderLog.includes('"status": "completed"')) throw new Error('Recovered render did not report completion.');
  const report = {
    queuedJob: queued.id,
    activeJob: active.id,
    queuedCancellationPreservedActive: true,
    activeQueuedRuntimeChangesRejected: true,
    retryCompleted: true,
    recoveredJob: recovered.id,
    completedClipReused: { size: after.size, mtimeMs: after.mtimeMs },
    queue: status.queue,
  };
  await writeFile(path.join(root, 'diagnostics', 'reliability-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await stopServer();
  await delay(300);
  await rm(dataDir, { recursive: true, force: true });
}
