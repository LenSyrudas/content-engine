import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createEngineSupervisor } from '../server/engine-supervisor.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const FAKE_ENGINE = `import json, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(sys.argv[sys.argv.index('--port') + 1])
INTERRUPTED = 0

class Handler(BaseHTTPRequestHandler):
    def _json(self, status, body):
        payload = json.dumps(body).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        if self.path == '/system_stats':
            self._json(200, {'system': {'comfyui_version': '0.48.2'}, 'devices': []})
            return
        if self.path == '/interrupted':
            self._json(200, {'count': INTERRUPTED})
            return
        if self.path.startswith('/history/'):
            prompt_id = self.path.rsplit('/', 1)[-1]
            if prompt_id == 'slow-prompt-1':
                self._json(200, {})
                return
            self._json(200, {prompt_id: {'status': {'status_str': 'success', 'completed': True, 'messages': []}, 'outputs': {'10': {'images': [{'filename': 'frame_00001_.png', 'subfolder': '', 'type': 'output'}]}}}})
            return
        self._json(404, {'error': 'not found'})

    def do_POST(self):
        global INTERRUPTED
        if self.path == '/interrupt':
            INTERRUPTED += 1
            self._json(200, {'ok': True})
            return
        if self.path == '/prompt':
            length = int(self.headers.get('Content-Length', 0))
            data = json.loads(self.rfile.read(length))
            text = json.dumps(data.get('prompt', {}))
            prompt_id = 'slow-prompt-1' if 'SlowNode' in text else 'fake-prompt-1'
            self._json(200, {'prompt_id': prompt_id, 'number': 1, 'node_errors': {}, 'received_nodes': len(data.get('prompt', {}))})
            return
        self._json(404, {'error': 'not found'})

    def log_message(self, *args):
        pass

ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
`;

test('engine supervisor boots the hidden engine on an app-owned loopback port, runs a prompt and stops', async (t) => {
  const probe = spawnSync('python', ['--version'], { encoding: 'utf8', windowsHide: true });
  if (probe.status !== 0) { t.skip('python is unavailable'); return; }
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-supervisor-'));
  const engineDir = path.join(temporary, 'engine-source');
  await mkdir(engineDir, { recursive: true });
  await writeFile(path.join(engineDir, 'main.py'), FAKE_ENGINE);
  const runtime = { ensureReady: async () => ({ verified: true }), launchInfo: () => ({ python: 'python', engineDir }) };
  const supervisor = createEngineSupervisor({ dataRoot: temporary, runtime, readyTimeoutMs: 30000, pollMs: 150 });
  t.after(() => supervisor.stop().catch(() => {}));
  const started = await supervisor.start();
  assert.equal(started.running, true);
  assert.ok(started.port > 0 && started.port !== 8188, `expected an ephemeral port, got ${started.port}`);
  assert.equal(started.endpoint, `http://127.0.0.1:${started.port}`);
  const yaml = await readFile(started.modelConfigPath, 'utf8');
  assert.match(yaml, /content_engine_v4:/);
  assert.ok(yaml.includes(path.join(temporary, 'v4', 'models').replace(/\\/g, '/').replace(/'/g, "''")));
  assert.ok(yaml.includes('latent_upscale_models: latent_upscale_models'));
  assert.ok(yaml.includes('extra_model') === false);

  const result = await supervisor.runPrompt({ '1': { class_type: 'FakeNode', inputs: {} } }, { timeoutMs: 10000, intervalMs: 100 });
  assert.equal(result.promptId, 'fake-prompt-1');
  assert.equal(result.record.outputs['10'].images[0].filename, 'frame_00001_.png');

  // A timed-out prompt is interrupted so the GPU is freed and a Resume does not queue behind it.
  const slowId = await supervisor.submitPrompt({ '1': { class_type: 'SlowNode', inputs: {} } });
  assert.equal(slowId, 'slow-prompt-1');
  await assert.rejects(() => supervisor.waitForPrompt(slowId, { timeoutMs: 160, intervalMs: 40 }), /timed out.*interrupted/i);
  const interrupted = await (await fetch(`http://127.0.0.1:${started.port}/interrupted`)).json();
  assert.equal(interrupted.count, 1);

  const stopped = await supervisor.stop();
  assert.equal(stopped.running, false);
  assert.equal(stopped.port, null);

  // Low-VRAM mode adds ComfyUI's --lowvram flag to the engine launch arguments.
  let capturedArgs = null;
  const lowVramSupervisor = createEngineSupervisor({
    dataRoot: temporary, runtime, readyTimeoutMs: 30000, pollMs: 150,
    spawnImpl: (command, args, options) => { capturedArgs = args; return spawn(command, args, options); },
  });
  t.after(() => lowVramSupervisor.stop().catch(() => {}));
  const lowStart = await lowVramSupervisor.start({ lowVram: true });
  assert.equal(lowStart.lowVram, true);
  assert.ok(capturedArgs.includes('--lowvram'));
  lowVramSupervisor.setLowVram(false);
  assert.equal(lowVramSupervisor.state().lowVram, false);
});

test('supervisor refuses to start when the runtime verification fails', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-supervisor-bad-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const runtime = { ensureReady: async () => { throw new Error('ROCm PyTorch could not use the GPU on this machine.'); }, launchInfo: () => ({ python: 'python', engineDir: temporary }) };
  const supervisor = createEngineSupervisor({ dataRoot: temporary, runtime });
  await assert.rejects(supervisor.start(), /ROCm PyTorch could not use the GPU/);
  assert.equal(supervisor.state().running, false);
});
