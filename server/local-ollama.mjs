import { cp, mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { createLocalHttpServiceManager } from './local-http-service.mjs';
import { createProcessRunner, downloadVerified, pathExists, stopProcessTree } from './local-service-utils.mjs';

export const OLLAMA_MODEL = 'qwen3:8b';
export const OLLAMA_ENDPOINT = 'http://127.0.0.1:11434/v1';
export const OLLAMA_ORIGIN = 'http://127.0.0.1:11434';
const ARCHIVE = {
  name: 'ollama-windows-amd64-v0.40.16.zip',
  url: 'https://github.com/ollama/ollama/releases/download/v0.40.16/ollama-windows-amd64.zip',
  bytes: 1618244995,
  sha256: '50fcf5ad54277f2fa5d173ebfc93bcb017adbc0c9ef2314daabc96ca9e6aa64e',
};

async function findExecutable(root) {
  if (await pathExists(path.join(root, 'ollama.exe'))) return path.join(root, 'ollama.exe');
  let entries = [];
  try { entries = await readdir(root, { withFileTypes: true }); } catch { return null; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const nested = path.join(root, entry.name);
    if (await pathExists(path.join(nested, 'ollama.exe'))) return path.join(nested, 'ollama.exe');
  }
  return null;
}

function manifestPath(modelsRoot) {
  return path.join(modelsRoot, 'manifests', 'registry.ollama.ai', 'library', 'qwen3', '8b');
}

export function createLocalOllamaManager({ dataRoot, engineRoot }) {
  const manager = createLocalHttpServiceManager({
    name: 'Ollama', endpoint: OLLAMA_ORIGIN, healthPath: '/api/tags', dataRoot, engineRoot, folder: 'ollama-runtime',
    discover: async (runtimeRoot) => {
      const executable = await findExecutable(runtimeRoot);
      if (!executable) return null;
      const modelsRoot = path.join(path.dirname(runtimeRoot), 'ollama-models');
      return { executable, modelsRoot, model: OLLAMA_MODEL, modelInstalled: await pathExists(manifestPath(modelsRoot)) };
    },
    launch: async (installation) => ({
      executable: installation.executable,
      args: ['serve'],
      cwd: path.dirname(installation.executable),
      env: { OLLAMA_HOST: OLLAMA_ORIGIN, OLLAMA_MODELS: installation.modelsRoot },
    }),
    configure: (installation) => {
      process.env.CONTENT_MACHINE_LLM_BASE_URL = OLLAMA_ENDPOINT;
      process.env.CONTENT_MACHINE_LLM_MODEL = installation.model || OLLAMA_MODEL;
      process.env.CONTENT_MACHINE_LLM_API_KEY = 'ollama';
      process.env.CONTENT_MACHINE_LLM_TIMEOUT = '240';
    },
    readyTimeoutSeconds: 180,
  });
  let externalModelInstalled = false;
  let availableModels = [];
  let visionModel = '';
  async function inspectExternalModel() {
    availableModels = [];
    visionModel = '';
    try {
      const response = await fetch(`${OLLAMA_ORIGIN}/api/tags`, { signal: AbortSignal.timeout(3000) });
      if (!response.ok) return false;
      const inventory = await response.json();
      availableModels = (Array.isArray(inventory.models) ? inventory.models : [])
        .filter(model => typeof model.name === 'string' && Number(model.size) > 1000000 && !model.remote_model)
        .map(model => model.name);
      if (availableModels.includes('qwen3.8:27b')) {
        const info = await fetch(`${OLLAMA_ORIGIN}/api/show`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'qwen3.8:27b' }), signal: AbortSignal.timeout(3000),
        }).catch(() => null);
        if (info?.ok && (await info.json()).capabilities?.includes('vision')) visionModel = 'qwen3.8:27b';
      }
      return availableModels.includes(OLLAMA_MODEL);
    } catch {
      return false;
    }
  }
  const state = () => ({ ...manager.state(), model: OLLAMA_MODEL, availableModels, visionModel,
    preferredWriter: ['qwen3.8:27b', OLLAMA_MODEL, 'qwen3-coder:30b-c8k', 'qwen3-coder:30b'].find(name => availableModels.includes(name)) || '',
    modelInstalled: Boolean(manager.state().installation.modelInstalled || externalModelInstalled), externalModelInstalled, endpoint: OLLAMA_ENDPOINT });
  async function initialize() { externalModelInstalled = await inspectExternalModel(); return manager.initialize().then(state); }
  async function start() { const result = await manager.start(); externalModelInstalled = await inspectExternalModel(); return state(); }
  return { ...manager, initialize, start, state };
}

