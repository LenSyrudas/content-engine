import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createLocalComfyManager, isManagedComfyCommandLine, syncRequiredLtxExtension, workflowUsesContentEngineNodes } from '../server/local-comfy.mjs';
import { PINNED_COMFY_VERSION, readComfyUiVersion } from '../server/local-comfy-installer.mjs';
import { applyLtxCoordinatePatch, createLocalVideoInstaller, ltxCoordinatePatchNeeded } from '../server/local-video-installer.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('built-in LTX models install the companion extension even with no custom workflow setting', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'ltx-extension-sync-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const engineRoot = path.join(temporary, 'engine');
  const comfyRoot = path.join(temporary, 'services', 'ComfyUI-DirectML');
  const source = path.join(engineRoot, 'comfy_extensions', 'content_engine_ltx');
  await mkdir(path.join(source, 'distilled'), { recursive: true });
  await writeFile(path.join(source, '__init__.py',), '# companion nodes\n');
  await writeFile(path.join(source, 'distilled.py'), '# distilled companion nodes\n');

  const installed = await syncRequiredLtxExtension({
    engineRoot,
    current: { comfyRoot },
    ltxCompatibilityRequired: true,
  });
  assert.equal(installed, path.join(comfyRoot, 'custom_nodes', 'content_engine_ltx'));
  assert.equal(await readFile(path.join(installed, '__init__.py'), 'utf8'), '# companion nodes\n');
  assert.equal(await readFile(path.join(installed, 'distilled.py'), 'utf8'), '# distilled companion nodes\n');
});

test('workflows using any Content Engine extension node require the companion extension', () => {
  const guidesOnly = JSON.stringify({ '1': { class_type: 'ContentEngineLTXVStructureGuideCPU', inputs: {} } });
  const distilledOnly = JSON.stringify({ '1': { class_type: 'ContentEngineLTXDistilledSigmas', inputs: {} } });
  const unrelated = JSON.stringify({ '1': { class_type: 'CheckpointLoaderSimple', inputs: {} }, '2': { class_type: 'SamplerCustom', inputs: {} } });
  const thirdParty = JSON.stringify({ '1': { class_type: 'LTXVTiledVAEDecode', inputs: {} } });
  assert.equal(workflowUsesContentEngineNodes(guidesOnly), true);
  assert.equal(workflowUsesContentEngineNodes(distilledOnly), true);
  assert.equal(workflowUsesContentEngineNodes(unrelated), false);
  assert.equal(workflowUsesContentEngineNodes(thirdParty), false);
  assert.equal(workflowUsesContentEngineNodes(''), false);
});

test('only a managed venv python process is recognized as our own orphaned ComfyUI', () => {
  const managed = 'C:\\Users\\User\\AppData\\Roaming\\Content Engine\\workspace\\local-services\\comfyui-directml-venv\\Scripts\\python.exe';
  assert.equal(isManagedComfyCommandLine(`"${managed}" main.py --directml --listen 127.0.0.1`, [managed]), true);
  assert.equal(isManagedComfyCommandLine('"C:\\ComfyUI\\python_embeded\\python.exe" -s ComfyUI\\main.py --port 8188', [managed]), false);
  assert.equal(isManagedComfyCommandLine('', [managed]), false);
});

test('a managed DirectML runtime upgraded to another ComfyUI version is refused with restoration guidance', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'ltx-version-guard-'));
  const previousRoot = process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT;
  const previousDevice = process.env.CONTENT_ENGINE_COMFY_DEVICE;
  t.after(async () => {
    if (previousRoot === undefined) delete process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT; else process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT = previousRoot;
    if (previousDevice === undefined) delete process.env.CONTENT_ENGINE_COMFY_DEVICE; else process.env.CONTENT_ENGINE_COMFY_DEVICE = previousDevice;
    await rm(temporary, { recursive: true, force: true });
  });
  const servicesRoot = path.join(temporary, 'local-services');
  const comfyRoot = path.join(servicesRoot, 'ComfyUI-DirectML');
  await mkdir(comfyRoot, { recursive: true });
  await writeFile(path.join(comfyRoot, 'main.py'), '# ComfyUI entry\n');
  await writeFile(path.join(comfyRoot, 'comfyui_version.py'), '__version__ = "0.48.2"\n');
  await mkdir(path.join(servicesRoot, 'comfyui-directml-venv', 'Scripts'), { recursive: true });
  await writeFile(path.join(servicesRoot, 'comfyui-directml-venv', 'Scripts', 'python.exe'), '');
  assert.equal(await readComfyUiVersion(comfyRoot), '0.48.2');
  assert.equal(PINNED_COMFY_VERSION, '0.3.57');
  process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT = servicesRoot;
  process.env.CONTENT_ENGINE_COMFY_DEVICE = 'directml';
  const manager = createLocalComfyManager({ engineRoot: root, dataRoot: path.join(temporary, 'data') });
  await manager.initialize();
  assert.equal(manager.state().installations.directml.available, true);
  await assert.rejects(manager.start('directml', 'ltx2b'), /0\.48\.2.*pinned to ComfyUI 0\.3\.57.*Verify DirectML installation/s);
  assert.equal(manager.state().running, false);
});

