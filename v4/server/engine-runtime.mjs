import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { detectGpuBackend } from './gpu.mjs';
import { decodeWheelFileName, detectOfflineDir, offlineSummary, readOfflineBundle } from './offline.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, '..', '..');
const GET_PIP_URL = 'https://bootstrap.pypa.io/get-pip.py';
const COMFY_VERSION_PATTERN = /__version__\s*=\s*["']([^"']+)["']/;

function defaultRun(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONUNBUFFERED: '1', ...(options.env || {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const onAbort = () => {
      if (child.exitCode !== null) return;
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else child.kill('SIGTERM');
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk) => { stdout = `${stdout}${chunk}`.slice(-20000); options.onOutput?.(String(chunk)); });
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-20000); options.onOutput?.(String(chunk)); });
    child.on('error', reject);
    child.on('close', (code) => {
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr });
    });
  });
}

const PYTHON_DOWNLOAD_SCRIPT = `import os, sys, urllib.request
url, target = sys.argv[1], sys.argv[2]
part = target + ".part"
request = urllib.request.Request(url, headers={"User-Agent": "ContentEngine-v4-Runtime/1.0"})
with urllib.request.urlopen(request, timeout=120) as response, open(part, "wb") as handle:
    total = int(response.headers.get("Content-Length") or 0)
    received = 0
    while True:
        chunk = response.read(1024 * 1024)
        if not chunk:
            break
        handle.write(chunk)
        received += len(chunk)
        print(f"PROGRESS {received} {total}", flush=True)
if total and received != total:
    raise SystemExit(f"size mismatch: {received} != {total}")
os.replace(part, target)
`;

async function downloadFile(url, target, { fetchImpl, signal, onProgress }) {
  await mkdir(path.dirname(target), { recursive: true });
  let response;
  try {
    response = await fetchImpl(url, { headers: { 'User-Agent': 'ContentEngine-v4-Runtime/1.0' }, signal, redirect: 'follow' });
  } catch (error) {
    const cause = error?.cause ? `${error.cause.code || error.cause.name || ''} ${error.cause.message || ''}`.trim() : '';
    throw new Error(`Network error downloading ${url}: ${error.message}${cause ? ` (${cause})` : ''}`);
  }
  if (!response.ok || !response.body) throw new Error(`Download failed (HTTP ${response.status}): ${url}`);
  const total = Number(response.headers.get('content-length')) || 0;
  let received = 0;
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      onProgress?.(received, total);
      callback(null, chunk);
    },
  });
  const part = `${target}.part`;
  await pipeline(Readable.fromWeb(response.body), counter, createWriteStream(part));
  await rm(target, { force: true });
  await rename(part, target);
  return target;
}

export async function readComfyUiVersion(engineDir) {
  try {
    const text = await readFile(path.join(engineDir, 'comfyui_version.py'), 'utf8');
    return COMFY_VERSION_PATTERN.exec(text)?.[1] || null;
  } catch {
    return null;
  }
}

export function resolvePythonPath(python) {
  const direct = path.resolve(python);
  if (existsSync(direct)) return direct;
  const result = process.platform === 'win32'
    ? spawnSync('where', [python], { encoding: 'utf8', windowsHide: true })
    : spawnSync('which', [python], { encoding: 'utf8', windowsHide: true });
  if (result.status === 0) {
    const first = result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    if (first && existsSync(first)) return first;
  }
  return direct;
}

