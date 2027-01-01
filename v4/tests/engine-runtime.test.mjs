import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createEngineRuntime } from '../server/engine-runtime.mjs';
import { loadV4Manifest } from '../server/model-store.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('ROCm engine runtime installs the isolated env, wheels, requirements and pinned engine, then verifies', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-runtime-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const basePythonDir = path.join(temporary, 'base-python');
  await mkdir(basePythonDir, { recursive: true });
  await writeFile(path.join(basePythonDir, 'python.exe'), 'fake-python');
  await writeFile(path.join(basePythonDir, 'python312._pth'), 'python312.zip\n.\nLib\\site-packages\nimport site\n');
  const manifest = await loadV4Manifest();
  const calls = [];
  let verifyOk = true;
  const runImpl = async (command, args, options = {}) => {
    calls.push({ command, args, cwd: options.cwd });
    if (args[0] === '-m' && args[1] === 'pip' && args[2] === '--version') return { code: 0, stdout: 'pip 25.0', stderr: '' };
    if (args[0] === '-m' && args[1] === 'pip' && args[2] === 'install') return { code: 0, stdout: 'installed', stderr: '' };
    if (args[0] === '-m' && args[1] === 'zipfile') {
      const extractDir = args[args.length - 1];
      const inner = path.join(extractDir, 'ComfyUI-0.48.2');
      await mkdir(inner, { recursive: true });
      await writeFile(path.join(inner, 'main.py'), '# fake engine\n');
      await writeFile(path.join(inner, 'comfyui_version.py'), '__version__ = "0.48.2"\n');
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === '-c') {
      return verifyOk
        ? { code: 0, stdout: '2.9.1+rocm7.2.1 True AMD Radeon RX 9070 XT\n', stderr: '' }
        : { code: 1, stdout: '', stderr: 'HIP error: no ROCm GPU available' };
    }
    throw new Error(`Unexpected command: ${args.join(' ')}`);
  };
  const fetchImpl = async (url) => {
    if (url.includes('get-pip.py')) return new Response(Buffer.from('# get pip'), { status: 200, headers: { 'content-length': '8' } });
    if (url.includes('codeload.github.com')) return new Response(Buffer.from('PK fake zip bytes'), { status: 200, headers: { 'content-length': '17' } });
    return new Response('not found', { status: 404 });
  };
  const runtime = createEngineRuntime({ dataRoot: temporary, manifest, python: path.join(basePythonDir, 'python.exe'), fetchImpl, runImpl, backend: 'rocm' });
  assert.equal((await runtime.state()).installed, false);
  await assert.rejects(runtime.ensureReady(), /not installed/);

  const stages = [];
  const installed = await runtime.install({ onProgress: (event) => stages.push(event.stage) });
  assert.equal(installed.installed, true);
  assert.equal(installed.verified, true);
  assert.equal(installed.engineVersion, '0.48.2');
  assert.ok(stages.includes('python') && stages.includes('rocm') && stages.includes('requirements') && stages.includes('engine') && stages.includes('verify') && stages.includes('done'));
  const wheelCall = calls.find((call) => call.args.includes('install') && call.args.some((arg) => arg.includes('repo.radeon.com')));
  assert.ok(wheelCall, 'ROCm wheel install must run');
  assert.ok(wheelCall.args.some((arg) => arg.includes('torch-2.9.1%2Brocm7.2.1-cp312-cp312-win_amd64.whl')));
  assert.ok(calls.some((call) => call.args.includes('-r') && call.args.some((arg) => arg.endsWith('requirements.txt'))));
  // Isolated env copied from the bundled interpreter (no system Python touched).
  const envPython = path.join(temporary, 'v4', 'engine', 'rocm-7.2.1', 'python.exe');
  assert.equal(await readFile(envPython, 'utf8'), 'fake-python');
  assert.equal((await runtime.state()).installed, true);
  const verification = await runtime.ensureReady();
  assert.equal(verification.verified, true);

  // Re-install must not redo completed heavy steps.
  const callsBefore = calls.length;
  await runtime.install();
  const newCalls = calls.slice(callsBefore);
  assert.equal(newCalls.some((call) => call.args.some((arg) => arg.includes('repo.radeon.com'))), false);
  assert.equal(newCalls.some((call) => call.args.includes('-r')), false);
  assert.equal(newCalls.some((call) => call.args.includes('zipfile')), false);

  // Verification failure surfaces a clear ROCm/GPU requirement error.
  verifyOk = false;
  await assert.rejects(runtime.ensureReady(), /ROCm PyTorch could not use the GPU.*HIP error/s);
  assert.equal((await runtime.state()).verified, false);
});

