import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const python = path.join(root, '.runtime', 'python', 'python.exe');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'ai-content-'));
const apiPort = await findFreePort();
const api = `http://127.0.0.1:${apiPort}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: root,
  env: {
    ...process.env, CONTENT_ENGINE_DATA_DIR: dataDir, CONTENT_ENGINE_API_PORT: String(apiPort), CONTENT_ENGINE_PYTHON: python,
    // Hermetic: nothing is installed, so this suite exercises the zero-install story —
    // deterministic local writing with the procedural motion-design picture engine.
    CONTENT_MACHINE_LLM_BASE_URL: '', CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
    CONTENT_ENGINE_COMFY_BASE_URL: '', CONTENT_ENGINE_COMFY_IMAGE_WORKFLOW: '', CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW: '', CONTENT_ENGINE_LOCAL_SERVICES_ROOT: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (chunk) => { logs += chunk; });
server.stderr.on('data', (chunk) => { logs += chunk; });

async function createProduction() {
  const response = await fetch(`${api}/api/content-projects`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'A luminous explorer crosses an alien crystal forest at dawn', contentType: 'short-film', aspectRatio: '16:9', duration: 1, quality: 'draft', reviewMode: false, useAiImages: false, videoMode: 'local', providerFallback: false }),
  });
  let project = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(project));
  for (let attempt = 0; attempt < 300 && project.status === 'running'; attempt += 1) {
    await delay(300);
    project = await (await fetch(`${api}/api/content-projects/${project.id}`)).json();
  }
  return project;
}

try {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { if ((await fetch(`${api}/api/content-engine/status`)).ok) break; } catch { /* Starting. */ }
    await delay(200);
  }

  // Local-only contract: a remote AI service endpoint can never be configured.
  for (const remote of ['https://api.openai.com/v1', 'http://insecure-remote.example/v1', 'https://api.example.com/v1']) {
    const rejected = await fetch(`${api}/api/content-engine/providers`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { CONTENT_MACHINE_LLM_BASE_URL: remote } }),
    });
    if (rejected.status !== 400) throw new Error(`Remote endpoint was accepted: ${remote}`);
  }
  const untouched = await (await fetch(`${api}/api/content-engine/providers`)).json();
  if (untouched.settings.CONTENT_MACHINE_LLM_BASE_URL) throw new Error('Rejected settings partially changed the active configuration.');
  if (JSON.stringify(untouched).includes('sk-')) throw new Error('Provider API exposed a saved credential.');

  // Legacy credential payloads are ignored and never echoed back.
  const saved = await fetch(`${api}/api/content-engine/providers`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { CONTENT_ENGINE_COMFY_CHECKPOINT: 'must-not-persist' }, workflows: { video: [] }, secrets: { CONTENT_MACHINE_IMAGE_API_KEY: 'never-return-this-credential' }, clearKeys: ['CONTENT_ENGINE_VIDEO_API_KEY'] }),
  });
  if (saved.status !== 400) throw new Error('Invalid workflow was accepted.');
  const savedBody = await saved.json();
  if (JSON.stringify(savedBody).includes('never-return-this-credential')) throw new Error('Provider API exposed a credential payload.');
  const current = await (await fetch(`${api}/api/content-engine/providers`)).json();
  if (current.settings.CONTENT_ENGINE_COMFY_CHECKPOINT === 'must-not-persist') throw new Error('Rejected settings partially changed provider settings.');
  if (JSON.stringify(current).includes('never-return-this-credential') || JSON.stringify(current).includes('test-key')) throw new Error('Provider API exposed a saved credential.');

  // The zero-install story: nothing is configured, so the five agents plan with local
  // intelligence and the picture engine renders its procedural motion-design plates.
  const production = await createProduction();
  if (production.status !== 'completed') throw new Error(`${JSON.stringify(production)}\n${logs}`);
  const media = production.media || {};
  if (media.videoGenerationMode !== 'Local animated keyframes' || media.aiKeyframes !== 0 || media.aiVideoShots.length !== 0) throw new Error(`Procedural local picture engine did not drive the production: ${JSON.stringify(media)}`);
  if (production.package.shots.length !== 1 || production.package.agents.length !== 5) throw new Error(`Unexpected plan: ${JSON.stringify(production.package)}`);
  if (production.package.agents.some((agent) => agent.source !== 'Local intelligence')) throw new Error(`Deterministic offline planning was not used: ${JSON.stringify(production.package.agents)}`);
  if (production.package.generationMode !== 'Original local content + mastering') throw new Error(`Unexpected generation mode: ${production.package.generationMode}`);

  const report = {
    remoteEndpointsRejected: true,
    invalidSettingsRejectedWithoutPartialUpdate: true,
    secretPayloadsIgnored: true,
    zeroInstallProduction: production.id,
    shots: production.package.shots.length,
    agents: production.package.agents.length,
    generationMode: production.package.generationMode,
    videoGenerationMode: media.videoGenerationMode,
    videoBytes: (await stat(path.join(dataDir, 'content_engine', 'projects', production.id, 'master.mp4'))).size,
    offlineDeterministicWriting: true,
  };
  await writeFile(path.join(root, 'diagnostics', 'ai-content-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  await delay(300);
  await rm(dataDir, { recursive: true, force: true });
}