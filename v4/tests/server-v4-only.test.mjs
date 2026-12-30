import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(base, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return { status: response.status, body: await response.json() };
    } catch { /* still starting */ }
    await sleep(200);
  }
  throw new Error('v4-only server did not become healthy.');
}

test('v4-only server mode (packaged app) serves health + v4 routes without legacy v3 modules', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-server-only-'));
  const dataDir = path.join(temporary, 'data');
  const v4DataDir = path.join(temporary, 'v4-data');
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, 'server', 'index.mjs')], {
    cwd: root,
    env: {
      ...process.env,
      CONTENT_ENGINE_API_PORT: String(port),
      CONTENT_ENGINE_DATA_DIR: dataDir,
      CONTENT_ENGINE_V4_DATA_DIR: v4DataDir,
      CONTENT_ENGINE_ENGINE_ROOT: root,
      CONTENT_ENGINE_V4_ONLY: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await sleep(200);
    await rm(temporary, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  const health = await waitForHealth(base).catch((error) => { throw new Error(`${error.message}\n${output}`); });
  assert.equal(health.status, 200);
  assert.equal(health.body.ready, true);
  assert.equal(health.body.engine, 'content-engine-v4');
  assert.equal(health.body.v4, true);

  const state = await (await fetch(`${base}/api/v4/state`)).json();
  assert.equal(state.models.length, 5);
  assert.match(state.runtime.runtimeId, /^(rocm|cuda)-/);
  assert.ok(['rocm', 'cuda'].includes(state.runtime.backend));
  assert.equal(state.engine.running, false);
  assert.equal(typeof state.engine.lowVram, 'boolean');

  const story = await fetch(`${base}/api/v4/story/plan`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ brief: 'A lighthouse keeper opens the door at dusk.' }) });
  assert.equal(story.status, 200);
  assert.equal((await story.json()).spec.shots.length, 4);

  const projects = await fetch(`${base}/api/v4/projects`);
  assert.equal(projects.status, 200);
  assert.deepEqual((await projects.json()).projects, []);

  // Legacy v3 routes are not registered in the packaged (v4-only) server.
  assert.equal((await fetch(`${base}/api/content-projects`)).status, 404);
  assert.equal((await fetch(`${base}/api/studio/assets`)).status, 404);
});