test('requirements changes in a new build install only the new dependencies, not ROCm wheels or engine', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-runtime-reqh-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const basePythonDir = path.join(temporary, 'base-python');
  await mkdir(basePythonDir, { recursive: true });
  await writeFile(path.join(basePythonDir, 'python.exe'), 'fake-python');
  const requirementsPath = path.join(temporary, 'requirements.txt');
  await writeFile(requirementsPath, 'numpy>=1.25.0\n');
  const manifest = await loadV4Manifest();
  const calls = [];
  let requirementInstalls = 0;
  const runImpl = async (command, args) => {
    calls.push(args);
    if (args[0] === '-m' && args[1] === 'pip' && args[2] === '--version') return { code: 0, stdout: 'pip 25.0', stderr: '' };
    if (args[0] === '-m' && args[1] === 'pip' && args[2] === 'install') {
      if (args.includes('-r')) requirementInstalls += 1;
      return { code: 0, stdout: 'installed', stderr: '' };
    }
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
  const fetchImpl = async (url) => {
    if (url.includes('get-pip.py')) return new Response(Buffer.from('# get pip'), { status: 200, headers: { 'content-length': '8' } });
    if (url.includes('codeload.github.com')) return new Response(Buffer.from('PK fake zip bytes'), { status: 200, headers: { 'content-length': '17' } });
    return new Response('not found', { status: 404 });
  };
  const runtime = createEngineRuntime({ dataRoot: temporary, manifest, python: path.join(basePythonDir, 'python.exe'), requirementsPath, fetchImpl, runImpl, backend: 'rocm' });
  await runtime.install();
  assert.equal(requirementInstalls, 1);
  assert.equal((await runtime.state()).installed, true);
  const before = calls.length;
  await writeFile(requirementsPath, 'numpy>=1.25.0\nsoundfile==0.13.1\n');
  const changed = await runtime.state();
  assert.equal(changed.installed, false);
  assert.equal(changed.requirementsChanged, true);
  assert.equal((await runtime.ensureReady()).verified, true);
  const after = calls.slice(before);
  assert.equal(requirementInstalls, 2);
  assert.equal(after.some((args) => args.some((arg) => arg.includes('repo.radeon.com'))), false);
  assert.equal(after.some((args) => args.includes('zipfile')), false);
  assert.equal((await runtime.state()).installed, true);
});

test('engine archive falls back to the Python downloader when Node fetch fails', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-runtime-fetchfail-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const basePythonDir = path.join(temporary, 'base-python');
  await mkdir(basePythonDir, { recursive: true });
  await writeFile(path.join(basePythonDir, 'python.exe'), 'fake-python');
  const manifest = await loadV4Manifest();
  let pythonFallbackUsed = false;
  const runImpl = async (_command, args) => {
    if (args[0] === '-m' && args[1] === 'pip' && args[2] === '--version') return { code: 0, stdout: 'pip 25', stderr: '' };
    if (args[0] === '-m' && args[1] === 'pip' && args[2] === 'install') return { code: 0, stdout: '', stderr: '' };
    if (args[0] === '-c') return { code: 0, stdout: '2.9.1+rocm7.2.1 True AMD Radeon RX 9070 XT', stderr: '' };
    if (args[0].endsWith('python-download.py')) {
      pythonFallbackUsed = true;
      await writeFile(args[2], 'PK fake zip');
      return { code: 0, stdout: 'PROGRESS 10 10\n', stderr: '' };
    }
    if (args[0] === '-m' && args[1] === 'zipfile') {
      const extractDir = args[args.length - 1];
      const inner = path.join(extractDir, 'ComfyUI-0.48.2');
      await mkdir(inner, { recursive: true });
      await writeFile(path.join(inner, 'main.py'), '# fake engine\n');
      await writeFile(path.join(inner, 'comfyui_version.py'), '__version__ = "0.48.2"\n');
      return { code: 0, stdout: '', stderr: '' };
    }
    throw new Error(`Unexpected command: ${args.join(' ')}`);
  };
  const fetchImpl = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }); };
  const runtime = createEngineRuntime({ dataRoot: temporary, manifest, python: path.join(basePythonDir, 'python.exe'), fetchImpl, runImpl, backend: 'rocm' });
  const installed = await runtime.install();
  assert.equal(pythonFallbackUsed, true);
  assert.equal(installed.installed, true);
  assert.equal(installed.verified, true);
});

