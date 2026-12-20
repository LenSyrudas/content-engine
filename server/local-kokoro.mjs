import { copyFile, cp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createLocalHttpServiceManager } from './local-http-service.mjs';
import { createProcessRunner, downloadVerified, pathExists, stopProcessTree } from './local-service-utils.mjs';

export const KOKORO_MODEL = 'kokoro-82m';
export const KOKORO_ENDPOINT = 'http://127.0.0.1:5050/v1';
export const KOKORO_ORIGIN = 'http://127.0.0.1:5050';
const GET_PIP = {
  // PyPA's bootstrap script is a documented "always latest" moving target - a hardcoded
  // byte/SHA-256 pin for it is guaranteed to eventually drift and break installation every
  // few months. Not pinned: presence of a readable downloaded file is the only meaningful
  // check possible for this convenience script (it is not a model or encrypted asset).
  name: 'get-pip.py', url: 'https://bootstrap.pypa.io/get-pip.py',
  bytes: null, sha256: null,
};
const DOWNLOADS = [
  {
    name: 'kokoro-v1.0.onnx',
    url: 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1/kokoro-v1.0.onnx',
    bytes: 325505369, sha256: 'beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a',
  },
  {
    name: 'voices-v1.0.bin',
    url: 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1/voices-v1.0.bin',
    bytes: 28214398, sha256: 'bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d',
  },
];
const TOTAL_BYTES = DOWNLOADS.reduce((sum, item) => sum + item.bytes, 0);

