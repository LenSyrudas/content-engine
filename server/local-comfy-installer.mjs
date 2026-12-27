import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync } from 'node:fs';
import { copyFile, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

export const PINNED_COMFY_VERSION = '0.3.57';
const COMFY_VERSION = PINNED_COMFY_VERSION;

// Read the ComfyUI source version from comfyui_version.py (`__version__ = "..."`).
const COMFY_VERSION_PATTERN = /__version__\s*=\s*["']([^"']+)["']/;
export async function readComfyUiVersion(comfyRoot) {
  try {
    const text = await readFile(path.join(comfyRoot, 'comfyui_version.py'), 'utf8');
    return COMFY_VERSION_PATTERN.exec(text)?.[1] || null;
  } catch {
    return null;
  }
}
export function readComfyUiVersionSync(comfyRoot) {
  try {
    const text = readFileSync(path.join(comfyRoot, 'comfyui_version.py'), 'utf8');
    return COMFY_VERSION_PATTERN.exec(text)?.[1] || null;
  } catch {
    return null;
  }
}
const MODEL_NAME = 'DreamShaper8_LCM.safetensors';
const DOWNLOADS = {
  comfy: {
    name: 'comfyui-v0.3.57.zip',
    url: 'https://codeload.github.com/Comfy-Org/ComfyUI/zip/refs/tags/v0.3.57',
    sha256: 'CA3155F192E3089C3324D252359854B8FF2EB253EB25FBB62D2AD66D941BC4B9',
  },
  pip: {
    // PyPA's bootstrap script is a documented "always latest" moving target - a hardcoded
    // SHA-256 pin for it is guaranteed to eventually drift and break installation.
    // Not pinned: the file is accepted unverified, matching get-pip's own published guidance.
    name: 'get-pip.py',
    url: 'https://bootstrap.pypa.io/get-pip.py',
    sha256: null,
  },
  directml: {
    name: 'torch_directml-0.2.5.dev240914-cp312-cp312-win_amd64.whl',
    url: 'https://files.pythonhosted.org/packages/71/f2/eb7d3c601310c758f6aef891773e4a00f7388eeb613d536c0d2681fcb105/torch_directml-0.2.5.dev240914-cp312-cp312-win_amd64.whl',
    sha256: 'EA19D11E33E9450B290311C06F7EB10924DD25C555E504D367B7B437D3EB24D0',
  },
  model: {
    name: MODEL_NAME,
    url: 'https://huggingface.co/Lykon/dreamshaper-8-lcm/resolve/main/DreamShaper8_LCM.safetensors',
    sha256: 'A4F3E1526C5DC4FCBE342F5C410D83AE202C7A415FCEFCBB92E0F93FCD0A87C3',
  },
};

async function exists(target) {
  try { await stat(target); return true; } catch { return false; }
}

async function sha256(target) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(target)) hash.update(chunk);
  return hash.digest('hex').toUpperCase();
}

