import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'content-api-'));
const port = await findFreePort();
const api = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: root,
  env: { ...process.env, CONTENT_ENGINE_DATA_DIR: dataDir, CONTENT_ENGINE_API_PORT: String(port), CONTENT_MACHINE_LLM_BASE_URL: '', CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (chunk) => { logs += chunk; });
server.stderr.on('data', (chunk) => { logs += chunk; });

async function waitFor(url, predicate, attempts = 120) {
  let value;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const response = await fetch(url);
    value = await response.json();
    if (predicate(value)) return value;
    if (value.status === 'failed') throw new Error(JSON.stringify(value));
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${url}: ${JSON.stringify(value)}`);
}

try {
  let ready = false;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (server.exitCode !== null) throw new Error(logs);
    try {
      const response = await fetch(`${api}/api/content-engine/status`);
      if (response.ok) { ready = true; break; }
    } catch { /* Wait for the listener. */ }
    await delay(200);
  }
  if (!ready) throw new Error(`Content API did not start: ${logs}`);
  const status = await (await fetch(`${api}/api/content-engine/status`)).json();
  if (status.agents.length !== 5) throw new Error('The production team must contain five agents.');

  const createdResponse = await fetch(`${api}/api/content-projects`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'A lighthouse signals to a ship among the stars', contentType: 'short-film', aspectRatio: '9:16', duration: 8, style: 'cinematic', quality: 'draft', useAiImages: false, reviewMode: false }),
  });
  let project = await createdResponse.json();
  if (!createdResponse.ok) throw new Error(JSON.stringify(project));
  project = await waitFor(`${api}/api/content-projects/${project.id}`, (value) => value.status === 'completed');
  if (project.package.agents.length !== 5 || project.package.shots.length !== 4) throw new Error('Incomplete production package.');
  for (const asset of ['download', 'poster', 'captions', 'package', 'manifest', 'score']) {
    const response = await fetch(`${api}/api/content-projects/${project.id}/${asset}`);
    if (!response.ok || (await response.arrayBuffer()).byteLength < 50) throw new Error(`Invalid asset: ${asset}`);
  }
  const video = await fetch(`${api}${project.videoUrl}`);
  if (!video.ok || (await video.arrayBuffer()).byteLength < 1000) throw new Error('Standalone master video is invalid.');
  const report = { production: project.id, agents: project.package.agents.length, shots: project.package.shots.length, durationSeconds: project.media.durationSeconds, standalone: true };
  await import('node:fs/promises').then(({ writeFile }) => writeFile(path.join(root, 'diagnostics', 'content-engine-api-result.json'), JSON.stringify(report, null, 2)));
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  await delay(300);
  await rm(dataDir, { recursive: true, force: true });
}
