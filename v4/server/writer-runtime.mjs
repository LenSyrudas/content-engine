// Bundled script-writer runtime: runs the single-file llama.cpp server (Vulkan build, works on
// AMD and NVIDIA Windows GPUs) against the Qwen3-8B GGUF installed from the model pack. The server
// only listens on 127.0.0.1 and is stopped before film rendering (or after an idle period) so it
// never holds VRAM that LTX-2.5 needs.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

export const WRITER_MODEL_PACK = 'writer-qwen3-8b';
export const WRITER_MODEL_ID = 'qwen3-8b';
export const WRITER_ARCHIVE_PATH = 'writer/llama-b13863-bin-win-vulkan-x64.zip';
export const WRITER_GGUF_PATH = 'writer/Qwen3-8B-Q4_K_M.gguf';
export const WRITER_EXTRACT_DIR = 'writer/llama.cpp-b13863-vulkan';
export const WRITER_SERVER_FILE = 'llama-server.exe';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Extracts a standard (non-Zip64) zip archive with Node's built-in zlib. */
export async function extractZip(zipPath, destination) {
  const data = await readFile(zipPath);
  let eocd = -1;
  for (let index = data.length - 22; index >= Math.max(0, data.length - 65557); index -= 1) {
    if (data.readUInt32LE(index) === 0x06054b50) { eocd = index; break; }
  }
  if (eocd < 0) throw new Error(`Not a zip archive: ${zipPath}`);
  const entryCount = data.readUInt16LE(eocd + 10);
  const centralOffset = data.readUInt32LE(eocd + 16);
  const root = path.resolve(destination);
  const rootPrefix = root + path.sep;
  await mkdir(root, { recursive: true });
  let offset = centralOffset;
  let files = 0;
  for (let entry = 0; entry < entryCount; entry += 1) {
    if (data.readUInt32LE(offset) !== 0x02014b50) throw new Error(`Invalid zip central directory at entry ${entry}.`);
    const method = data.readUInt16LE(offset + 10);
    const compressedSize = data.readUInt32LE(offset + 20);
    const nameLength = data.readUInt16LE(offset + 28);
    const extraLength = data.readUInt16LE(offset + 30);
    const commentLength = data.readUInt16LE(offset + 32);
    const localOffset = data.readUInt32LE(offset + 42);
    const name = data.subarray(offset + 46, offset + 46 + nameLength).toString('utf8').replace(/\\/g, '/');
    offset += 46 + nameLength + extraLength + commentLength;
    if (!name || name.startsWith('/') || name.split('/').includes('..') || /^[a-zA-Z]:/.test(name)) {
      throw new Error(`Unsafe path in zip archive: ${name}`);
    }
    const target = path.resolve(root, name);
    if (target !== root && !target.startsWith(rootPrefix)) throw new Error(`Unsafe path in zip archive: ${name}`);
    if (name.endsWith('/')) { await mkdir(target, { recursive: true }); continue; }
    if (data.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`Invalid zip local header for ${name}.`);
    const localNameLength = data.readUInt16LE(localOffset + 26);
    const localExtraLength = data.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = data.subarray(start, start + compressedSize);
    let content;
    if (method === 0) content = compressed;
    else if (method === 8) content = inflateRawSync(compressed);
    else throw new Error(`Unsupported zip compression method ${method} for ${name}.`);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
    files += 1;
  }
  return files;
}

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * createWriterRuntime({ dataRoot, manifest, store }) -> { installed(), ensureStarted(), stop(),
 * scheduleStop(), state() }. `ensureStarted()` extracts the llama.cpp zip, launches llama-server
 * on an ephemeral loopback port and resolves once /health is ready.
 */