async function readMarker(markerPath) {
  try {
    return JSON.parse(await readFile(markerPath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Manages the bundled v4 Python 3.12 + PyTorch (AMD ROCm or NVIDIA CUDA profile, auto-detected)
 * + headless engine runtime. Everything lives under `<dataRoot>/v4/engine`; the user never
 * installs or configures it.
 */
export function createEngineRuntime({
  dataRoot, manifest, python, requirementsPath, fetchImpl = (...args) => fetch(...args), runImpl = defaultRun, offlineDir = undefined,
  backend = null, detectBackend = detectGpuBackend,
}) {
  if (!dataRoot) throw new Error('createEngineRuntime requires dataRoot.');
  if (!manifest?.runtime) throw new Error('createEngineRuntime requires a v4 manifest with runtime info.');
  if (!python) throw new Error('createEngineRuntime requires the bundled base python path.');
  const runtimes = manifest.runtimes || { [manifest.runtime.backend || 'rocm']: manifest.runtime };
  const forcedBackend = backend ? { backend: String(backend).toLowerCase(), gpuName: null, source: 'option' } : null;
  const detected = forcedBackend || (detectBackend ? detectBackend() : { backend: 'rocm', gpuName: null, source: 'default' });
  const selectedBackend = runtimes[detected.backend] ? detected.backend : (runtimes.rocm ? 'rocm' : Object.keys(runtimes)[0]);
  const runtimeSpec = runtimes[selectedBackend] || manifest.runtime;
  const runtimeBackend = runtimeSpec.backend || selectedBackend;
  const gpuInfo = { backend: runtimeBackend, gpuName: detected.gpuName || null, source: detected.source || 'auto' };
  const v4Root = path.join(dataRoot, 'v4');
  const engineRoot = path.join(v4Root, 'engine');
  const envDir = path.join(v4Root, runtimeSpec.envDir);
  const engineDir = path.join(engineRoot, 'comfyui');
  const cacheDir = path.join(engineRoot, 'downloads');
  const markerPath = path.join(engineRoot, 'runtime-install.json');
  const envPython = path.join(envDir, 'python.exe');
  const requirementsFile = requirementsPath || path.join(REPO_ROOT, runtimeSpec.pipRequirementsFile);
  const engineArchive = path.join(cacheDir, `comfyui-${runtimeSpec.engine.version}.zip`);

  function report(onProgress, stage, percent, message) {
    onProgress?.({ stage, percent: Math.max(0, Math.min(100, Math.round(percent))), message });
  }

  async function requirementsDigest() {
    try {
      return createHash('sha256').update(await readFile(requirementsFile)).digest('hex');
    } catch {
      return null;
    }
  }

  // Offline bundle: undefined = auto-detect, null = disabled, string = explicit folder.
  function resolveOffline() {
    if (offlineDir === null) return null;
    const dir = typeof offlineDir === 'string' ? offlineDir : detectOfflineDir();
    return readOfflineBundle(dir);
  }

  function offlineInfo() {
    const bundle = resolveOffline();
    return bundle ? offlineSummary(bundle) : { available: false };
  }

  async function state() {
    const envReady = existsSync(envPython);
    const engineReady = existsSync(path.join(engineDir, 'main.py'));
    const engineVersion = engineReady ? await readComfyUiVersion(engineDir) : null;
    const marker = await readMarker(markerPath);
    const reuse = Boolean(marker && marker.runtimeId === runtimeSpec.id);
    const digest = await requirementsDigest();
    const requirementsInstalled = Boolean(reuse && marker.requirementsInstalled && digest && marker.requirementsHash === digest);
    return {
      runtimeId: runtimeSpec.id,
      backend: runtimeBackend,
      label: runtimeSpec.label || (runtimeBackend === 'cuda' ? 'NVIDIA CUDA' : 'AMD ROCm'),
      gpu: runtimeSpec.gpu,
      driver: runtimeSpec.driver,
      gpuDetected: gpuInfo,
      envDir,
      engineDir,
      envPython,
      markerPath,
      envReady,
      engineReady,
      engineVersion,
      expectedEngineVersion: runtimeSpec.engine.version,
      wheelsInstalled: Boolean(reuse && marker.wheelsInstalled),
      requirementsInstalled,
      requirementsChanged: Boolean(reuse && marker.requirementsInstalled && digest && marker.requirementsHash !== digest),
      installed: envReady && engineReady && engineVersion === runtimeSpec.engine.version && Boolean(reuse && marker.wheelsInstalled && requirementsInstalled),
      verified: Boolean(reuse && marker.verified),
      verification: reuse ? marker.verification || null : null,
    };
  }

  async function run(command, args, options = {}) {
    const result = await runImpl(command, args, options);
    if (result?.code !== 0) {
      const tail = `${result?.stderr || ''}\n${result?.stdout || ''}`.trim().slice(-1800);
      throw new Error(`${options.label || path.basename(command)} failed (exit ${result?.code ?? 'unknown'}).${tail ? `\n${tail}` : ''}`);
    }
    return result;
  }

  async function verify() {
    const current = await state();
    if (!current.envReady || !current.engineReady) throw new Error('The v4 engine runtime is not installed yet.');
    const result = await runImpl(envPython, runtimeSpec.verificationCommand, { cwd: engineDir });
    const verified = result?.code === 0;
    const verification = {
      verified,
      output: String(result?.stdout || '').trim().slice(-1200),
      error: verified ? null : String(result?.stderr || result?.stdout || '').trim().slice(-1800),
      checkedAt: new Date().toISOString(),
    };
    const marker = (await readMarker(markerPath)) || {};
    await mkdir(engineRoot, { recursive: true });
    await writeFile(markerPath, JSON.stringify({ ...marker, runtimeId: runtimeSpec.id, verified, verification }, null, 2));
    return verification;
  }

  async function ensureReady() {
    let current = await state();
    if (!current.installed && current.requirementsChanged) {
      // A newer build added pinned engine dependencies (e.g. the narration worker): install just
      // those requirements into the existing environment instead of redoing the ROCm wheels.
      await install();
      current = await state();
    }
    if (!current.installed) throw new Error(`The v4 engine runtime (${runtimeSpec.label || runtimeBackend}) is not installed. Install it from the Models page (bundled engine setup) first.`);
    const verification = await verify();
    if (!verification.verified) {
      const stack = runtimeBackend === 'cuda' ? 'CUDA PyTorch' : 'ROCm PyTorch';
      throw new Error(`${stack} could not use the GPU on this machine. Required: Windows 11, ${runtimeSpec.gpu}, ${runtimeSpec.driver}, Python 3.12. ${verification.error || ''}`.trim());
    }
    return verification;
  }

  async function install({ onProgress, signal, force = false } = {}) {
    let basePython = resolvePythonPath(python);
    if (!existsSync(basePython)) {
      // The desktop app caches a private copy of the bundled interpreter here at startup so the
      // portable build's %TEMP% extraction folder can disappear without breaking a runtime install.
      const persisted = path.join(v4Root, 'base-python', '3.12', 'python.exe');
      if (existsSync(persisted)) basePython = persisted;
    }
    if (!existsSync(basePython)) {
      throw new Error(`Bundled Python runtime not found at ${basePython}. In the portable app the bundled runtime is extracted to %TEMP%; restart Content Engine so it is extracted again, keep the app open while installing, and check that antivirus did not quarantine resources\\engine\\runtime\\python\\python.exe.`);
    }
    await mkdir(engineRoot, { recursive: true });
    await mkdir(cacheDir, { recursive: true });
    let marker = (await readMarker(markerPath)) || {};
    if (marker.runtimeId !== runtimeSpec.id) marker = { runtimeId: runtimeSpec.id };
    const digest = await requirementsDigest();
    const offline = resolveOffline();
    const offlineBackendEntry = offline?.wheelsByBackend?.[runtimeBackend] || null;
    const offlineWheelsRel = offlineBackendEntry
      ? (offlineBackendEntry.dir || path.join('wheels', runtimeBackend))
      : (Array.isArray(offline?.wheels) && offline.wheels.length ? 'wheels' : null);
    const offlineWheelsDir = offlineWheelsRel && existsSync(path.join(offline.dir, offlineWheelsRel)) ? path.join(offline.dir, offlineWheelsRel) : null;
    const offlineEngineZip = offline?.engineZip && existsSync(path.join(offline.dir, offline.engineZip)) ? path.join(offline.dir, offline.engineZip) : null;
    const offlineGetPip = offline?.getPip && existsSync(path.join(offline.dir, offline.getPip)) ? path.join(offline.dir, offline.getPip) : null;
    const offlineLabel = offlineWheelsDir ? ` (offline bundle: ${offline.dir})` : '';
    const declaredWheelBackends = offline?.wheelsByBackend ? Object.keys(offline.wheelsByBackend) : [];
    const offlineWheelMismatch = Boolean(offline && declaredWheelBackends.length && !offlineWheelsDir);
    if (offlineWheelMismatch) {
      if (!offlineBackendEntry) throw new Error(`Offline bundle has runtime wheels for ${declaredWheelBackends.join(', ')} but not ${runtimeBackend}. Re-export with --backend all (or --backend ${runtimeBackend}).`);
      throw new Error(`Offline bundle wheelhouse folder for ${runtimeBackend} is missing (${offlineWheelsRel}). Re-export the offline bundle.`);
    }
    if (offlineWheelsDir && offline?.runtimeId && offline.runtimeId !== runtimeSpec.id) {
      throw new Error(`Offline bundle was built for ${offline.runtimeId}, but this PC uses ${runtimeSpec.id} (${runtimeBackend}). Re-export the offline kit with --backend ${runtimeBackend}, or remove the wheelhouse for this backend.`);
    }
    const torchStage = runtimeBackend === 'cuda' ? 'torch' : 'rocm';

    // 1. Isolated Python 3.12 runtime copied from the bundled interpreter.
    if (!existsSync(envPython)) {
      report(onProgress, 'python', 2, 'Preparing the isolated Python 3.12 runtime…');
      await rm(envDir, { recursive: true, force: true });
      await cp(path.dirname(basePython), envDir, { recursive: true, force: true });
    }
    if (!existsSync(envPython)) throw new Error(`Could not create the isolated Python runtime at ${envDir}.`);

    // 2. pip bootstrap (the bundled runtime ships without pip).
    const pipCheck = await runImpl(envPython, ['-m', 'pip', '--version']);
    if (pipCheck?.code !== 0) {
      report(onProgress, 'python', 5, 'Bootstrapping pip in the isolated runtime…');
      const getPip = path.join(cacheDir, 'get-pip.py');
      if (!existsSync(getPip) && offlineGetPip) {
        await cp(offlineGetPip, getPip);
      } else if (!existsSync(getPip)) {
        if (offline && offlineLabel) throw new Error(`Offline bundle is missing get-pip.py and the base Python has no pip. Re-export the bundle or install online.`);
        await downloadFile(GET_PIP_URL, getPip, { fetchImpl, signal });
      }
      if (offlineWheelsDir) {
        await run(envPython, [getPip, '--no-index', '--find-links', offlineWheelsDir, 'pip', '--no-cache-dir', '--no-warn-script-location', '--disable-pip-version-check'], { label: 'pip bootstrap (offline wheelhouse)', signal });
      } else {
        await run(envPython, [getPip, '--no-cache-dir', '--no-warn-script-location', '--disable-pip-version-check'], { label: 'pip bootstrap', signal });
      }
    }

    // 3. PyTorch wheels for the detected GPU backend (AMD ROCm 7.2.1 or NVIDIA CUDA 12.8).
    if (force || !marker.wheelsInstalled) {
      report(onProgress, torchStage, 10, `Installing ${runtimeSpec.label || (runtimeBackend === 'cuda' ? 'CUDA' : 'ROCm')} PyTorch wheels (several GB, one time)…${offlineLabel}`);
      // A forced reinstall replaces the wheel files and regenerates pip console-script launchers
      // (Scripts\offload-arch.exe embeds the absolute python path and goes stale if the env moved).
      const forceArgs = force ? ['--force-reinstall', '--no-deps'] : [];
      let wheelArgs;
      if (offlineWheelsDir) {
        wheelArgs = runtimeSpec.wheels.map((wheel) => path.join(offlineWheelsDir, decodeWheelFileName(wheel.url)));
        const missing = wheelArgs.filter((file) => !existsSync(file));
        if (missing.length) throw new Error(`Offline bundle wheels/ is missing: ${missing.map((file) => path.basename(file)).join(', ')}. Re-export the offline bundle or install online.`);
        wheelArgs = ['--no-index', '--find-links', offlineWheelsDir, ...wheelArgs];
      } else {
        wheelArgs = runtimeSpec.wheels.map((wheel) => wheel.url);
      }
      await run(envPython, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-cache-dir', ...forceArgs, ...wheelArgs], { label: `${runtimeBackend === 'cuda' ? 'CUDA' : 'ROCm'} PyTorch install`, signal });
      marker.wheelsInstalled = true;
      await writeFile(markerPath, JSON.stringify(marker, null, 2));
    }

    // 4. Pinned engine Python dependencies (from ComfyUI 0.48.2, torch excluded).
    if (force || !marker.requirementsInstalled || marker.requirementsHash !== digest) {
      report(onProgress, 'requirements', 62, `Installing pinned engine dependencies…${offlineLabel}`);
      if (!existsSync(requirementsFile)) throw new Error(`Engine requirements file not found: ${requirementsFile}`);
      const offlineArgs = offlineWheelsDir ? ['--no-index', '--find-links', offlineWheelsDir] : [];
      await run(envPython, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-cache-dir', ...offlineArgs, '-r', requirementsFile], { label: 'Engine requirements install', signal });
      marker.requirementsInstalled = true;
      marker.requirementsHash = digest;
      await writeFile(markerPath, JSON.stringify(marker, null, 2));
    }

    // 5. Pinned headless engine source.
    const currentVersion = await readComfyUiVersion(engineDir);
    if (force || currentVersion !== runtimeSpec.engine.version) {
      report(onProgress, 'engine', 86, `Preparing the bundled engine (${runtimeSpec.engine.version})…`);
      if (!existsSync(engineArchive)) {
        if (offlineWheelsDir && offlineEngineZip) {
          await cp(offlineEngineZip, engineArchive);
        } else if (offlineWheelsDir) {
          throw new Error(`Offline bundle is missing the ComfyUI ${runtimeSpec.engine.version} archive. Re-export the offline bundle or install online.`);
        } else {
          const engineProgress = (received, total) => report(onProgress, 'engine', 86 + (total ? (received / total) * 6 : 0), 'Downloading the bundled engine source…');
          const candidates = [...new Set([runtimeSpec.engine.url, ...(runtimeSpec.engine.urls || [])])];
          if (runtimeSpec.engine.url.includes('codeload.github.com')) {
            candidates.push(runtimeSpec.engine.url.replace('codeload.github.com', 'github.com').replace('/zip/refs/tags/', '/archive/refs/tags/'));
          }
          let nodeError = null;
          for (const url of candidates) {
            for (let attempt = 1; attempt <= 2 && !existsSync(engineArchive); attempt += 1) {
              try {
                await downloadFile(url, engineArchive, { fetchImpl, signal, onProgress: engineProgress });
                nodeError = null;
              } catch (error) {
                nodeError = error;
                if (signal?.aborted) throw error;
              }
            }
            if (existsSync(engineArchive)) break;
          }
          if (!existsSync(engineArchive)) {
            // Node's fetch does not use the Windows proxy/certificate store; Python's urllib does.
            report(onProgress, 'engine', 88, 'Retrying engine download through Python (system proxy and certificates)…');
            const script = path.join(cacheDir, 'python-download.py');
            await writeFile(script, PYTHON_DOWNLOAD_SCRIPT);
            await rm(`${engineArchive}.part`, { force: true });
            const result = await runImpl(envPython, [script, runtimeSpec.engine.url, engineArchive], {
              signal,
              onOutput: (chunk) => {
                const match = /PROGRESS (\d+) (\d+)/.exec(String(chunk));
                if (match) engineProgress(Number(match[1]), Number(match[2]));
              },
            });
            if (result?.code !== 0 || !existsSync(engineArchive)) {
              const pythonError = String(result?.stderr || result?.stdout || '').trim().slice(-500);
              throw new Error(`Engine download failed. Node fetch: ${nodeError?.message || 'failed'}. Python fallback: ${pythonError || `exit ${result?.code}`}`);
            }
          }
        }
      }
      const extractDir = path.join(engineRoot, 'engine-extract');
      await rm(extractDir, { recursive: true, force: true });
      await mkdir(extractDir, { recursive: true });
      await run(envPython, ['-m', 'zipfile', '-e', engineArchive, extractDir], { label: 'Engine archive extraction', signal });
      const entries = await readdir(extractDir, { withFileTypes: true });
      let sourceDir = null;
      if (existsSync(path.join(extractDir, 'main.py'))) sourceDir = extractDir;
      else {
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const candidate = path.join(extractDir, entry.name);
          if (existsSync(path.join(candidate, 'main.py'))) { sourceDir = candidate; break; }
        }
      }
      if (!sourceDir) throw new Error('The downloaded engine archive did not contain main.py.');
      await rm(engineDir, { recursive: true, force: true });
      await rename(sourceDir, engineDir);
      await rm(extractDir, { recursive: true, force: true });
      const installedVersion = await readComfyUiVersion(engineDir);
      if (installedVersion !== runtimeSpec.engine.version) throw new Error(`Engine version mismatch: expected ${runtimeSpec.engine.version}, found ${installedVersion || 'unknown'}.`);
    }

    // 6. ROCm GPU verification.
    report(onProgress, 'verify', 96, 'Verifying the ROCm GPU runtime…');
    const verification = await verify();
    marker = { ...((await readMarker(markerPath)) || {}), runtimeId: runtimeSpec.id, engineVersion: runtimeSpec.engine.version, wheelsInstalled: true, requirementsInstalled: true, requirementsHash: digest, installedAt: new Date().toISOString(), verified: verification.verified, verification };
    await writeFile(markerPath, JSON.stringify(marker, null, 2));
    report(onProgress, 'done', 100, verification.verified ? 'ROCm engine runtime is installed and verified.' : 'Engine runtime installed, but ROCm GPU verification failed.');
    return state();
  }

  function launchInfo() {
    return { python: envPython, engineDir, envDir };
  }

  return { state, verify, ensureReady, install, launchInfo, offlineInfo, paths: { v4Root, engineRoot, envDir, engineDir, cacheDir, markerPath, requirementsFile } };
}
