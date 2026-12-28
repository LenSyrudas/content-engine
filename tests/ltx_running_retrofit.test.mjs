import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createLocalComfyManager } from '../server/local-comfy.mjs';
import { applyLtxCoordinatePatch } from '../server/local-video-installer.mjs';

// Authentic unpatched get_latent_coords from the pinned ComfyUI 0.3.57 runtime. On DirectML the
// 5D repeat throws "the dimesion of at::Tensor must be 4 or lower, but got 5". Note the pristine
// file ends with `return latent_coords` (no .to(device)): the patcher itself must add the move
// back to the target device after the coordinates become 4D.
const UNPATCHED_PATCHIFIER = `class Patchifier:
    def get_latent_coords(self, latent_num_frames, latent_height, latent_width, batch_size, device):
        latent_sample_coords = torch.meshgrid(
            torch.arange(0, latent_num_frames, self._patch_size[0], device=device),
            torch.arange(0, latent_height, self._patch_size[1], device=device),
            torch.arange(0, latent_width, self._patch_size[2], device=device),
            indexing="ij",
        )
        latent_sample_coords = torch.stack(latent_sample_coords, dim=0)
        latent_coords = latent_sample_coords.unsqueeze(0).repeat(batch_size, 1, 1, 1, 1)
        latent_coords = rearrange(
            latent_coords, "b c f h w -> b c (f h w)", b=batch_size
        )
        return latent_coords
`;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FAKE_MAIN = `import json, os
from http.server import BaseHTTPRequestHandler, HTTPServer

# FORCE_UNREGISTERED simulates a runtime that booted before the extension existed: the file may
# already be on disk, but ComfyUI only imports custom nodes at process startup.
registered = os.environ.get('TEST_FAKE_COMFY_FORCE_UNREGISTERED') != '1' and os.path.exists(
    os.path.join(os.getcwd(), 'custom_nodes', 'content_engine_ltx', '__init__.py'))
print('Using directml with device: fake', flush=True)
print('Device: privateuseone', flush=True)
print('Import times for custom nodes:', flush=True)
print('  0.0 seconds: ' + ('content_engine_ltx' if registered else 'websocket_image_save.py'), flush=True)


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/system_stats':
            body = {'system': {'comfyui_version': '0.3.57'}, 'devices': []}
        elif self.path == '/object_info/ContentEngineLTXVDecodeCPU':
            body = {'ContentEngineLTXVDecodeCPU': {'name': 'ContentEngineLTXVDecodeCPU'}} if registered else {}
        else:
            self.send_response(404)
            self.end_headers()
            return
        payload = json.dumps(body).encode('utf-8')
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args):
        pass


HTTPServer(('127.0.0.1', int(os.environ['TEST_FAKE_COMFY_PORT'])), Handler).serve_forever()
`;

const portTaken = () => new Promise((resolve) => {
  const probe = net.createServer();
  probe.once('error', () => resolve(true));
  probe.listen(8188, '127.0.0.1', () => probe.close(() => resolve(false)));
});