test('LTX model verification fails immediately with recovery guidance on a non-pinned ComfyUI runtime', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'ltx-video-version-guard-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const servicesRoot = path.join(temporary, 'local-services');
  const comfyRoot = path.join(servicesRoot, 'ComfyUI-DirectML');
  await mkdir(comfyRoot, { recursive: true });
  await writeFile(path.join(comfyRoot, 'main.py'), '# ComfyUI entry\n');
  await writeFile(path.join(comfyRoot, 'comfyui_version.py'), '__version__ = "0.48.2"\n');
  await mkdir(path.join(servicesRoot, 'comfyui-directml-venv', 'Scripts'), { recursive: true });
  await writeFile(path.join(servicesRoot, 'comfyui-directml-venv', 'Scripts', 'python.exe'), '');
  const installer = createLocalVideoInstaller({
    dataRoot: path.join(temporary, 'data'),
    engineRoot: root,
    getRuntimeRoot: () => ({ available: true, root: servicesRoot }),
  });
  const result = installer.start('ltx2b');
  assert.equal(result.status, 'error');
  assert.match(result.message, /ComfyUI 0\.48\.2.*pinned to ComfyUI 0\.3\.57.*Verify DirectML installation/s);
  assert.match(result.stage, /Pinned ComfyUI runtime required/);
});

test('the coordinate patch applies to the authentic pristine 0.3.57 source and moves the 4D result back to the device', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'ltx-coord-patch-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const target = path.join(temporary, 'comfy', 'ldm', 'lightricks', 'symmetric_patchifier.py');
  await mkdir(path.dirname(target), { recursive: true });
  const pristine = `class Patchifier:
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
  await writeFile(target, pristine);
  assert.equal(await ltxCoordinatePatchNeeded(temporary), true);
  assert.equal(await applyLtxCoordinatePatch(temporary), 'patched');
  const patched = await readFile(target, 'utf8');
  assert.match(patched, /coord_device = torch\.device\("cpu"\) if device\.type == "privateuseone" else device/);
  assert.match(patched, /device=coord_device/);
  assert.match(patched, /return latent_coords\.to\(device\)/);
  assert.equal(await ltxCoordinatePatchNeeded(temporary), false);
  assert.equal(await applyLtxCoordinatePatch(temporary), 'already-patched');
  // A file patched by an older build that only changed the meshgrid device (no .to(device))
  // is still repaired by the next patch pass.
  await writeFile(target, patched.replace('return latent_coords.to(device)', 'return latent_coords'));
  assert.equal(await ltxCoordinatePatchNeeded(temporary), true);
  assert.equal(await applyLtxCoordinatePatch(temporary), 'patched');
  assert.match(await readFile(target, 'utf8'), /return latent_coords\.to\(device\)/);
});

test('unrelated custom workflows do not install the companion extension', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'ltx-extension-noop-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const engineRoot = path.join(temporary, 'engine');
  const comfyRoot = path.join(temporary, 'services', 'ComfyUI-DirectML');
  const skipped = await syncRequiredLtxExtension({
    engineRoot,
    current: { comfyRoot },
    ltxCompatibilityRequired: false,
  });
  assert.equal(skipped, null);
  assert.equal(existsSync(path.join(comfyRoot, 'custom_nodes', 'content_engine_ltx')), false);
});