test('NVIDIA CUDA backend profile is auto-detected and installs cu128 wheels', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-runtime-cuda-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const basePythonDir = path.join(temporary, 'base-python');
  await mkdir(basePythonDir, { recursive: true });
  await writeFile(path.join(basePythonDir, 'python.exe'), 'fake-python');
  const manifest = await loadV4Manifest();
  const calls = [];
  const stages = [];
  const runImpl = async (command, args) => {
    calls.push(args);
    if (args[0] === '-m' && args[1] === 'pip' && args[2] === '--version') return { code: 0, stdout: 'pip 25.0', stderr: '' };
    if (args[0] === '-m' && args[1] === 'pip' && args[2] === 'install') return { code: 0, stdout: 'installed', stderr: '' };
    if (args[0] === '-m' && args[1] === 'zipfile') {
      const extractDir = args[args.length - 1];
      const inner = path.join(extractDir, 'ComfyUI-0.48.2');
      await mkdir(inner, { recursive: true });
      await writeFile(path.join(inner, 'main.py'), '# fake engine\n');
      await writeFile(path.join(inner, 'comfyui_version.py'), '__version__ = "0.48.2"\n');
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === '-c') return { code: 0, stdout: '2.9.1+cu128 True NVIDIA GeForce RTX 4080', stderr: '' };
    throw new Error(`Unexpected command: ${args.join(' ')}`);
  };
  const fetchImpl = async (url) => {
    if (url.includes('get-pip.py')) return new Response(Buffer.from('# get pip'), { status: 200, headers: { 'content-length': '8' } });
    if (url.includes('codeload.github.com')) return new Response(Buffer.from('PK fake zip bytes'), { status: 200, headers: { 'content-length': '17' } });
    return new Response('not found', { status: 404 });
  };
  const runtime = createEngineRuntime({
    dataRoot: temporary, manifest, python: path.join(basePythonDir, 'python.exe'), fetchImpl, runImpl,
    detectBackend: () => ({ backend: 'cuda', gpuName: 'NVIDIA GeForce RTX 4080', source: 'test-detect' }),
  });
  const before = await runtime.state();
  assert.equal(before.backend, 'cuda');
  assert.equal(before.runtimeId, 'cuda-windows-cu128-py312');
  assert.match(before.label, /CUDA 12\.8/);
  assert.match(before.envDir.replace(/\\/g, '/'), /v4\/engine\/cuda-cu128$/);
  assert.equal(before.gpuDetected.source, 'test-detect');
  const installed = await runtime.install({ onProgress: (event) => stages.push(event.stage) });
  assert.equal(installed.installed, true);
  assert.equal(installed.verified, true);
  assert.ok(stages.includes('torch'), 'CUDA wheel install reports the torch stage');
  const wheelCall = calls.find((args) => args.includes('install') && args.some((arg) => arg.includes('pytorch.org')));
  assert.ok(wheelCall, 'CUDA profile installs PyTorch CUDA wheels');
  assert.ok(wheelCall.some((arg) => arg.includes('torch-2.9.1%2Bcu128-cp312-cp312-win_amd64.whl')));
  assert.ok(wheelCall.some((arg) => arg.includes('torchvision-0.24.1%2Bcu128')));
  assert.equal(wheelCall.some((arg) => arg.includes('radeon.com')), false);
  const envPython = path.join(temporary, 'v4', 'engine', 'cuda-cu128', 'python.exe');
  assert.equal(await readFile(envPython, 'utf8'), 'fake-python');
});

test('runtime install falls back to the persistent bundled-Python cache when the portable temp copy vanished', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-runtime-cache-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const persistedDir = path.join(temporary, 'v4', 'base-python', '3.12');
  await mkdir(persistedDir, { recursive: true });
  await writeFile(path.join(persistedDir, 'python.exe'), 'cached-python');
  await writeFile(path.join(persistedDir, 'python312._pth'), 'python312.zip\n');
  const manifest = await loadV4Manifest();
  const runImpl = async (_command, args) => {
    if (args[0] === '-m' && args[1] === 'pip' && args[2] === '--version') return { code: 0, stdout: 'pip 25.0', stderr: '' };
    if (args[0] === '-m' && args[1] === 'pip' && args[2] === 'install') return { code: 0, stdout: 'installed', stderr: '' };
    if (args[0] === '-m' && args[1] === 'zipfile') {
      const inner = path.join(args[args.length - 1], 'ComfyUI-0.48.2');
      await mkdir(inner, { recursive: true });
      await writeFile(path.join(inner, 'main.py'), '# fake engine\n');
      await writeFile(path.join(inner, 'comfyui_version.py'), '__version__ = "0.48.2"\n');
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === '-c') return { code: 0, stdout: '2.9.1+rocm7.2.1 True AMD Radeon RX 9070 XT\n', stderr: '' };
    throw new Error(`Unexpected command: ${args.join(' ')}`);
  };
  const fetchImpl = async (url) => {
    if (url.includes('codeload.github.com')) return new Response(Buffer.from('PK fake zip bytes'), { status: 200, headers: { 'content-length': '17' } });
    return new Response('not found', { status: 404 });
  };
  const vanished = path.join(temporary, 'Temp', 'vanished-extraction', 'resources', 'engine', 'runtime', 'python', 'python.exe');
  const runtime = createEngineRuntime({ dataRoot: temporary, manifest, python: vanished, fetchImpl, runImpl, backend: 'rocm' });
  const installed = await runtime.install();
  assert.equal(installed.installed, true);
  assert.equal(await readFile(path.join(temporary, 'v4', 'engine', 'rocm-7.2.1', 'python.exe'), 'utf8'), 'cached-python');

  const missing = createEngineRuntime({ dataRoot: path.join(temporary, 'empty'), manifest, python: vanished, fetchImpl, runImpl, backend: 'rocm' });
  await assert.rejects(() => missing.install(), /Bundled Python runtime not found.*restart Content Engine/s);
});