export function createWriterRuntime({
  dataRoot, store = null, modelPackId = WRITER_MODEL_PACK, model = WRITER_MODEL_ID,
  modelRoot = null, archivePath = null, ggufPath = null, extractDir = null,
  spawnImpl = spawn, fetchImpl = (...args) => fetch(...args), extractImpl = extractZip,
  ctxSize = 8192, gpuLayers = 99, startupTimeoutMs = 180000, healthIntervalMs = 300,
  idleStopMs = 180000, stopTimeoutMs = 5000, platform = process.platform,
} = {}) {
  if (!dataRoot && !modelRoot) throw new Error('createWriterRuntime requires dataRoot.');
  const root = modelRoot || path.join(dataRoot, 'v4', 'models');
  const archive = archivePath || path.join(root, WRITER_ARCHIVE_PATH);
  const gguf = ggufPath || path.join(root, WRITER_GGUF_PATH);
  const runtimeDir = extractDir || path.join(root, WRITER_EXTRACT_DIR);
  const serverExe = path.join(runtimeDir, WRITER_SERVER_FILE);
  const readyMarker = path.join(runtimeDir, '.extracted.json');

  let child = null;
  let port = null;
  let starting = null;
  let idleTimer = null;
  let logTail = '';
  let exitHookInstalled = false;
  let lastStart = null;

  async function installed() {
    if (store && typeof store.packInstalled === 'function') {
      try { return await store.packInstalled(modelPackId); } catch { return false; }
    }
    try {
      const [zipInfo, modelInfo] = await Promise.all([stat(archive), stat(gguf)]);
      return zipInfo.isFile() && modelInfo.isFile() && modelInfo.size > 1_000_000;
    } catch { return false; }
  }

  function clearIdle() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  }

  function scheduleStop(ms = idleStopMs) {
    clearIdle();
    if (!child && !starting) return;
    idleTimer = setTimeout(() => { stop().catch(() => {}); }, Math.max(10, Number(ms) || idleStopMs));
    idleTimer.unref?.();
  }

  async function ensureExtracted() {
    if (!existsSync(archive)) throw new Error(`The bundled writer archive is missing: ${archive}. Install the writer-qwen3-8b model pack.`);
    if (!existsSync(gguf)) throw new Error(`The bundled writer model is missing: ${gguf}. Install the writer-qwen3-8b model pack.`);
    const zipInfo = await stat(archive);
    let marker = null;
    try { marker = JSON.parse(readFileSync(readyMarker, 'utf8')); } catch { marker = null; }
    if (marker && marker.size === zipInfo.size && marker.mtimeMs === zipInfo.mtimeMs && existsSync(serverExe)) return;
    await rm(runtimeDir, { recursive: true, force: true });
    await mkdir(runtimeDir, { recursive: true });
    await extractImpl(archive, runtimeDir);
    if (!existsSync(serverExe)) throw new Error(`The writer archive did not contain ${WRITER_SERVER_FILE}.`);
    writeFileSync(readyMarker, JSON.stringify({ size: zipInfo.size, mtimeMs: zipInfo.mtimeMs, extractedAt: new Date().toISOString() }));
  }

  async function waitForHealth(proc, targetPort, exited) {
    const deadline = Date.now() + startupTimeoutMs;
    const url = `http://127.0.0.1:${targetPort}/health`;
    while (Date.now() < deadline) {
      if (exited.value || proc.exitCode !== null) return false;
      try {
        const response = await fetchImpl(url, { signal: AbortSignal.timeout(2000) });
        if (response.ok) return true;
      } catch { /* not ready yet */ }
      if (exited.value || proc.exitCode !== null) return false;
      await delay(healthIntervalMs);
    }
    return false;
  }

  async function launch(targetPort, layers) {
    const args = [
      '-m', gguf, '--host', '127.0.0.1', '--port', String(targetPort),
      '-c', String(ctxSize), '-ngl', String(layers), '--parallel', '1', '--no-webui', '--reasoning-budget', '0',
    ];
    logTail = '';
    const proc = spawnImpl(serverExe, args, { cwd: runtimeDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const append = (chunk) => { logTail = `${logTail}${String(chunk)}`.slice(-12000); };
    proc.stdout?.on?.('data', append);
    proc.stderr?.on?.('data', append);
    const exited = { value: false, code: null, signal: null, error: null };
    proc.on?.('error', (error) => { exited.value = true; exited.error = error; });
    proc.on?.('exit', (code, signal) => { exited.value = true; exited.code = code; exited.signal = signal; });
    const ok = await waitForHealth(proc, targetPort, exited);
    if (ok) return { proc, exited };
    try { proc.kill(); } catch { /* ignore */ }
    const detail = [exited.error?.message, exited.code !== null && exited.code !== undefined ? `exit code ${exited.code}` : null, logTail.trim().slice(-700)]
      .filter(Boolean).join(' | ');
    const error = new Error(`The bundled writer server failed to start on 127.0.0.1:${targetPort}${detail ? `: ${detail}` : ' (timed out waiting for /health)'}`);
    error.exitedEarly = exited.value;
    throw error;
  }

  async function ensureStarted({ onStage } = {}) {
    clearIdle();
    if (child && port) {
      return { baseUrl: `http://127.0.0.1:${port}`, port, model, provider: 'llama.cpp', running: true };
    }
    if (starting) return starting;
    starting = (async () => {
      if (platform !== 'win32' && !extractDir) throw new Error('The bundled writer runtime ships only Windows llama.cpp binaries.');
      await ensureExtracted();
      const targetPort = await reservePort();
      onStage?.({ stage: 'writer:load', percent: 1, message: 'Starting the bundled writer model (Qwen3 8B)…' });
      let launched;
      let layers = gpuLayers;
      try {
        launched = await launch(targetPort, layers);
      } catch (error) {
        if (gpuLayers === 0 || !error.exitedEarly) throw error;
        layers = 0;
        onStage?.({ stage: 'writer:load', percent: 1, message: 'GPU backend unavailable — loading the writer model on CPU (slower)…' });
        launched = await launch(targetPort, 0);
      }
      child = launched.proc;
      port = targetPort;
      lastStart = { at: new Date().toISOString(), port: targetPort, pid: launched.proc.pid ?? null, gpuLayers: layers };
      const proc = launched.proc;
      proc.once?.('exit', () => { if (child === proc) { child = null; port = null; } });
      if (!exitHookInstalled) {
        exitHookInstalled = true;
        process.once('exit', () => { try { child?.kill(); } catch { /* ignore */ } });
      }
      // Idle stopping is scheduled by the writer service after a generation finishes; scheduling
      // it here could kill the server in the middle of a long screenplay.
      return { baseUrl: `http://127.0.0.1:${targetPort}`, port: targetPort, model, provider: 'llama.cpp', running: true };
    })();
    try { return await starting; } finally { starting = null; }
  }

  async function stop() {
    clearIdle();
    const proc = child;
    child = null;
    port = null;
    if (!proc) return { stopped: false };
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      proc.once?.('exit', finish);
      try { proc.kill(); } catch { finish(); }
      const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } finish(); }, stopTimeoutMs);
      timer.unref?.();
    });
    return { stopped: true };
  }

  return {
    model, modelPackId, modelRoot: root, archivePath: archive, ggufPath: gguf, extractDir: runtimeDir, serverExe,
    installed, ensureStarted, stop, scheduleStop,
    state: () => ({ running: Boolean(child), port, baseUrl: child && port ? `http://127.0.0.1:${port}` : null, model, lastStart }),
  };
}