test('an LTX start relaunches a managed ComfyUI that was started earlier without the extension', async (t) => {
  const python = process.env.CONTENT_ENGINE_TEST_PYTHON || 'python';
  const probe = spawnSync(python, ['--version'], { encoding: 'utf8', windowsHide: true });
  if (probe.status !== 0) {
    t.skip(`${python} is unavailable; skipping the managed-runtime retrofit regression`);
    return;
  }
  // Managed ComfyUI always listens on 127.0.0.1:8188, so this test uses the real managed port.
  if (await portTaken()) {
    t.skip('port 8188 is already in use; skipping the managed-runtime retrofit regression');
    return;
  }
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'ltx-retrofit-'));
  const servicesRoot = path.join(temporary, 'local-services');
  const comfyRoot = path.join(servicesRoot, 'ComfyUI-DirectML');
  await mkdir(comfyRoot, { recursive: true });
  await writeFile(path.join(comfyRoot, 'main.py'), FAKE_MAIN);
  // An older managed DirectML install: unpatched LTX coordinate source, as left by earlier builds
  // or setups that did not run the LTX installer's compatibility patching.
  const patchifierPath = path.join(comfyRoot, 'comfy', 'ldm', 'lightricks', 'symmetric_patchifier.py');
  await mkdir(path.dirname(patchifierPath), { recursive: true });
  await writeFile(patchifierPath, UNPATCHED_PATCHIFIER);
  const created = spawnSync(python, ['-m', 'venv', '--without-pip', path.join(servicesRoot, 'comfyui-directml-venv')], {
    encoding: 'utf8', windowsHide: true, timeout: 120000,
  });
  assert.equal(created.status, 0, `could not create the fake managed venv: ${created.stderr || created.error?.message}`);

  const previous = {
    root: process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT,
    endpoint: process.env.CONTENT_ENGINE_COMFY_BASE_URL,
    device: process.env.CONTENT_ENGINE_COMFY_DEVICE,
    workflow: process.env.CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW,
    fakePort: process.env.TEST_FAKE_COMFY_PORT,
    forceUnregistered: process.env.TEST_FAKE_COMFY_FORCE_UNREGISTERED,
  };
  process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT = servicesRoot;
  process.env.CONTENT_ENGINE_COMFY_BASE_URL = 'http://127.0.0.1:8188';
  process.env.CONTENT_ENGINE_COMFY_DEVICE = 'directml';
  process.env.TEST_FAKE_COMFY_PORT = '8188';
  process.env.TEST_FAKE_COMFY_FORCE_UNREGISTERED = '1';
  delete process.env.CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW;

  const manager = createLocalComfyManager({ engineRoot: root, dataRoot: path.join(temporary, 'data') });
  t.after(async () => {
    await manager.stop().catch(() => {});
    for (const [key, value] of Object.entries(previous)) {
      const name = { root: 'CONTENT_ENGINE_LOCAL_SERVICES_ROOT', endpoint: 'CONTENT_ENGINE_COMFY_BASE_URL', device: 'CONTENT_ENGINE_COMFY_DEVICE', workflow: 'CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW', fakePort: 'TEST_FAKE_COMFY_PORT', forceUnregistered: 'TEST_FAKE_COMFY_FORCE_UNREGISTERED' }[key];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  await manager.initialize();
  // 1. Manual Start button / image-only production: videoModel 'auto' with no custom workflow.
  //    The extension is now synced on EVERY managed launch, even when no LTX workflow is known
  //    yet, so the runtime is ready for LTX (and the Check button) without a restart.
  const first = await manager.start('directml', 'auto');
  assert.equal(first.running, true);
  assert.equal(first.managed, true, JSON.stringify(first));
  assert.equal(existsSync(path.join(comfyRoot, 'custom_nodes', 'content_engine_ltx', '__init__.py')), true);
  // The DirectML 5D-coordinate compatibility patch is applied before the runtime launches, so an
  // existing installation missing it no longer crashes later in SamplerCustom.
  assert.match(readFileSync(patchifierPath, 'utf8'), /coord_device = torch\.device\("cpu"\) if device\.type == "privateuseone" else device/);
  assert.match(readFileSync(patchifierPath, 'utf8'), /return latent_coords\.to\(device\)/);
  assert.equal(await applyLtxCoordinatePatch(comfyRoot), 'already-patched');
  // The fake ComfyUI booted with FORCE_UNREGISTERED, simulating a runtime that started before the
  // extension existed. A later LTX production reuses the same backend/profile, so it must verify
  // registration, stop this managed runtime and relaunch it instead of reusing it as-is.
  assert.equal((await manager.checkLtxCompatibility()).registered, false);

  // 2. An LTX production reuses the same backend/profile. The running runtime lacks the decoder,
  //    so it must be stopped and relaunched with the synced extension instead of reused as-is.
  delete process.env.TEST_FAKE_COMFY_FORCE_UNREGISTERED;
  const second = await manager.start('directml', 'ltx2b');
  assert.equal(second.running, true);
  assert.equal(second.managed, true, JSON.stringify(second));
  assert.equal(existsSync(path.join(comfyRoot, 'custom_nodes', 'content_engine_ltx', '__init__.py')), true);
  const report = await manager.checkLtxCompatibility();
  assert.equal(report.registered, true, JSON.stringify(report));

  // 3. "Check LTX compatibility" also self-heals an ORPHANED managed ComfyUI left behind by an
  //    earlier app launch: its command line proves it is our managed venv Python, so it is
  //    reclaimed and relaunched through the synced managed path.
  await manager.stop();
  delete process.env.TEST_FAKE_COMFY_FORCE_UNREGISTERED;
  const venvPython = path.join(servicesRoot, 'comfyui-directml-venv', 'Scripts', 'python.exe');
  const orphan = spawn(venvPython, ['main.py'], {
    cwd: comfyRoot, env: { ...process.env, TEST_FAKE_COMFY_FORCE_UNREGISTERED: '1' }, stdio: 'ignore', windowsHide: true,
  });
  t.after(() => { if (orphan.exitCode === null) spawnSync('taskkill', ['/pid', String(orphan.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); });
  let orphanReady = false;
  for (let attempt = 0; attempt < 100 && !orphanReady; attempt += 1) {
    try { orphanReady = (await fetch('http://127.0.0.1:8188/system_stats')).ok; } catch { /* still starting */ }
    if (!orphanReady) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(orphanReady, true, 'the fake orphaned ComfyUI did not start');
  assert.equal((await manager.checkLtxCompatibility()).registered, false, 'the orphan should report the node as missing');
  const repaired = await manager.repairLtxCompatibility();
  assert.equal(repaired.registered, true, JSON.stringify(repaired));
  assert.equal(manager.state().managed, true, 'the repaired runtime should be our managed process');

  // 4. A still-running managed runtime from an older app already has the extension registered (so
  //    the node check passes) but lacks the DirectML 5D-coordinate patch on disk. A fresh manager
  //    (equivalent to a new app launch) must reclaim and relaunch it so the repaired module loads.
  await manager.stop();
  await writeFile(patchifierPath, UNPATCHED_PATCHIFIER);
  const legacy = spawn(venvPython, ['main.py'], { cwd: comfyRoot, env: { ...process.env }, stdio: 'ignore', windowsHide: true });
  t.after(() => { if (legacy.exitCode === null) spawnSync('taskkill', ['/pid', String(legacy.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); });
  let legacyReady = false;
  for (let attempt = 0; attempt < 100 && !legacyReady; attempt += 1) {
    try { legacyReady = (await fetch('http://127.0.0.1:8188/system_stats')).ok; } catch { /* still starting */ }
    if (!legacyReady) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(legacyReady, true, 'the legacy fake ComfyUI did not start');
  const fresh = createLocalComfyManager({ engineRoot: root, dataRoot: path.join(temporary, 'data') });
  t.after(() => fresh.stop().catch(() => {}));
  await fresh.initialize();
  const relaunched = await fresh.start('directml', 'ltx2b');
  assert.equal(relaunched.managed, true, 'an unpatched running managed runtime must be reclaimed and relaunched, not adopted');
  assert.match(readFileSync(patchifierPath, 'utf8'), /coord_device = torch\.device\("cpu"\) if device\.type == "privateuseone" else device/);
  assert.match(readFileSync(patchifierPath, 'utf8'), /return latent_coords\.to\(device\)/);
  assert.equal((await fresh.checkLtxCompatibility()).registered, true);

  // Stop our own runtimes before the after-hook removes the temp directory (Windows locks the
  // working directory of still-running processes and refuses rmdir with EBUSY).
  await fresh.stop().catch(() => {});
  for (const proc of [orphan, legacy]) {
    if (proc.exitCode === null) spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  }
});
