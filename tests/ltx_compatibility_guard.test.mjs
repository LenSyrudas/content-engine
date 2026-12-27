import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalComfyManager } from '../server/local-comfy.mjs';
import { listenOnFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const previous = {
  endpoint: process.env.CONTENT_ENGINE_COMFY_BASE_URL,
  workflow: process.env.CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW,
  servicesRoot: process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT,
};
let registered = false;
let endpoint = '';
const provider = createServer((req, res) => {
  if (req.url === '/system_stats') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ system: { comfyui_version: '0.3.57' }, devices: [] }));
    return;
  }
  if (req.url === '/object_info/ContentEngineLTXVDecodeCPU') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(registered ? { ContentEngineLTXVDecodeCPU: { name: 'ContentEngineLTXVDecodeCPU' } } : {}));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});
let port;

before(async () => {
  port = await listenOnFreePort(provider);
  endpoint = `http://127.0.0.1:${port}`;
  process.env.CONTENT_ENGINE_COMFY_BASE_URL = endpoint;
  process.env.CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW = path.join(root, 'workflows', 'ltx-video-api.json');
  process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT = path.join(root, 'diagnostics', 'no-managed-runtime-required');
});

after(async () => {
  provider.close();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key === 'endpoint' ? 'CONTENT_ENGINE_COMFY_BASE_URL' : key === 'workflow' ? 'CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW' : 'CONTENT_ENGINE_LOCAL_SERVICES_ROOT'];
    else process.env[key === 'endpoint' ? 'CONTENT_ENGINE_COMFY_BASE_URL' : key === 'workflow' ? 'CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW' : 'CONTENT_ENGINE_LOCAL_SERVICES_ROOT'] = value;
  }
});

test('an empty custom-node response fails startup clearly without killing the external endpoint', async () => {
  const manager = createLocalComfyManager({ engineRoot: root, dataRoot: path.join(root, 'diagnostics') });
  await manager.initialize();
  await assert.rejects(manager.start(undefined, 'ltx2b'), /not registered.*invalid_prompt HTTP 400/s);
  assert.equal(manager.state().running, false);
  const response = await fetch(`${endpoint}/system_stats`);
  assert.equal(response.status, 200, 'the external endpoint must be preserved after startup is rejected');
});

test('the same endpoint is reused once the required decoder is registered', async () => {
  registered = true;
  const manager = createLocalComfyManager({ engineRoot: root, dataRoot: path.join(root, 'diagnostics') });
  await manager.initialize();
  const state = await manager.start(undefined, 'ltx2b');
  assert.equal(state.running, true);
  assert.equal(state.external, true, JSON.stringify(state));
  assert.equal(state.managed, false);
  const report = await manager.checkLtxCompatibility();
  assert.equal(report.registered, true);
  assert.equal(report.endpoint, endpoint);
  await manager.stop();
  const response = await fetch(`${endpoint}/system_stats`);
  assert.equal(response.status, 200, 'external service must remain running even after manager stop');
});