export function createLocalComfyInstaller({ dataRoot, python, beforeInstall, onInstalled }) {
  let job = { status: 'idle', percent: 0, stage: 'Not installed', message: 'Install the isolated DirectML runtime and image model.', targetRoot: null };
  let controller = null;
  let activeProcess = null;
  let cancelled = false;
  let log = '';

  function state() {
    return { ...job, active: ['working', 'cancelling'].includes(job.status), logTail: log.slice(-4000) };
  }

  function update(status, percent, stage, message, extra = {}) {
    job = { ...job, ...extra, status, percent: Math.max(0, Math.min(100, Math.round(percent))), stage, message };
  }

  function capture(chunk) {
    log = `${log}${chunk}`.slice(-30000);
  }

  async function run(command, args, options = {}) {
    if (cancelled) throw new Error('Installation cancelled.');
    await new Promise((resolve, reject) => {
      const child = spawn(command, args, { cwd: options.cwd, env: { ...process.env, PYTHONUTF8: '1', ...options.env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      activeProcess = child;
      child.stdout.on('data', capture);
      child.stderr.on('data', capture);
      child.on('error', reject);
      child.on('close', (code) => {
        activeProcess = null;
        if (cancelled) reject(new Error('Installation cancelled.'));
        else if (code !== 0) reject(new Error(`${path.basename(command)} exited with code ${code}.\n${log.slice(-5000)}`));
        else resolve();
      });
    });
  }

  async function download(item, cacheRoot, startPercent, span) {
    await mkdir(cacheRoot, { recursive: true });
    const target = path.join(cacheRoot, item.name);
    const pinned = typeof item.sha256 === 'string' && /^[A-F0-9]{64}$/i.test(item.sha256);
    if (await exists(target)) {
      if (!pinned || await sha256(target) === item.sha256) return target;
      await rm(target, { force: true });
    }
    const partial = `${target}.part`;
    await rm(partial, { force: true });
    const response = await fetch(item.url, { headers: { 'User-Agent': 'ContentEngine-LocalInstaller/1.0' }, signal: controller.signal });
    if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}): ${item.url}`);
    const total = Number(response.headers.get('content-length')) || 0;
    let received = 0;
    const source = Readable.fromWeb(response.body);
    source.on('data', (chunk) => {
      received += chunk.length;
      update('working', startPercent + (total ? received / total : 0) * span, job.stage, `Downloading ${item.name} · ${(received / 1024 ** 2).toFixed(0)} MB${total ? ` of ${(total / 1024 ** 2).toFixed(0)} MB` : ''}`, { receivedBytes: received, totalBytes: total || null });
    });
    await pipeline(source, createWriteStream(partial));
    if (pinned) {
      const actual = await sha256(partial);
      if (actual !== item.sha256) throw new Error(`Checksum mismatch for ${item.name}. Expected ${item.sha256}, received ${actual}.`);
    } else if (received <= 0) {
      throw new Error(`Download for ${item.name} produced no readable content.`);
    }
    await rename(partial, target);
    return target;
  }

  async function perform(targetRoot) {
    const cacheRoot = process.env.CONTENT_ENGINE_INSTALLER_CACHE ? path.resolve(process.env.CONTENT_ENGINE_INSTALLER_CACHE) : path.join(targetRoot, 'install-cache');
    const comfyRoot = path.join(targetRoot, 'ComfyUI-DirectML');
    const environment = path.join(targetRoot, 'comfyui-directml-venv');
    const environmentPython = path.join(environment, 'Scripts', 'python.exe');
    const checkpoint = path.join(targetRoot, 'ComfyUI', 'models', 'checkpoints', MODEL_NAME);
    await mkdir(targetRoot, { recursive: true });
    if (beforeInstall) await beforeInstall();

    // The DirectML compatibility patches and torch-directml 0.2.5 only support the pinned
    // ComfyUI release (newer upstream releases such as 0.48.2 removed the --directml backend
    // entirely). Preserve a manually upgraded ComfyUI and its venv as backups instead of deleting
    // them, then rebuild a clean pinned runtime beside them; shared models are left in place.
    const installedVersion = await readComfyUiVersion(comfyRoot);
    if (installedVersion && installedVersion !== COMFY_VERSION && await exists(path.join(comfyRoot, 'main.py'))) {
      const safeVersion = installedVersion.replace(/[^0-9A-Za-z._-]/g, '_');
      const suffix = `${safeVersion}-${Date.now()}`;
      const comfyBackup = `${comfyRoot}.backup-${suffix}`;
      const environmentBackup = `${environment}.backup-${suffix}`;
      update('working', 2, 'ComfyUI source', `Backing up ComfyUI ${installedVersion} and preparing the pinned ${COMFY_VERSION} runtime…`, { targetRoot });
      try {
        await rename(comfyRoot, comfyBackup);
        capture(`Moved non-pinned ComfyUI ${installedVersion} to ${comfyBackup} (kept as a backup, not deleted).`);
        if (await exists(environment)) {
          await rename(environment, environmentBackup);
          capture(`Moved its Python environment to ${environmentBackup} (kept as a backup, not deleted).`);
        }
      } catch (error) {
        throw new Error(`Could not move the non-pinned ComfyUI ${installedVersion} aside (close any ComfyUI process using it, then retry): ${error.message}`);
      }
    }

    if (await exists(environmentPython) && await exists(path.join(comfyRoot, 'main.py')) && await exists(checkpoint) && await sha256(checkpoint) === DOWNLOADS.model.sha256) {
      update('working', 96, 'GPU validation', 'The existing installation is complete; validating DirectML…');
      await run(environmentPython, ['-c', 'import comfy.options, torch, torch_directml; device=torch_directml.device(); result=(torch.tensor([1,2])+torch.tensor([3,4])).to(device).cpu().tolist(); assert result == [4,6]; print("DirectML validated", torch.__version__, device)'], { cwd: comfyRoot });
      if (onInstalled) await onInstalled({ checkpoint: MODEL_NAME, targetRoot });
      update('ready', 100, 'Ready', 'The existing DirectML runtime and verified image model are ready.', { targetRoot, checkpoint: MODEL_NAME, comfyVersion: COMFY_VERSION, completedAt: new Date().toISOString() });
      return;
    }

    update('working', 2, 'ComfyUI source', 'Preparing the pinned ComfyUI release…', { targetRoot });
    const comfyArchive = await download(DOWNLOADS.comfy, cacheRoot, 2, 4);
    if (!await exists(path.join(comfyRoot, 'main.py'))) {
      const unpacked = path.join(targetRoot, '.install-source');
      await rm(unpacked, { recursive: true, force: true });
      await mkdir(unpacked, { recursive: true });
      await run(python, ['-m', 'zipfile', '-e', comfyArchive, unpacked]);
      const entries = await readdir(unpacked, { withFileTypes: true });
      const sourceRoot = await exists(path.join(unpacked, 'main.py')) ? unpacked : entries.find((entry) => entry.isDirectory())?.name;
      const resolvedSource = sourceRoot && (sourceRoot === unpacked ? unpacked : path.join(unpacked, sourceRoot));
      if (!resolvedSource || !await exists(path.join(resolvedSource, 'main.py'))) throw new Error('The ComfyUI archive did not contain main.py.');
      await mkdir(comfyRoot, { recursive: true });
      await cp(resolvedSource, comfyRoot, { recursive: true });
      await rm(unpacked, { recursive: true, force: true });
    }

    update('working', 8, 'Python environment', 'Creating the isolated Python environment…');
    const pipBootstrap = await download(DOWNLOADS.pip, cacheRoot, 8, 2);
    if (!await exists(environmentPython)) {
      await cp(path.dirname(python), path.join(environment, 'Scripts'), { recursive: true });
      await writeFile(path.join(environment, 'Scripts', 'python312._pth'), 'python312.zip\n.\nLib\\site-packages\n..\\..\\ComfyUI-DirectML\n\nimport site\n');
    }
    await run(environmentPython, [pipBootstrap, '--no-cache-dir']);
    const pipCache = path.join(cacheRoot, 'pip');
    const pipEnvironment = { PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_CACHE_DIR: pipCache };

    update('working', 12, 'PyTorch CPU compatibility layer', 'Installing the PyTorch version required by DirectML…');
    await run(environmentPython, ['-m', 'pip', 'install', '--index-url', 'https://download.pytorch.org/whl/cpu', 'torch==2.4.1', 'torchvision==0.19.1', 'torchaudio==2.4.1'], { env: pipEnvironment });

    update('working', 34, 'DirectML runtime', 'Installing and verifying the DirectML wheel…');
    const wheel = await download(DOWNLOADS.directml, cacheRoot, 34, 5);
    await run(environmentPython, ['-m', 'pip', 'install', '--index-url', 'https://pypi.org/simple', wheel], { env: pipEnvironment });

    update('working', 42, 'ComfyUI dependencies', 'Installing compatible ComfyUI dependencies…');
    const constraints = path.join(targetRoot, 'directml-constraints.txt');
    await writeFile(constraints, 'torch==2.4.1\ntorchvision==0.19.1\ntorchaudio==2.4.1\nnumpy==1.26.4\ntransformers==4.46.3\n');
    await run(environmentPython, ['-m', 'pip', 'install', '--index-url', 'https://pypi.org/simple', '-r', path.join(comfyRoot, 'requirements.txt'), '-c', constraints], { env: pipEnvironment });
    await run(environmentPython, ['-m', 'pip', 'check'], { env: pipEnvironment });

    update('working', 62, 'Image model', 'Preparing the verified DreamShaper 8 LCM checkpoint…');
    if (!await exists(checkpoint) || await sha256(checkpoint) !== DOWNLOADS.model.sha256) {
      const model = await download(DOWNLOADS.model, cacheRoot, 62, 31);
      await mkdir(path.dirname(checkpoint), { recursive: true });
      await copyFile(model, checkpoint);
      if (await sha256(checkpoint) !== DOWNLOADS.model.sha256) throw new Error('The installed checkpoint failed checksum verification.');
    }

    update('working', 96, 'GPU validation', 'Testing DirectML tensor execution…');
    await run(environmentPython, ['-c', 'import comfy.options, torch, torch_directml; device=torch_directml.device(); result=(torch.tensor([1,2])+torch.tensor([3,4])).to(device).cpu().tolist(); assert result == [4,6]; print("DirectML validated", torch.__version__, device)'], { cwd: comfyRoot });
    if (onInstalled) await onInstalled({ checkpoint: MODEL_NAME, targetRoot });
    update('ready', 100, 'Ready', 'DirectML, ComfyUI, and the verified image model are installed.', {
      targetRoot, checkpoint: MODEL_NAME, comfyVersion: COMFY_VERSION, completedAt: new Date().toISOString(), receivedBytes: null, totalBytes: null,
    });
  }

  function start() {
    if (['working', 'cancelling'].includes(job.status)) return state();
    const targetRoot = path.resolve(process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT || path.join(dataRoot, 'local-services'));
    cancelled = false;
    controller = new AbortController();
    log = '';
    update('working', 0, 'Starting', 'Preparing the local DirectML installation…', { targetRoot, startedAt: new Date().toISOString(), completedAt: null, error: null });
    void perform(targetRoot).catch((error) => {
      if (cancelled) update('cancelled', job.percent, 'Cancelled', 'Installation cancelled. Existing CPU and external services were not changed.', { error: null });
      else update('error', job.percent, 'Installation failed', error.message, { error: error.message });
    }).finally(() => {
      controller = null;
      activeProcess = null;
    });
    return state();
  }

  function cancel() {
    if (!['working'].includes(job.status)) return state();
    cancelled = true;
    update('cancelling', job.percent, 'Cancelling', 'Stopping the installer and its active download or process…');
    controller?.abort();
    if (activeProcess && activeProcess.exitCode === null) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(activeProcess.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else activeProcess.kill('SIGTERM');
    }
    return state();
  }

  return { start, cancel, state };
}