export function createLocalKokoroManager({ dataRoot, engineRoot }) {
  const manager = createLocalHttpServiceManager({
    name: 'Kokoro narration', endpoint: KOKORO_ORIGIN, healthPath: '/health', dataRoot, engineRoot, folder: 'kokoro',
    discover: async (root) => {
      const python = path.join(root, 'venv', 'Scripts', 'python.exe');
      const model = path.join(root, 'models', 'kokoro-v1.0.onnx');
      const voices = path.join(root, 'models', 'voices-v1.0.bin');
      const server = path.join(root, 'kokoro_server.py');
      if (!await pathExists(python) || !await pathExists(model) || !await pathExists(voices) || !await pathExists(server)) return null;
      return { python, model, voices, server };
    },
    launch: async (installation) => ({
      executable: installation.python,
      args: [installation.server, '--model', installation.model, '--voices', installation.voices, '--host', '127.0.0.1', '--port', '5050'],
      cwd: path.dirname(installation.server),
      env: { PYTHONUTF8: '1', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' },
    }),
    configure: () => {
      process.env.CONTENT_ENGINE_LOCAL_VOICE_BASE_URL = KOKORO_ORIGIN;
      process.env.CONTENT_ENGINE_LOCAL_VOICE_NAME = 'af_sarah';
    },
    readyTimeoutSeconds: 240,
  });
  const state = () => ({ ...manager.state(), model: KOKORO_MODEL, endpoint: KOKORO_ENDPOINT });
  return { ...manager, state };
}

export function createLocalKokoroInstaller({ dataRoot, engineRoot, python, manager, beforeInstall, onInstalled }) {
  let job = {
    status: 'idle', percent: 0, stage: 'Not installed',
    message: 'Install isolated Kokoro ONNX neural narration with 13 studio voice choices.',
    targetRoot: null, model: KOKORO_MODEL, receivedBytes: 0, totalBytes: TOTAL_BYTES, files: [],
  };
  let controller = null;
  let activeProcess = null;
  let cancelled = false;
  let log = '';

  const state = () => ({ ...job, active: ['working', 'cancelling'].includes(job.status), files: job.files.map((file) => ({ ...file })), logTail: log.slice(-4000) });
  const update = (status, percent, stage, message, extra = {}) => {
    job = { ...job, ...extra, status, percent: Math.max(0, Math.min(100, Math.round(percent))), stage, message };
  };
  const capture = (chunk) => { log = `${log}${chunk}`.slice(-40000); };
  const assertActive = () => { if (cancelled) throw new Error('Installation cancelled.'); };
  const run = createProcessRunner({ isCancelled: () => cancelled, capture, setProcess: (child) => { activeProcess = child; } });

  function fileProgress(name, extra) {
    return { files: [...job.files.filter((file) => file.name !== name), { name, ...extra }] };
  }

  async function verifySpeech() {
    const response = await fetch(`${KOKORO_ENDPOINT}/audio/speech`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer kokoro' },
      body: JSON.stringify({ model: KOKORO_MODEL, voice: 'marin', input: 'Content Engine local narration is ready.', response_format: 'wav' }),
      signal: AbortSignal.timeout(240000),
    });
    const audio = Buffer.from(await response.arrayBuffer());
    if (!response.ok || audio.length < 1000 || audio.subarray(0, 4).toString() !== 'RIFF' || audio.subarray(8, 12).toString() !== 'WAVE') {
      throw new Error(`Kokoro verification did not return a valid WAV recording (HTTP ${response.status}, ${audio.length} bytes): ${audio.subarray(0, 500).toString()}`);
    }
    return audio.length;
  }

  async function perform(targetRoot) {
    const root = path.join(targetRoot, 'kokoro');
    const environment = path.join(root, 'venv');
    const environmentPython = path.join(environment, 'Scripts', 'python.exe');
    const modelsRoot = path.join(root, 'models');
    const cacheRoot = process.env.CONTENT_ENGINE_INSTALLER_CACHE ? path.resolve(process.env.CONTENT_ENGINE_INSTALLER_CACHE) : path.join(targetRoot, 'install-cache');
    await mkdir(modelsRoot, { recursive: true });
    if (beforeInstall) await beforeInstall();
    let completed = 0;
    for (const item of DOWNLOADS) {
      const before = completed;
      const downloaded = await downloadVerified(item, cacheRoot, {
        controller, assertActive,
        onProgress: ({ phase, received }) => update('working', 2 + (before + received) / TOTAL_BYTES * 43, phase === 'verifying' || phase === 'verified' ? 'Checksum verification' : 'Kokoro voice models', `${phase === 'verified' ? 'Verified' : phase === 'verifying' ? 'Verifying' : 'Downloading'} ${item.name} · ${(received / 1024 ** 2).toFixed(0)} MiB of ${(item.bytes / 1024 ** 2).toFixed(0)} MiB`, {
          receivedBytes: before + received, totalBytes: TOTAL_BYTES,
          ...fileProgress(item.name, { status: phase, receivedBytes: received, totalBytes: item.bytes, sha256: phase === 'verified' ? item.sha256 : undefined }),
        }),
      });
      await copyFile(downloaded, path.join(modelsRoot, item.name));
      completed += item.bytes;
    }

    update('working', 48, 'Python environment', 'Preparing the isolated Kokoro Python environment…');
    if (!await pathExists(environmentPython)) {
      await cp(path.dirname(python), path.join(environment, 'Scripts'), { recursive: true });
      await writeFile(path.join(environment, 'Scripts', 'python312._pth'), 'python312.zip\n.\nLib\\site-packages\n\nimport site\n');
    }
    const pipBootstrap = await downloadVerified(GET_PIP, cacheRoot, { controller, assertActive });
    await run(environmentPython, [pipBootstrap, '--no-cache-dir']);
    const pipEnvironment = { PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_CACHE_DIR: path.join(cacheRoot, 'pip') };
    update('working', 58, 'Neural speech runtime', 'Installing pinned Kokoro ONNX and audio dependencies…');
    await run(environmentPython, ['-m', 'pip', 'install', '--index-url', 'https://pypi.org/simple', 'kokoro-onnx==0.6.1', 'soundfile==0.13.1'], { env: pipEnvironment });
    await run(environmentPython, ['-m', 'pip', 'check'], { env: pipEnvironment });
    await copyFile(path.join(engineRoot, 'content_engine', 'kokoro_server.py'), path.join(root, 'kokoro_server.py'));
    await writeFile(path.join(root, 'THIRD-PARTY-NOTICES.txt'), [
      'Kokoro ONNX runtime: https://github.com/thewh1teagle/kokoro-onnx (MIT).',
      'Kokoro-82M model and voices: https://huggingface.co/hexgrad/Kokoro-82M (Apache-2.0).',
      'Model license: https://huggingface.co/hexgrad/Kokoro-82M/raw/main/LICENSE',
      'Runtime license: https://raw.githubusercontent.com/thewh1teagle/kokoro-onnx/main/LICENSE',
      'Dependencies retain their own licenses in the isolated Python environment.',
      'Synthetic narration is disclosed in production metadata. No voice cloning or training is performed.',
      'Review model, voice, performer-consent, and output-use requirements before client delivery.',
      '',
    ].join('\n'));
    assertActive();

    update('working', 86, 'Speech verification', 'Starting Kokoro and synthesizing a real WAV verification clip…');
    await manager.initialize();
    const runtime = await manager.start();
    if (runtime.external) throw new Error('An external service is using Kokoro port 5050. Stop it yourself before managed setup, or configure it manually. Content Engine will not stop it.');
    const verificationBytes = await verifySpeech();
    if (onInstalled) await onInstalled({ targetRoot, model: KOKORO_MODEL, verificationBytes });
    update('ready', 100, 'Ready', `Kokoro neural narration is ready; a real ${verificationBytes.toLocaleString()}-byte WAV was synthesized successfully.`, {
      targetRoot, model: KOKORO_MODEL, verificationBytes, completedAt: new Date().toISOString(), receivedBytes: null,
    });
  }

  function start() {
    if (['working', 'cancelling'].includes(job.status)) return state();
    const targetRoot = path.resolve(process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT || path.join(dataRoot, 'local-services'));
    cancelled = false;
    controller = new AbortController();
    log = '';
    update('working', 1, 'Starting', 'Checking the Kokoro environment and verified model cache…', {
      targetRoot, startedAt: new Date().toISOString(), completedAt: null, error: null, receivedBytes: 0, totalBytes: TOTAL_BYTES, files: [],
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
    update('cancelling', job.percent, 'Cancelling', 'Stopping the active download, package installation, or verification…');
    controller?.abort();
    stopProcessTree(activeProcess);
    return state();
  }

  return { start, cancel, state };
}
