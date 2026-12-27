import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { isManagedComfyCommandLine, syncRequiredLtxExtension, workflowUsesContentEngineNodes } from '../server/local-comfy.mjs';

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
