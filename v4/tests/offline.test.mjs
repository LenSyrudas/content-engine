import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createEngineRuntime } from '../server/engine-runtime.mjs';
import { createModelStore } from '../server/model-store.mjs';
import { OFFLINE_SCHEMA, decodeWheelFileName, detectOfflineDir, offlineSummary, readOfflineBundle } from '../server/offline.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

async function tempDir(t, prefix) {
  const dir = await mkdtemp(path.join(root, 'diagnostics', prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('offline bundle detection and summary', async (t) => {
  const dir = await tempDir(t, 'v4-offline-detect-');
  assert.equal(detectOfflineDir({ env: { CONTENT_ENGINE_OFFLINE_DIR: dir } }), null);
  await writeFile(path.join(dir, 'bundle.json'), JSON.stringify({ schema: 'wrong' }));
  assert.equal(readOfflineBundle(dir), null);
  await writeFile(path.join(dir, 'bundle.json'), JSON.stringify({
    schema: OFFLINE_SCHEMA, createdAt: '2026-01-01T00:00:00.000Z', runtimeId: 'rocm', engineVersion: '0.48.2',
    packs: { 'z-image-turbo': { files: ['a'], totalBytes: 100 } }, totalBytes: 100, wheels: ['pip-1.whl'], wheelsBytes: 10, engineZip: null, getPip: null,
  }));
  assert.equal(detectOfflineDir({ env: { CONTENT_ENGINE_OFFLINE_DIR: dir } }), path.resolve(dir));
  assert.equal(detectOfflineDir({ env: { PORTABLE_EXECUTABLE_DIR: dir } }), path.resolve(dir));
  const bundle = readOfflineBundle(dir);
  assert.equal(bundle.runtimeId, 'rocm');
  const summary = offlineSummary(bundle);
  assert.equal(summary.available, true);
  assert.deepEqual(summary.packs, ['z-image-turbo']);
  assert.equal(summary.wheels.count, 1);
  assert.ok(summary.warnings.some((warning) => /ComfyUI engine archive is missing/.test(warning)));
  assert.equal(decodeWheelFileName('https://repo.radeon.com/rocm/windows/rocm-rel-7.2.1/torch-2.9.1%2Brocm7.2.1-cp312-cp312-win_amd64.whl'), 'torch-2.9.1+rocm7.2.1-cp312-cp312-win_amd64.whl');
});

test('model store installs packs by copying from an offline bundle (licence gate still applies, no network)', async (t) => {
  const temporary = await tempDir(t, 'v4-offline-models-');
  const dataRoot = path.join(temporary, 'data');
  const bundleDir = path.join(temporary, 'bundle');
  const fileA = Buffer.from('A'.repeat(1024));
  const fileB = Buffer.from('B'.repeat(2048));
  await mkdir(path.join(bundleDir, 'models', 'demo'), { recursive: true });
  await writeFile(path.join(bundleDir, 'models', 'demo', 'a.bin'), fileA);
  await writeFile(path.join(bundleDir, 'models', 'demo', 'b.bin'), fileB);
  const bundle = {
    schema: OFFLINE_SCHEMA, createdAt: '2026-01-01T00:00:00.000Z', runtimeId: 'test', engineVersion: '0.48.2',
    packs: { demo: { label: 'Demo', files: ['demo/a.bin', 'demo/b.bin'], totalBytes: 3072 } }, totalBytes: 3072,
  };
  await writeFile(path.join(bundleDir, 'bundle.json'), JSON.stringify(bundle));
  const manifest = {
    schema: 1, runtime: { id: 'test', engine: {} },
    packs: {
      demo: {
        label: 'Demo pack', role: 'test', gated: false, dependsOn: [], license: { id: 'Demo-1', requireAcceptance: true, url: 'https://example.invalid/licence' },
        files: [
          { path: 'demo/a.bin', url: 'https://example.invalid/a.bin', bytes: fileA.length, sha256: sha256(fileA) },
          { path: 'demo/b.bin', url: 'https://example.invalid/b.bin', bytes: fileB.length, sha256: null },
        ],
      },
    },
  };
  let networkCalls = 0;
  const store = createModelStore({
    dataRoot, manifest, offlineDir: bundleDir,
    fetchImpl: async () => { networkCalls += 1; throw new Error('network must not be used for an offline bundle pack'); },
    fallbackDownloader: async () => { networkCalls += 1; throw new Error('network must not be used'); },
  });
  assert.deepEqual(store.offlineInfo().packs, ['demo']);
  await assert.rejects(store.installPack('demo'), /Licence acceptance required/);
  await store.acceptLicense('demo');
  const events = [];
  const state = await store.installPack('demo', { onProgress: (event) => events.push(event) });
  assert.equal(state.installed, true);
  assert.equal(networkCalls, 0);
  assert.equal(await readFile(path.join(dataRoot, 'v4', 'models', 'demo', 'a.bin'), 'utf8'), fileA.toString());
  assert.equal(await readFile(path.join(dataRoot, 'v4', 'models', 'demo', 'b.bin'), 'utf8'), fileB.toString());
  assert.ok(events.some((event) => event.stage === 'copying' && event.file === 'demo/a.bin'));
  assert.equal(events.at(-1).stage, 'done');
  assert.equal(events.at(-1).percent, 100);
  const verified = await store.verifyPack('demo', { fullHash: true });
  assert.equal(verified.ok, true);

  // Installed files are skipped on a second install (no re-copy) and a corrupt bundle file is rejected.
  await rm(path.join(dataRoot, 'v4', 'models', 'demo', 'a.bin'));
  await writeFile(path.join(bundleDir, 'models', 'demo', 'a.bin'), Buffer.from('X'.repeat(1024)));
  await assert.rejects(store.installPack('demo'), /Checksum mismatch for offline bundle file demo\/a\.bin/);
  await rm(path.join(bundleDir, 'models', 'demo', 'a.bin'));
  await assert.rejects(store.installPack('demo'), /offline bundle is missing demo\/a\.bin/i);
});

test('engine runtime installs entirely from the offline bundle (no fetch, pip wheelhouse + local engine zip)', async (t) => {
  const pythonProbe = spawnSync('python', ['--version'], { encoding: 'utf8', windowsHide: true });
  if (pythonProbe.status !== 0) { t.skip('python is unavailable'); return; }
  const temporary = await tempDir(t, 'v4-offline-runtime-');
  const basePythonDir = path.join(temporary, 'base-python');
  await mkdir(basePythonDir, { recursive: true });
  await writeFile(path.join(basePythonDir, 'python.exe'), 'fake-python');
  const bundleDir = path.join(temporary, 'bundle');
  const wheelsDir = path.join(bundleDir, 'wheels');
  await mkdir(wheelsDir, { recursive: true });
  const wheelNames = ['torch-2.9.1+rocm7.2.1-cp312-cp312-win_amd64.whl', 'rocm-7.2.1.tar.gz', 'pip-26.3.1-py3-none-any.whl'];
  for (const name of wheelNames) await writeFile(path.join(wheelsDir, name), `wheel:${name}`);
  await writeFile(path.join(bundleDir, 'get-pip.py'), '# get-pip');
  const engineZip = path.join(bundleDir, 'comfyui-0.48.2.zip');
  const zipScript = 'import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], "w") as z:\n    z.writestr("ComfyUI-0.48.2/main.py", "# fake\\n")\n    z.writestr("ComfyUI-0.48.2/comfyui_version.py", "__version__ = \\"0.48.2\\"\\n")\n';
  const zipResult = spawnSync('python', ['-c', zipScript, engineZip], { encoding: 'utf8', windowsHide: true });
  assert.equal(zipResult.status, 0, zipResult.stderr);
  await writeFile(path.join(bundleDir, 'bundle.json'), JSON.stringify({
    schema: OFFLINE_SCHEMA, createdAt: '2026-01-01T00:00:00.000Z', runtimeId: 'test-rocm', engineVersion: '0.48.2',
    packs: {}, totalBytes: 0, wheels: wheelNames, wheelsBytes: 100, engineZip: 'comfyui-0.48.2.zip', getPip: 'get-pip.py',
  }));
  const requirementsPath = path.join(temporary, 'requirements.txt');
  await writeFile(requirementsPath, 'demo-package==1.0\n');
  const manifest = {
    runtime: {
      id: 'test-rocm', envDir: 'engine/rocm-test', python: '3.12',
      wheels: [
        { name: 'torch', url: 'https://example.invalid/torch-2.9.1%2Brocm7.2.1-cp312-cp312-win_amd64.whl' },
        { name: 'rocm', url: 'https://example.invalid/rocm-7.2.1.tar.gz' },
      ],
      engine: { version: '0.48.2', url: 'https://example.invalid/ComfyUI-0.48.2.zip' },
      verificationCommand: ['-c', 'verify'],
    },
  };
  let pipReady = false;
  let networkCalls = 0;
  const calls = [];
  const runImpl = async (command, args) => {
    calls.push(args);
    if (args[0] === '-m' && args[1] === 'pip' && args[2] === '--version') return { code: pipReady ? 0 : 1, stdout: pipReady ? 'pip 26' : '', stderr: '' };
    if (args[0] === path.join(temporary, 'v4', 'engine', 'downloads', 'get-pip.py') || args[0].endsWith('get-pip.py')) {
      pipReady = true;
      return { code: 0, stdout: 'Successfully installed pip', stderr: '' };
    }
    if (args[0] === '-m' && args[1] === 'pip' && args[2] === 'install') return { code: 0, stdout: 'installed', stderr: '' };
    if (args[0] === '-m' && args[1] === 'zipfile') {
      const extractDir = args[args.length - 1];
      const inner = path.join(extractDir, 'ComfyUI-0.48.2');
      await mkdir(inner, { recursive: true });
      await writeFile(path.join(inner, 'main.py'), '# fake engine\n');
      await writeFile(path.join(inner, 'comfyui_version.py'), '__version__ = "0.48.2"\n');
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === '-c') return { code: 0, stdout: '2.9.1+rocm7.2.1 True AMD Radeon RX 9070 XT', stderr: '' };
    throw new Error(`Unexpected command: ${args.join(' ')}`);
  };
  const runtime = createEngineRuntime({
    dataRoot: temporary, manifest, python: path.join(basePythonDir, 'python.exe'), requirementsPath, offlineDir: bundleDir,
    fetchImpl: async () => { networkCalls += 1; throw new Error('network must not be used during offline runtime install'); },
    runImpl,
  });
  const installed = await runtime.install();
  assert.equal(installed.installed, true);
  assert.equal(installed.verified, true);
  assert.equal(networkCalls, 0, 'offline runtime install must not touch the network');
  const getPipCall = calls.find((args) => String(args[0]).endsWith('get-pip.py'));
  assert.ok(getPipCall);
  assert.ok(getPipCall.includes('--no-index'));
  assert.ok(getPipCall.includes(wheelsDir));
  assert.ok(getPipCall.includes('pip'));
  const wheelCall = calls.find((args) => args.includes('install') && args.some((arg) => arg.includes('torch-2.9.1+rocm7.2.1')));
  assert.ok(wheelCall, 'ROCm install must use the local torch wheel');
  assert.ok(wheelCall.includes('--no-index') && wheelCall.includes('--find-links') && wheelCall.includes(wheelsDir));
  assert.ok(wheelCall.some((arg) => arg.endsWith('torch-2.9.1+rocm7.2.1-cp312-cp312-win_amd64.whl')));
  assert.ok(wheelCall.some((arg) => arg.endsWith('rocm-7.2.1.tar.gz')));
  assert.equal(wheelCall.some((arg) => arg.startsWith('https://')), false);
  const reqCall = calls.find((args) => args.includes('-r'));
  assert.ok(reqCall.includes('--no-index') && reqCall.includes(wheelsDir));
  assert.ok(existsSync(path.join(temporary, 'v4', 'engine', 'downloads', 'comfyui-0.48.2.zip')), 'engine zip copied from the bundle');
  assert.equal(calls.some((args) => String(args[0]).endsWith('python-download.py')), false);
});

test('a universal offline kit carries both GPU wheelhouses and the app picks the one matching this PC', async (t) => {
  const pythonProbe = spawnSync('python', ['--version'], { encoding: 'utf8', windowsHide: true });
  if (pythonProbe.status !== 0) { t.skip('python is unavailable'); return; }
  const temporary = await tempDir(t, 'v4-offline-universal-');
  const basePythonDir = path.join(temporary, 'base-python');
  await mkdir(basePythonDir, { recursive: true });
  await writeFile(path.join(basePythonDir, 'python.exe'), 'fake-python');
  const bundleDir = path.join(temporary, 'bundle');
  await mkdir(path.join(bundleDir, 'wheels', 'rocm'), { recursive: true });
  await mkdir(path.join(bundleDir, 'wheels', 'cuda'), { recursive: true });
  const cudaWheels = ['torch-2.9.1+cu128-cp312-cp312-win_amd64.whl', 'pip-26.3.1-py3-none-any.whl'];
  const rocmWheels = ['torch-2.9.1+rocm7.2.1-cp312-cp312-win_amd64.whl', 'pip-26.3.1-py3-none-any.whl'];
  for (const name of cudaWheels) await writeFile(path.join(bundleDir, 'wheels', 'cuda', name), `cuda:${name}`);
  for (const name of rocmWheels) await writeFile(path.join(bundleDir, 'wheels', 'rocm', name), `rocm:${name}`);
  await writeFile(path.join(bundleDir, 'get-pip.py'), '# get-pip');
  const engineZip = path.join(bundleDir, 'comfyui-0.48.2.zip');
  const zipScript = 'import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], "w") as z:\n    z.writestr("ComfyUI-0.48.2/main.py", "# fake\\n")\n    z.writestr("ComfyUI-0.48.2/comfyui_version.py", "__version__ = \\"0.48.2\\"\\n")\n';
  const zipResult = spawnSync('python', ['-c', zipScript, engineZip], { encoding: 'utf8', windowsHide: true });
  assert.equal(zipResult.status, 0, zipResult.stderr);
  const engineInfo = { version: '0.48.2', url: 'https://example.invalid/comfyui-0.48.2.zip' };
  const rocmProfile = {
    id: 'rocm-test-profile', backend: 'rocm', label: 'AMD ROCm', envDir: 'engine/rocm-test',
    wheels: [{ name: 'torch', url: 'https://example.invalid/torch-2.9.1%2Brocm7.2.1-cp312-cp312-win_amd64.whl' }],
    verificationCommand: ['-c', 'verify'], engine: engineInfo,
  };
  const cudaProfile = {
    id: 'cuda-test-profile', backend: 'cuda', label: 'NVIDIA CUDA', envDir: 'engine/cuda-test',
    wheels: [{ name: 'torch', url: 'https://example.invalid/torch-2.9.1%2Bcu128-cp312-cp312-win_amd64.whl' }],
    verificationCommand: ['-c', 'verify'], engine: engineInfo,
  };
  await writeFile(path.join(bundleDir, 'bundle.json'), JSON.stringify({
    schema: OFFLINE_SCHEMA, createdAt: '2026-01-01T00:00:00.000Z', runtimeId: null, backend: 'all', runtimes: ['rocm', 'cuda'],
    engineVersion: '0.48.2', packs: {}, totalBytes: 0,
    wheelsByBackend: {
      rocm: { runtimeId: rocmProfile.id, dir: 'wheels/rocm', files: rocmWheels, bytes: 200 },
      cuda: { runtimeId: cudaProfile.id, dir: 'wheels/cuda', files: cudaWheels, bytes: 100 },
    },
    engineZip: 'comfyui-0.48.2.zip', engineZipBytes: 10, getPip: 'get-pip.py',
  }));
  const bundle = readOfflineBundle(bundleDir);
  const summary = offlineSummary(bundle);
  assert.deepEqual(summary.backends, ['rocm', 'cuda']);
  assert.equal(summary.wheels.count, 4);
  assert.equal(summary.wheels.bytes, 300);
  assert.equal(summary.wheelsByBackend.cuda.bytes, 100);

  let networkCalls = 0;
  const calls = [];
  const runImpl = async (_command, args) => {
    calls.push(args);
    if (args[0] === '-m' && args[1] === 'pip' && args[2] === '--version') return { code: 0, stdout: 'pip 26', stderr: '' };
    if (args[0] === '-m' && args[1] === 'pip' && args[2] === 'install') return { code: 0, stdout: '', stderr: '' };
    if (args[0] === '-m' && args[1] === 'zipfile') {
      const extractDir = args[args.length - 1];
      const inner = path.join(extractDir, 'ComfyUI-0.48.2');
      await mkdir(inner, { recursive: true });
      await writeFile(path.join(inner, 'main.py'), '# fake\n');
      await writeFile(path.join(inner, 'comfyui_version.py'), '__version__ = "0.48.2"\n');
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === '-c') return { code: 0, stdout: '2.9.1+cu128 True NVIDIA GeForce RTX 4080', stderr: '' };
    throw new Error(`Unexpected command: ${args.join(' ')}`);
  };
  const runtime = createEngineRuntime({
    dataRoot: temporary,
    manifest: { runtimes: { rocm: rocmProfile, cuda: cudaProfile }, runtime: rocmProfile },
    python: path.join(basePythonDir, 'python.exe'),
    requirementsPath: path.join(temporary, 'requirements.txt'),
    offlineDir: bundleDir, backend: 'cuda',
    fetchImpl: async () => { networkCalls += 1; throw new Error('network must not be used'); },
    runImpl,
  });
  await writeFile(path.join(temporary, 'requirements.txt'), 'demo==1.0\n');
  const installed = await runtime.install();
  assert.equal(installed.installed, true);
  assert.equal(installed.verified, true);
  assert.equal(networkCalls, 0);
  const wheelCall = calls.find((args) => args.includes('install') && args.some((arg) => arg.includes('cu128')));
  assert.ok(wheelCall, 'CUDA wheelhouse used on a CUDA PC');
  assert.ok(wheelCall.some((arg) => arg.replace(/\\/g, '/').endsWith('wheels/cuda/torch-2.9.1+cu128-cp312-cp312-win_amd64.whl')));
  assert.ok(wheelCall.includes('--no-index') && wheelCall.includes('--find-links'));
  assert.equal(wheelCall.some((arg) => arg.includes('rocm')), false);
});

test('export-offline script builds a models-only bundle that the model store can install from', async (t) => {
  const temporary = await tempDir(t, 'v4-offline-export-');
  const dataRoot = path.join(temporary, 'data');
  const outDir = path.join(temporary, 'kit');
  const content = Buffer.from('Z'.repeat(4096));
  await mkdir(path.join(dataRoot, 'v4', 'models', 'demo'), { recursive: true });
  await writeFile(path.join(dataRoot, 'v4', 'models', 'demo', 'clip.bin'), content);
  const manifest = {
    schema: 1,
    runtime: {
      id: 'test', envDir: 'engine/env', gpu: 'Test GPU', driver: 'Test driver',
      wheels: [{ name: 'fake', url: 'https://example.invalid/fake-1.0-py3-none-any.whl' }],
      verificationCommand: ['-c', 'print(1)'],
      engine: { version: '0.48.2', url: 'https://example.invalid/ComfyUI.zip' },
    },
    packs: { demo: { label: 'Demo', role: 'test', files: [{ path: 'demo/clip.bin', url: 'https://example.invalid/clip.bin', bytes: content.length, sha256: sha256(content) }] } },
  };
  const manifestPath = path.join(temporary, 'manifest.json');
  await writeFile(manifestPath, JSON.stringify(manifest));
  const exported = spawnSync(process.execPath, [
    path.join(root, 'v4', 'scripts', 'export-offline.mjs'),
    '--manifest', manifestPath, '--data-dir', dataRoot, '--out', outDir, '--packs', 'demo', '--backend', 'rocm', '--skip-wheels', '--skip-engine', '--verify',
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(exported.status, 0, `${exported.stdout}\n${exported.stderr}`);
  const bundle = JSON.parse(await readFile(path.join(outDir, 'bundle.json'), 'utf8'));
  assert.equal(bundle.schema, OFFLINE_SCHEMA);
  assert.deepEqual(Object.keys(bundle.packs), ['demo']);
  assert.equal(bundle.totalBytes, content.length);
  assert.equal(await readFile(path.join(outDir, 'models', 'demo', 'clip.bin'), 'utf8'), content.toString());
  assert.match(await readFile(path.join(outDir, 'README-OFFLINE.txt'), 'utf8'), /Offline Kit/);

  const targetData = path.join(temporary, 'target-data');
  const store = createModelStore({
    dataRoot: targetData, manifest, offlineDir: outDir,
    fetchImpl: async () => { throw new Error('no network allowed'); },
  });
  const result = await store.installPack('demo');
  assert.equal(result.installed, true);
  assert.equal(await readFile(path.join(targetData, 'v4', 'models', 'demo', 'clip.bin'), 'utf8'), content.toString());
});
