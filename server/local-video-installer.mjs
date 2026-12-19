import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { copyFile, cp, mkdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const TEXT_ENCODER = {
  name: 't5xxl_fp16.safetensors',
  folder: 'text_encoders',
  bytes: 9787841024,
  sha256: '6E480B09FAE049A72D2A8C5FBCCB8D3E92FEBEB233BBE9DFE7256958A9167635',
  url: 'https://huggingface.co/Comfy-Org/Mochi-Preview/resolve/main/split_files/text_encoders/t5xxl_fp16.safetensors',
};
// Entries with a published SHA-256 are verified by hash and size. LTX-2.5 has no published
// hashes, so those downloads (sha256: null) fall back to exact-size verification and are
// labeled 'size-only' in installer state and logs instead of silently claiming checksum proof.
export function verificationMode(item) {
  return item.sha256 ? 'sha256' : 'size-only';
}
export const LTX_MODELS = {
  ltx2b: {
    label: 'LTX Video 2B 0.9.5', checkpoint: 'ltx-video-2b-v0.9.5.safetensors',
    workflow: 'ltx-video-api.json', license: 'ltx-video-2b-v0.9.5.license.txt',
    downloads: [{
      name: 'ltx-video-2b-v0.9.5.safetensors', folder: 'checkpoints', bytes: 6340729500,
      sha256: '720D15C9F19F7D0F6B2A92BBBC34410E2CFB2F6856A100B38F734FBF973D4ADF',
      url: 'https://huggingface.co/Lightricks/LTX-Video/resolve/main/ltx-video-2b-v0.9.5.safetensors',
    }, TEXT_ENCODER],
  },
  ltx13b: {
    label: 'LTX Video 13B 0.9.8 distilled', checkpoint: 'ltxv-13b-0.9.8-distilled-fp8.safetensors',
    workflow: 'ltx-video-13b-api.json', license: 'ltx-video-13b-0.9.8.license.txt',
    downloads: [{
      name: 'ltxv-13b-0.9.8-distilled-fp8.safetensors', folder: 'checkpoints', bytes: 15694280140,
      sha256: '111A3D07BAA17F520E98B571E7916139AE0865C9A24B7534529D6B9E74264DB3',
      url: 'https://huggingface.co/Lightricks/LTX-Video/resolve/main/ltxv-13b-0.9.8-distilled-fp8.safetensors',
    }, TEXT_ENCODER],
  },
  // LTX-2.5 is a 22B joint audio-video DiT with a Gemma-4 12B text encoder — far larger than
  // LTX 2B/13B. Lightricks documents a 32 GB VRAM minimum; these "ConvRot INT8 / conv VAE"
  // lower-VRAM files are the vendor's own reduced-footprint set, still experimental on the
  // 16 GB cards this app targets. Byte sizes are the exact values from the Lightricks/LTX-2.5
  // HuggingFace tree; the vendor publishes no SHA-256 hashes and the repo is gated behind a
  // HuggingFace "Agree and Access" click-through, so the managed downloader may need a manual
  // browser/huggingface-cli download into CONTENT_ENGINE_INSTALLER_CACHE first. No bundled
  // workflow ships (node class names are unverifiable without the ComfyUI-LTXVideo pack):
  // load the official video_ltx2_5_i2v ComfyUI template and save its Export (API) output as
  // the video workflow. Requires the ComfyUI-LTXVideo custom node pack.
  ltx25: {
    label: 'LTX-2.5 22B distilled (low-VRAM)', checkpoint: null,
    workflow: null, license: null,
    downloads: [{
      name: 'ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors', folder: 'diffusion_models', bytes: 21504034224,
      sha256: null,
      url: 'https://huggingface.co/Lightricks/LTX-2.5/resolve/main/diffusion_models/ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors',
    }, {
      name: 'gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors', folder: 'text_encoders', bytes: 15372969374,
      sha256: null,
      url: 'https://huggingface.co/Lightricks/LTX-2.5/resolve/main/text_encoders/gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors',
    }, {
      name: 'ltx-2.5-video-vae-conv-bf16.safetensors', folder: 'vae', bytes: 1452269922,
      sha256: null,
      url: 'https://huggingface.co/Lightricks/LTX-2.5/resolve/main/vae/ltx-2.5-video-vae-conv-bf16.safetensors',
    }, {
      name: 'ltx-2.5-audio-vae-bf16.safetensors', folder: 'vae', bytes: 364866540,
      sha256: null,
      url: 'https://huggingface.co/Lightricks/LTX-2.5/resolve/main/vae/ltx-2.5-audio-vae-bf16.safetensors',
    }],
  },
};
export const LTX_MODEL_LABEL = LTX_MODELS.ltx2b.label;
export const VIDEO_MODELS = {
  ...LTX_MODELS,
  wan22: {
    label: 'Wan 2.2 TI2V-5B', checkpoint: 'wan2.2_ti2v_5B_fp16.safetensors',
    workflow: 'wan22-ti2v-5b-api.json', license: 'wan2.2.license.txt',
    downloads: [
      ['diffusion_models', 'wan2.2_ti2v_5B_fp16.safetensors', 9999658848, '456f901338bd9eadbded3828b819109a9b68e8a525ca5cf8d0049a69fcfeca1e'],
      ['text_encoders', 'umt5_xxl_fp16.safetensors', 11366399385, '7b8850f1961e1cf8a77cca4c964a358d303f490833c6c087d0cff4b2f99db2af'],
      ['vae', 'wan2.2_vae.safetensors', 1409400960, 'e40321bd36b9709991dae2530eb4ac303dd168276980d3e9bc4b6e2b75fed156'],
    ].map(([folder, name, bytes, hash]) => ({
      folder, name, bytes, sha256: hash.toUpperCase(),
      url: `https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/split_files/${folder}/${name}?download=true`,
    })),
  },
};

const COORDINATE_ORIGINAL = `        latent_sample_coords = torch.meshgrid(
            torch.arange(0, latent_num_frames, self._patch_size[0], device=device),
            torch.arange(0, latent_height, self._patch_size[1], device=device),
            torch.arange(0, latent_width, self._patch_size[2], device=device),
            indexing="ij",
        )`;
const COORDINATE_PATCHED = `        coord_device = torch.device("cpu") if device.type == "privateuseone" else device
        latent_sample_coords = torch.meshgrid(
            torch.arange(0, latent_num_frames, self._patch_size[0], device=coord_device),
            torch.arange(0, latent_height, self._patch_size[1], device=coord_device),
            torch.arange(0, latent_width, self._patch_size[2], device=coord_device),
            indexing="ij",
        )`;

async function exists(target) {
  try { await stat(target); return true; } catch { return false; }
}

export function createLocalVideoInstaller({ dataRoot, engineRoot, beforeInstall, onInstalled, getRuntimeRoot }) {
  let job = {
    status: 'idle', percent: 0, stage: 'Not installed',
    message: 'Select a local video model to install or verify.',
    targetRoot: null, videoModel: 'ltx2b', model: LTX_MODEL_LABEL, receivedBytes: 0,
    totalBytes: LTX_MODELS.ltx2b.downloads.reduce((sum, item) => sum + item.bytes, 0), files: [],
  };
  let controller = null;
  let cancelled = false;
  let log = '';

  function installationRoot() {
    const installation = getRuntimeRoot?.();
    return path.resolve(process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT || installation?.root || path.join(dataRoot, 'local-services'));
  }

  function state() {
    const targetRoot = job.targetRoot || installationRoot();
    const models = Object.fromEntries(Object.entries(VIDEO_MODELS).map(([id, profile]) => {
      const totalBytes = profile.downloads.reduce((sum, item) => sum + item.bytes, 0);
      return [id, {
        label: profile.label, checkpoint: profile.checkpoint,
        installed: (id !== 'wan22' || existsSync(path.join(targetRoot, 'wan-cuda', 'torch', 'lib', 'torch_cuda.dll'))) &&
          profile.downloads.every((item) => existsSync(path.join(targetRoot, 'ComfyUI', 'models', item.folder, item.name))),
        downloadBytes: totalBytes, recommendedFreeBytes: totalBytes * 2,
      }];
    }));
    return { ...job, models, files: job.files.map((file) => ({ ...file })), active: ['working', 'cancelling'].includes(job.status), logTail: log.slice(-4000) };
  }

  function update(status, percent, stage, message, extra = {}) {
    job = { ...job, ...extra, status, percent: Math.max(0, Math.min(100, Math.round(percent))), stage, message };
  }

  function capture(message) {
    log = `${log}${message}\n`.slice(-30000);
  }

  function assertActive() {
    if (cancelled) throw new Error('Installation cancelled.');
  }

  async function sha256(target) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(target)) {
      assertActive();
      hash.update(chunk);
    }
    return hash.digest('hex').toUpperCase();
  }

  async function verified(target, item) {
    try {
      const info = await stat(target);
      if (info.size !== item.bytes) return false;
      return verificationMode(item) === 'size-only' || await sha256(target) === item.sha256;
    } catch (error) {
      if (cancelled) throw error;
      return false;
    }
  }

  async function assertNvidiaCudaHost() {
    // CUDA PyTorch cannot run on AMD or Intel GPUs: fail fast with guidance instead of
    // starting a multi-GB download that can only end in a confusing device error.
    const detected = await new Promise((resolve) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "@(Get-CimInstance Win32_VideoController | Where-Object { $_.Name -match 'NVIDIA' }).Count -gt 0"],
        { windowsHide: true, signal: controller.signal });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.on('error', () => resolve(false));
      child.on('close', () => resolve(out.trim().toLowerCase().endsWith('true')));
    });
    if (!detected) {
      throw new Error('Wan 2.2 TI2V-5B needs an NVIDIA GPU with CUDA, and this PC reports no NVIDIA adapter. ' +
        'On AMD Radeon hardware use LTX AI video instead, or connect an external ComfyUI endpoint built for your GPU (ROCm or Vulkan) in AI provider setup.');
    }
  }

  function fileStatus(name, extra = {}) {
    const files = job.files.filter((file) => file.name !== name);
    files.push({ name, ...extra });
    return { files };
  }

  async function download(item, cacheRoot, completedBytes) {
    await mkdir(cacheRoot, { recursive: true });
    const target = path.join(cacheRoot, item.name);
    if (await verified(target, item)) {
      update('working', 8 + (completedBytes + item.bytes) / job.totalBytes * 76, 'Model verification', `${item.name} is already downloaded and verified.`, fileStatus(item.name, { status: 'verified', receivedBytes: item.bytes, totalBytes: item.bytes, sha256: item.sha256, verification: verificationMode(item) }));
      return target;
    }

    const partial = `${target}.part`;
    let received = 0;
    try { received = (await stat(partial)).size; } catch { /* A new download starts at zero. */ }
    if (received === item.bytes && await verified(partial, item)) {
      await rename(partial, target);
      return target;
    }
    if (received >= item.bytes) {
      await rm(partial, { force: true });
      received = 0;
    }
    const headers = { 'User-Agent': 'ContentEngine-LTXInstaller/1.0' };
    if (received) headers.Range = `bytes=${received}-`;
    update('working', 8 + (completedBytes + received) / job.totalBytes * 76, 'AI video models', `${received ? 'Resuming' : 'Downloading'} ${item.name}…`, {
      receivedBytes: completedBytes + received,
      ...fileStatus(item.name, { status: received ? 'resuming' : 'downloading', receivedBytes: received, totalBytes: item.bytes }),
    });
    let response = await fetch(item.url, { headers, signal: controller.signal, redirect: 'follow' });
    if (received && response.status === 200) {
      response.body?.cancel();
      received = 0;
      response = await fetch(item.url, { headers: { 'User-Agent': headers['User-Agent'] }, signal: controller.signal, redirect: 'follow' });
    }
    if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}): ${item.url}`);
    if (received) {
      if (response.status !== 206) throw new Error(`The model host did not honor the resume request for ${item.name}.`);
      const range = response.headers.get('content-range');
      const match = range?.match(/^bytes (\d+)-(\d+)\/(\d+)$/i);
      if (!match || Number(match[1]) !== received || Number(match[3]) !== item.bytes) throw new Error(`The model host returned an invalid resume range for ${item.name}.`);
    } else {
      const length = Number(response.headers.get('content-length'));
      if (length && length !== item.bytes) throw new Error(`The model host returned an unexpected size for ${item.name}.`);
    }
    const source = Readable.fromWeb(response.body);
    source.on('data', (chunk) => {
      received += chunk.length;
      if (received > item.bytes) {
        source.destroy(new Error(`The download exceeded the expected size for ${item.name}.`));
        return;
      }
      update('working', 8 + (completedBytes + received) / job.totalBytes * 76, 'AI video models', `Downloading ${item.name} · ${(received / 1024 ** 3).toFixed(2)} GB of ${(item.bytes / 1024 ** 3).toFixed(2)} GB`, {
        receivedBytes: completedBytes + received,
        ...fileStatus(item.name, { status: 'downloading', receivedBytes: received, totalBytes: item.bytes }),
      });
    });
    await pipeline(source, createWriteStream(partial, { flags: received ? 'a' : 'w' }));
    assertActive();
    if (received !== item.bytes) throw new Error(`Incomplete download for ${item.name}: ${received} of ${item.bytes} bytes. Run installation again to resume.`);
    const mode = verificationMode(item);
    update('working', 8 + (completedBytes + item.bytes) / job.totalBytes * 76, mode === 'sha256' ? 'Checksum verification' : 'Size verification',
      mode === 'sha256' ? `Verifying the complete SHA-256 checksum for ${item.name}…` : `Verifying the exact byte size of ${item.name}… (size-only verification: no published SHA-256 for this file)`, { receivedBytes: completedBytes + item.bytes });
    const actual = mode === 'sha256' ? await sha256(partial) : null;
    if (mode === 'sha256' && actual !== item.sha256) throw new Error(`Checksum mismatch for ${item.name}. Expected ${item.sha256}, received ${actual}. The unverified file was not installed.`);
    await rename(partial, target);
    update('working', 8 + (completedBytes + item.bytes) / job.totalBytes * 76, 'Model verification', mode === 'sha256' ? `${item.name} passed checksum verification.` : `${item.name} passed size-only verification (no published SHA-256).`, fileStatus(item.name, { status: 'verified', receivedBytes: item.bytes, totalBytes: item.bytes, sha256: actual, verification: mode }));
    return target;
  }

  async function installModel(source, target, item) {
    if (await verified(target, item)) return;
    await mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.installing`;
    await rm(temporary, { force: true });
    await copyFile(source, temporary);
    if (!await verified(temporary, item)) {
      await rm(temporary, { force: true });
      throw new Error(`The installed copy of ${item.name} failed ${verificationMode(item) === 'sha256' ? 'checksum' : 'size-only'} verification.`);
    }
    await rename(temporary, target);
  }

  async function patchCoordinates(comfyRoot) {
    const target = path.join(comfyRoot, 'comfy', 'ldm', 'lightricks', 'symmetric_patchifier.py');
    const source = await readFile(target, 'utf8');
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    const normalized = source.replace(/\r\n/g, '\n');
    if (normalized.includes(COORDINATE_PATCHED)) return;
    if (!normalized.includes(COORDINATE_ORIGINAL)) throw new Error('The pinned ComfyUI LTX coordinate source does not match the supported release. The DirectML compatibility patch was not applied.');
    const patched = normalized.replace(COORDINATE_ORIGINAL, COORDINATE_PATCHED);
    if (!patched.includes('return latent_coords.to(device)')) throw new Error('The LTX coordinate patch requires the pinned return statement.');
    await writeFile(target, patched.replace(/\n/g, newline), 'utf8');
    capture('Applied the DirectML 5D-coordinate compatibility patch.');
  }

  async function patchDirectml13b(comfyRoot) {
    const target = path.join(comfyRoot, 'comfy', 'model_management.py');
    const source = await readFile(target, 'utf8');
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    const normalized = source.replace(/\r\n/g, '\n');
    const castAnchor = 'def cast_to(weight, dtype=None, device=None, non_blocking=False, copy=False, stream=None):\n';
    const castPatch = '    if directml_enabled and weight.dtype in FLOAT8_TYPES and dtype is not None and weight.dtype != dtype and device is not None and weight.device != device:\n        weight = weight.to(dtype=dtype)\n';
    const loadAnchor = '        self.model_use_more_vram(use_more_vram, force_patch_weights=force_patch_weights)\n        real_model = self.model.model';
    const loadPatch = '        if directml_enabled and lowvram_model_memory > 0:\n            self.model.patch_model(self.device, lowvram_model_memory=lowvram_model_memory)\n        else:\n            self.model_use_more_vram(use_more_vram, force_patch_weights=force_patch_weights)\n        real_model = self.model.model';
    let patched = normalized;
    if (!patched.includes(castPatch)) {
      if (patched.split(castAnchor).length !== 2) throw new Error('The pinned DirectML cast function did not match; no 13B compatibility patch was applied.');
      patched = patched.replace(castAnchor, castAnchor + castPatch);
    }
    if (!patched.includes(loadPatch)) {
      if (patched.split(loadAnchor).length !== 2) throw new Error('The pinned low-memory loader did not match; no 13B compatibility patch was applied.');
      patched = patched.replace(loadAnchor, loadPatch);
    }
    await writeFile(target, patched.replace(/\n/g, newline), 'utf8');
    capture('Applied the verified DirectML FP8-storage and low-memory compatibility patches.');
  }

  async function prepareWan(targetRoot) {
    const python = path.join(targetRoot, 'comfyui-directml-venv', 'Scripts', 'python.exe');
    const cuda = path.join(targetRoot, 'wan-cuda');
    await assertNvidiaCudaHost();
    function run(args) {
      return new Promise((resolve, reject) => {
        const child = spawn(python, args, { windowsHide: true, signal: controller.signal });
        child.stdout.on('data', capture);
        child.stderr.on('data', capture);
        child.on('error', reject);
        child.on('close', code => code === 0 ? resolve() : reject(new Error(`Wan CUDA setup failed. ${log.slice(-900)}`)));
      });
    }
    update('working', 3, 'Wan CUDA', 'Preparing isolated CUDA 12.4 PyTorch for Wan on NVIDIA…');
    if (!existsSync(path.join(cuda, 'torch', 'lib', 'torch_cuda.dll'))) {
      await run(['-m', 'pip', 'install', '--disable-pip-version-check', '--no-deps', '--target', cuda,
        '--index-url', 'https://download.pytorch.org/whl/cu124', 'torch==2.5.1', 'torchvision==0.20.1', 'torchaudio==2.5.1', '--timeout', '90']);
    }
    await run(['-c', 'import sys; sys.path.insert(0,sys.argv[1]); import torch,torchvision,torchaudio; print(torch.cuda.get_device_name(0))', cuda]);
  }

  async function perform(targetRoot, cacheRoot, videoModel) {
    const profile = VIDEO_MODELS[videoModel];
    const comfyRoot = path.join(targetRoot, 'ComfyUI-DirectML');
    const sharedModels = path.join(targetRoot, 'ComfyUI', 'models');
    if (videoModel === 'wan22') {
      // Wan 2.2 pulls a multi-GB model set plus an isolated CUDA runtime: honor the
      // recommended free space before stopping anything instead of downloading into a wall.
      const filesystem = await statfs(targetRoot);
      const free = filesystem.bavail * filesystem.bsize;
      const required = state().models.wan22.recommendedFreeBytes;
      if (free < required) {
        throw new Error(`Wan 2.2 needs an estimated ${Math.ceil(required / 1024 ** 3)} GB of free workspace for its model files, install cache, and CUDA runtime; ${Math.floor(free / 1024 ** 3)} GB is available. Free space on this drive, or set CONTENT_ENGINE_LOCAL_SERVICES_ROOT to a larger drive, and run installation again.`);
      }
    }
    if (beforeInstall) await beforeInstall();
    if (videoModel === 'wan22') await prepareWan(targetRoot);
    let completedBytes = 0;
    const cached = [];
    for (const item of profile.downloads) {
      assertActive();
      const installed = path.join(sharedModels, item.folder, item.name);
      const downloaded = await verified(installed, item) ? installed : await download(item, cacheRoot, completedBytes);
      cached.push({ item, downloaded });
      completedBytes += item.bytes;
    }
    update('working', 86, 'Model installation', `Installing verified ${profile.label} files…`, { receivedBytes: completedBytes });
    for (const { item, downloaded } of cached) {
      const target = path.join(sharedModels, item.folder, item.name);
      if (target !== downloaded) await installModel(downloaded, target, item);
      // installModel only returns once the target exists and passed SHA-256 verification,
      // so the in-target cache copy of this multi-GB artifact is now redundant. Only the
      // fully verified download is removed — never a .part or checksum-failed file, and
      // never a shared CONTENT_ENGINE_INSTALLER_CACHE kept for offline re-installs.
      if (target !== downloaded && !process.env.CONTENT_ENGINE_INSTALLER_CACHE && existsSync(target)) {
        await rm(downloaded, { force: true });
        capture(`Removed the verified install cache copy ${downloaded} (${(item.bytes / 1024 ** 3).toFixed(2)} GB); the verified model is installed in ${target}.`);
      }
      update('working', 90, 'Model installation', `${item.name} verified.`, fileStatus(item.name, { status: 'verified', receivedBytes: item.bytes, totalBytes: item.bytes, sha256: item.sha256, verification: verificationMode(item) }));
      update('working', 86 + completedBytes / job.totalBytes * 5, 'Model installation', `${item.name} is installed and verified.`);
    }
    let workflowPath = profile.workflow ? path.join(engineRoot, 'workflows', profile.workflow) : null;
    if (videoModel !== 'wan22') {
      update('working', 92, 'DirectML compatibility', 'Installing the native LTX decoder and verified compatibility patches…');
      await patchCoordinates(comfyRoot);
      if (videoModel === 'ltx13b') await patchDirectml13b(comfyRoot);
      await cp(path.join(engineRoot, 'comfy_extensions', 'content_engine_ltx'), path.join(comfyRoot, 'custom_nodes', 'content_engine_ltx'), { recursive: true, force: true });
      if (workflowPath) {
        const saved = path.join(dataRoot, 'comfy-video-workflow.json');
        await copyFile(workflowPath, saved);
        workflowPath = saved;
      } else {
        capture(`${profile.label} ships no bundled workflow: load the video_ltx2_5_i2v ComfyUI template (ComfyUI-LTXVideo node pack), export it in API format, and save it as the video workflow before rendering.`);
      }
    }
    if (profile.license) {
      const licenseRoot = path.join(sharedModels, 'licenses');
      await mkdir(licenseRoot, { recursive: true });
      await copyFile(path.join(engineRoot, 'licenses', profile.license), path.join(licenseRoot, profile.license));
    } else {
      capture(`${profile.label} ships no local license text; it is distributed under the LTX-2.x community license on its HuggingFace page (see README licensing notes).`);
    }
    assertActive();
    if (onInstalled) await onInstalled({ workflowPath, videoModel, model: profile.label, checkpoint: profile.checkpoint, targetRoot });
    update('ready', 100, 'Ready', `${profile.label} is verified and ready for text-to-video and reference-guided moving shots.${workflowPath ? '' : ' It renders with a ComfyUI workflow of your own: export the video_ltx2_5_i2v template in API format and save it as the video workflow.'}`, {
      targetRoot, workflowPath, videoModel, model: profile.label, checkpoint: profile.checkpoint,
      completedAt: new Date().toISOString(), receivedBytes: null, totalBytes: job.totalBytes,
    });
  }

  function start(videoModel = 'ltx2b') {
    if (['working', 'cancelling'].includes(job.status)) return state();
    if (!Object.hasOwn(VIDEO_MODELS, videoModel)) {
      update('error', 0, 'Unknown model', 'Choose LTX Video 2B, LTX Video 13B, Wan 2.2 or LTX-2.5.', { error: 'Unknown local video model.' });
      return state();
    }
    const profile = VIDEO_MODELS[videoModel];
    const installation = getRuntimeRoot?.();
    const targetRoot = installationRoot();
    if (!installation?.available && !process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT) {
      update('error', 0, 'DirectML required', 'Install the DirectML image runtime first, then install LTX AI video.', { error: 'DirectML runtime is required.', targetRoot });
      return state();
    }
    if (!existsSync(path.join(targetRoot, 'ComfyUI-DirectML', 'main.py')) || !existsSync(path.join(targetRoot, 'comfyui-directml-venv', 'Scripts', 'python.exe'))) {
      update('error', 0, 'DirectML required', 'The selected folder does not contain a complete DirectML runtime. Install or repair that runtime first.', { error: 'DirectML runtime is incomplete.', targetRoot });
      return state();
    }
    cancelled = false;
    controller = new AbortController();
    log = '';
    update('working', 1, 'Starting', `Checking the DirectML runtime and verified ${profile.label} cache…`, {
      targetRoot, videoModel, model: profile.label, startedAt: new Date().toISOString(), completedAt: null, error: null,
      receivedBytes: 0, totalBytes: profile.downloads.reduce((sum, item) => sum + item.bytes, 0), files: [],
    });
    void (async () => {
      let cacheRoot = process.env.CONTENT_ENGINE_INSTALLER_CACHE ? path.resolve(process.env.CONTENT_ENGINE_INSTALLER_CACHE) : path.join(targetRoot, 'install-cache');
      if (!process.env.CONTENT_ENGINE_INSTALLER_CACHE) {
        const downloadCache = path.join(targetRoot, 'downloads');
        let reusable = true;
        for (const item of profile.downloads) reusable = reusable && await verified(path.join(downloadCache, item.name), item);
        if (reusable) cacheRoot = downloadCache;
      }
      await perform(targetRoot, cacheRoot, videoModel);
    })().catch((error) => {
      if (cancelled || error.name === 'AbortError') update('cancelled', job.percent, 'Cancelled', 'Installation cancelled. Partial downloads are preserved for resuming; existing image generation was not changed.', { error: null });
      else update('error', job.percent, 'Installation failed', error.message, { error: error.message });
    }).finally(() => { controller = null; });
    return state();
  }

  function cancel() {
    if (job.status !== 'working') return state();
    cancelled = true;
    update('cancelling', job.percent, 'Cancelling', 'Stopping the active model download or verification…');
    controller?.abort();
    return state();
  }

  return { start, cancel, state };
}