export function createLocalOllamaInstaller({ dataRoot, python, manager, beforeInstall, onInstalled }) {
  let job = {
    status: 'idle', percent: 0, stage: 'Not installed',
    message: 'Install isolated Ollama and Qwen3 8B for local five-agent writing.',
    targetRoot: null, model: OLLAMA_MODEL, receivedBytes: 0, totalBytes: ARCHIVE.bytes,
  };
  let controller = null;
  let activeProcess = null;
  let cancelled = false;
  let log = '';

  const state = () => ({ ...job, active: ['working', 'cancelling'].includes(job.status), logTail: log.slice(-4000) });
  const update = (status, percent, stage, message, extra = {}) => {
    job = { ...job, ...extra, status, percent: Math.max(0, Math.min(100, Math.round(percent))), stage, message };
  };
  const capture = (chunk) => { log = `${log}${chunk}`.slice(-40000); };
  const assertActive = () => { if (cancelled) throw new Error('Installation cancelled.'); };
  const run = createProcessRunner({ isCancelled: () => cancelled, capture, setProcess: (child) => { activeProcess = child; } });

  async function perform(targetRoot) {
    const runtimeRoot = path.join(targetRoot, 'ollama-runtime');
    const modelsRoot = path.join(targetRoot, 'ollama-models');
    await mkdir(modelsRoot, { recursive: true });
    if (beforeInstall) await beforeInstall();
    if (await manager.endpointReady()) {
      update('working', 90, 'External Ollama verification', 'Checking the existing Ollama service for Qwen3 8B without changing its models…');
      const external = await manager.start();
      if (!external.modelInstalled) throw new Error('The existing Ollama service does not contain qwen3:8b. Install that model in Ollama yourself, or stop the external service before running isolated managed setup. Content Engine did not change or stop it.');
      if (onInstalled) await onInstalled({ targetRoot: null, model: OLLAMA_MODEL, external: true });
      update('ready', 100, 'Ready', 'The existing external Ollama service has Qwen3 8B and is ready. Its models and process were not changed.', { targetRoot: null, external: true, model: OLLAMA_MODEL, completedAt: new Date().toISOString(), receivedBytes: null });
      return;
    }
    let executable = await findExecutable(runtimeRoot);
    if (!executable) {
      const cacheRoot = process.env.CONTENT_ENGINE_INSTALLER_CACHE ? path.resolve(process.env.CONTENT_ENGINE_INSTALLER_CACHE) : path.join(targetRoot, 'install-cache');
      const archive = await downloadVerified(ARCHIVE, cacheRoot, {
        controller, assertActive,
        onProgress: ({ phase, received }) => update('working', 2 + received / ARCHIVE.bytes * 55, phase === 'verifying' || phase === 'verified' ? 'Checksum verification' : 'Ollama runtime', `${phase === 'verified' ? 'Verified' : phase === 'verifying' ? 'Verifying' : 'Downloading'} ${ARCHIVE.name} · ${(received / 1024 ** 3).toFixed(2)} GiB of ${(ARCHIVE.bytes / 1024 ** 3).toFixed(2)} GiB`, { receivedBytes: received, totalBytes: ARCHIVE.bytes }),
      });
      update('working', 60, 'Ollama runtime', 'Extracting the verified isolated Windows runtime…');
      const unpacked = path.join(targetRoot, '.ollama-installing');
      await rm(unpacked, { recursive: true, force: true });
      await mkdir(unpacked, { recursive: true });
      await run(python, ['-m', 'zipfile', '-e', archive, unpacked]);
      assertActive();
      const extractedExecutable = await findExecutable(unpacked);
      if (!extractedExecutable) throw new Error('The verified Ollama archive did not contain ollama.exe.');
      await rm(runtimeRoot, { recursive: true, force: true });
      await rename(unpacked, runtimeRoot);
      executable = await findExecutable(runtimeRoot);
    }
    update('working', 68, 'Local writing service', 'Starting the managed Ollama service…');
    await manager.initialize();
    const runtime = await manager.start();
    if (runtime.external) throw new Error('An external Ollama service is using port 11434. Stop it yourself before managed model setup, or save its existing local endpoint and model manually. Content Engine will not modify or stop it.');
    update('working', 72, 'Qwen3 8B writing model', 'Validating Qwen3 8B. Missing layers will download automatically; Ollama verifies every model layer…', { receivedBytes: null, totalBytes: null });
    await run(executable, ['pull', OLLAMA_MODEL], { cwd: path.dirname(executable), env: { OLLAMA_HOST: OLLAMA_ORIGIN, OLLAMA_MODELS: modelsRoot } });
    assertActive();
    if (!await pathExists(manifestPath(modelsRoot))) throw new Error('Ollama completed without creating the expected Qwen3 8B model manifest.');
    if (onInstalled) await onInstalled({ targetRoot, model: OLLAMA_MODEL });
    update('ready', 100, 'Ready', 'Ollama and Qwen3 8B are ready for local five-agent writing with no subscription or API charges.', {
      targetRoot, model: OLLAMA_MODEL, completedAt: new Date().toISOString(), receivedBytes: null,
    });
  }

  function start() {
    if (['working', 'cancelling'].includes(job.status)) return state();
    const targetRoot = path.resolve(process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT || path.join(dataRoot, 'local-services'));
    cancelled = false;
    controller = new AbortController();
    log = '';
    update('working', 1, 'Starting', 'Checking the managed Ollama runtime and verified download cache…', {
      targetRoot, startedAt: new Date().toISOString(), completedAt: null, error: null, receivedBytes: 0, totalBytes: ARCHIVE.bytes,
    });
    void perform(targetRoot).catch((error) => {
      if (cancelled || error.name === 'AbortError') update('cancelled', job.percent, 'Cancelled', 'Setup cancelled. Partial downloads are preserved for resuming.', { error: null });
      else update('error', job.percent, 'Installation failed', `${error.message}${log ? `\n${log.slice(-2500)}` : ''}`, { error: error.message });
    }).finally(() => { controller = null; activeProcess = null; });
    return state();
  }

  function cancel() {
    if (job.status !== 'working') return state();
    cancelled = true;
    update('cancelling', job.percent, 'Cancelling', 'Stopping the active download, extraction, or model pull…');
    controller?.abort();
    stopProcessTree(activeProcess);
    return state();
  }

  return { start, cancel, state };
}
