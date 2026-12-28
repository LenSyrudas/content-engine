import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { copyFile, cp, mkdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PINNED_COMFY_VERSION, readComfyUiVersionSync } from './local-comfy-installer.mjs';

const TEXT_ENCODER = {
  name: 't5xxl_fp16.safetensors',
  folder: 'text_encoders',
  bytes: 9787841024,
  sha256: '6E480B09FAE049A72D2A8C5FBCCB8D3E92FEBEB233BBE9DFE7256958A9167635',
  url: 'https://huggingface.co/Comfy-Org/Mochi-Preview/resolve/main/split_files/text_encoders/t5xxl_fp16.safetensors',
};
// Entries with a published SHA-256 are verified by hash and size. LTX-2.3 and LTX-2.5 have no
// published checksum manifest, so those downloads (sha256: null) fall back to exact-size
// verification and are labeled 'size-only' in installer state and logs instead of silently
// claiming checksum proof. A hypothetical entry with neither bytes nor sha256 is labeled
// 'unverified' and skips both checks — that degrade path exists for honesty and no pinned
// registry entry uses it today (every file below has an exact byte size from the HuggingFace
// tree APIs).
export function verificationMode(item) {
  return item.sha256 ? 'sha256' : item.bytes == null ? 'unverified' : 'size-only';
}

// HuggingFace repositories proven to reject anonymous downloads (live probes returned
// HTTP 401 with X-Error-Code: GatedRepo). Files from these repositories need an access token
// from a HuggingFace account that clicked "Agree and Access" on the repository page once.
// The token is read from HF_TOKEN first, then HUGGING_FACE_HUB_TOKEN, and is only ever
// attached to requests for huggingface.co itself — never other hosts, never installer state,
// never the operation log. server/operations.mjs additionally strips token-named keys and
// Bearer/token=value strings from everything it logs (verified by tests/ltx23_registry.test.mjs).
const GATED_HF_REPOSITORIES = new Set([
  'Lightricks/LTX-2.5',
  'google/gemma-3-12b-it-qat-q4_0-unquantized',
]);
const HF_HOST = 'huggingface.co';

export function huggingFaceToken() {
  return process.env.HF_TOKEN || process.env.HUGGING_FACE_HUB_TOKEN || '';
}

export function huggingFaceRepository(url) {
  const match = String(url).match(/^https:\/\/huggingface\.co\/([^/]+\/[^/]+)\//i);
  return match ? match[1] : null;
}

export function gatedRepositoryFor(url) {
  const repository = huggingFaceRepository(url);
  return repository && GATED_HF_REPOSITORIES.has(repository) ? repository : null;
}

export function gatedModelError(name, repository) {
  return `${name} lives in the gated HuggingFace repository ${repository}, which cannot be downloaded anonymously. ` +
    `Open https://huggingface.co/${repository} while logged in and click "Agree and Access" (one-time license acceptance), ` +
    `then create an access token at https://huggingface.co/settings/tokens (read access is enough), ` +
    `set HF_TOKEN=hf_… in the environment (HUGGING_FACE_HUB_TOKEN also works), and run installation again. ` +
    `Manual fallback: download ${name} yourself and place it in the folder named by CONTENT_ENGINE_INSTALLER_CACHE; ` +
    `verified and partially downloaded files are kept and resume once access is granted.`;
}

// Shared bring-your-own-workflow guidance for registry entries with workflow: null. Both LTX-2.x
// entries route through this one function (installer, logs, and tests) so the wording cannot
// drift. Only real, shipped artifact names are cited — no node class names are invented.
export function workflowGuidance(videoModel) {
  return videoModel === 'ltx23'
    ? 'load an LTX-2.3 graph from the auto-installed ComfyUI-LTXVideo pack (custom_nodes/ComfyUI-LTXVideo/example_workflows/2.3, for example LTX-2.3_T2V_I2V_Single_Stage_Distilled_Full.json), export it from ComfyUI in API format — ordinary UI workflow JSON is not the API format — and save it as the video workflow'
    : 'load the video_ltx2_5_i2v ComfyUI template (ComfyUI-LTXVideo node pack), export it in API format — ordinary UI workflow JSON is not the API format — and save it as the video workflow';
}

// The LTX-2.x custom node pack (public GitHub — installable without credentials). It is a
// DIFFERENT pack from the bundled comfy_extensions/content_engine_ltx decoder extension, which
// stays installed alongside it. Pinned to the exact master commit reported by
// https://api.github.com/repos/Lightricks/ComfyUI-LTXVideo/commits/master so installs are
// reproducible; the marker file inside the installed folder records the commit so re-installs
// and verify runs skip work unless the pinned commit changes. git is not assumed to exist:
// the pinned GitHub tarball is downloaded and unpacked with the managed venv's python.
export const LTX_VIDEO_NODE_PACK = {
  repository: 'https://github.com/Lightricks/ComfyUI-LTXVideo',
  commit: 'ced6bad92b82f90028e1e1fd5a37527302550fc5',
  archive: 'https://github.com/Lightricks/ComfyUI-LTXVideo/archive/ced6bad92b82f90028e1e1fd5a37527302550fc5.tar.gz',
  folder: 'ComfyUI-LTXVideo',
  marker: '.content-engine-pinned-commit',
};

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
  // LTX-2.3 is the anonymous-access sibling of LTX-2.5: the Lightricks/LTX-2.3 repository needs
  // no click-through at all. It publishes only full-size checkpoints — the model card lists no
  // Comfy INT8/ConvRot lower-VRAM build for 2.3 (unlike 2.5), so the honest smallest sensible set
  // is ONE distilled checkpoint (the ComfyUI-LTXVideo README's own "Required Models" placement:
  // models/checkpoints) plus the Gemma-3 12B text-encoder snapshot its LTX-2.3 workflows load.
  // That Gemma repository (google/…) is gated (live probes returned 401 X-Error-Code: GatedRepo),
  // so its files need an HF_TOKEN from an account that accepted its license, exactly like LTX-2.5.
  // Byte sizes are the exact values from the HuggingFace tree APIs
  // (https://huggingface.co/api/models/Lightricks/LTX-2.3/tree/main?recursive=true and
  // https://huggingface.co/api/models/google/gemma-3-12b-it-qat-q4_0-unquantized/tree/main?recursive=true).
  // Those APIs publish no reference SHA-256 manifest for these files (the gated Gemma tree even
  // masks its LFS oids), so sha256 stays null and verification is size-only. No bundled workflow:
  // the ComfyUI-LTXVideo node pack's real example_workflows/2.3 graphs are the verifiable starting
  // point — load one in ComfyUI, export it in API format, and save it as the video workflow.
  // Optional (two-stage pipelines only, NOT downloaded here): the spatial upscalers
  // ltx-2.3-spatial-upscaler-x2-1.1.safetensors (995743560 bytes) and
  // ltx-2.3-spatial-upscaler-x1.5-1.0.safetensors (1090125794 bytes) plus the temporal upscaler
  // ltx-2.3-temporal-upscaler-x2-1.0.safetensors (261944000 bytes) go in models/latent_upscale_models,
  // and the distilled LoRA ltx-2.3-22b-distilled-lora-384-1.1.safetensors (7605507256 bytes) goes
  // in models/loras — all from Lightricks/LTX-2.3, anonymous, if you want those pipelines.
  ltx23: {
    label: 'LTX-2.3 22B distilled (bring-your-own-workflow)', checkpoint: 'ltx-2.3-22b-distilled-1.1.safetensors',
    workflow: null, license: null,
    downloads: [{
      name: 'ltx-2.3-22b-distilled-1.1.safetensors', folder: 'checkpoints', bytes: 46149345334,
      sha256: 'B33B7FE4BBFE084F484BE4AAF90B0F1D95DCA20D403AC4C0E037EB8C4F0AF7CC',
      url: 'https://huggingface.co/Lightricks/LTX-2.3/resolve/main/ltx-2.3-22b-distilled-1.1.safetensors',
    }, ...[
      // google/gemma-3-12b-it-qat-q4_0-unquantized, complete snapshot ("download all files").
      ['added_tokens.json', 35],
      ['chat_template.json', 1615],
      ['config.json', 1611],
      ['generation_config.json', 173],
      ['model-00001-of-00005.safetensors', 4979902192],
      ['model-00002-of-00005.safetensors', 4931296592],
      ['model-00003-of-00005.safetensors', 4931296656],
      ['model-00004-of-00005.safetensors', 4931296656],
      ['model-00005-of-00005.safetensors', 4601000928],
      ['model.safetensors.index.json', 108605],
      ['preprocessor_config.json', 570],
      ['processor_config.json', 70],
      ['special_tokens_map.json', 662],
      ['tokenizer.json', 33384570],
      ['tokenizer.model', 4689074],
      ['tokenizer_config.json', 1157001],
    ].map(([name, bytes]) => ({
      name, folder: 'text_encoders/gemma-3-12b-it-qat-q4_0-unquantized', bytes, sha256: null,
      url: `https://huggingface.co/google/gemma-3-12b-it-qat-q4_0-unquantized/resolve/main/${name}`,
    }))],
  },
  // LTX-2.5 is a 22B joint audio-video DiT with a Gemma-4 12B text encoder — far larger than
  // LTX 2B/13B. Lightricks documents a 32 GB VRAM minimum; these "ConvRot INT8 / conv VAE"
  // lower-VRAM files are the vendor's own reduced-footprint set, still experimental on the
  // 16 GB cards this app targets. Byte sizes are the exact values from the Lightricks/LTX-2.5
  // HuggingFace tree; the vendor publishes no SHA-256 hashes and the repo is gated behind a
  // HuggingFace "Agree and Access" click-through, so the managed downloader authenticates with
  // HF_TOKEN/HUGGING_FACE_HUB_TOKEN (gatedModelError explains the one-time acceptance and the
  // token setup) or expects a manual browser/huggingface-cli download into
  // CONTENT_ENGINE_INSTALLER_CACHE first. No bundled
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

// Proactive LTX-2.5 gate detection: answers "has the one-time HuggingFace 'Agree and Access'
// click-through actually been completed yet?" BEFORE anyone commits to a multi-GB download.
// The probe is a HEAD request against the SMALLEST file in the LTX_MODELS.ltx25 registry entry
// (the ~348 MiB audio VAE — its URL comes from the live registry, never a copied literal), so
// only response headers are read and no model bytes can move even by accident. A server that
// rejects HEAD outright (405/501) falls back to a single-byte ranged GET (bytes=0-0) whose
// body is cancelled immediately, bounding the worst case at one byte. redirect: 'manual' keeps
// the probe off the CDN entirely and means the Authorization header (attached exactly like
// download() does: one header, huggingface.co only, never logged or returned) cannot leave
// huggingface.co by construction — a 3xx answer IS the "access granted" signal. Ordinary
// conditions never throw: a truthful status object is always returned so the UI can say
// "couldn't verify right now" instead of crashing or guessing.
export async function checkLtx25HuggingFaceAccess({ timeoutMs = 15000 } = {}) {
  const checkedAt = new Date().toISOString();
  const report = (status, needsBrowserConsent, needsToken, message) => ({ status, needsBrowserConsent, needsToken, message, checkedAt });
  try {
    const probe = (LTX_MODELS.ltx25?.downloads || []).reduce((smallest, item) =>
      smallest == null || (item.bytes ?? Infinity) < (smallest.bytes ?? Infinity) ? item : smallest, null);
    if (!probe?.url) return report('unknown', false, false, 'LTX-2.5 HuggingFace access could not be determined: no download file is registered for LTX-2.5.');
    const token = huggingFaceToken();
    const trustedHost = new URL(probe.url).hostname.toLowerCase() === HF_HOST;
    const headers = { 'User-Agent': 'ContentEngine-LTXInstaller/1.0' };
    if (token && trustedHost) headers.Authorization = `Bearer ${token}`;
    const options = { method: 'HEAD', headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) };
    let response;
    try {
      response = await fetch(probe.url, options);
      if (response.status === 405 || response.status === 501) {
        try { await response.body?.cancel(); } catch { /* Only the response headers are needed. */ }
        response = await fetch(probe.url, { ...options, method: 'GET', headers: { ...headers, Range: 'bytes=0-0' } });
      }
    } catch (error) {
      return report('unreachable', false, false, `HuggingFace could not be reached to verify LTX-2.5 access (${error?.message || error}), so whether the "Agree and Access" step is complete is unknown right now. Re-check when this machine is back online.`);
    }
    try { await response.body?.cancel(); } catch { /* Only the response headers are needed. */ }
    const repository = gatedRepositoryFor(probe.url) || huggingFaceRepository(probe.url) || 'Lightricks/LTX-2.5';
    const remediation = `Open https://huggingface.co/${repository} while logged in and click "Agree and Access" (one-time license acceptance), ` +
      `then create an access token at https://huggingface.co/settings/tokens (read access is enough), ` +
      `set HF_TOKEN=hf_… in the environment (HUGGING_FACE_HUB_TOKEN also works), and re-check.`;
    const gatedCode = response.headers.get('x-error-code') === 'GatedRepo';
    if (response.status === 401 || response.status === 403 || gatedCode) {
      // Both manual steps are genuinely outstanding in either case: with no token the user
      // still needs the token AND the click; with a refused token the "Agree and Access" click
      // from the account that owns that token (or a different token) is still missing. So both
      // flags stay true and the message names the distinguishing detail. The token value is
      // never echoed — it stays in this request header out of state, logs and messages.
      return token
        ? report('gated', true, true, `A HuggingFace token is configured, but HuggingFace still refused access to ${repository}` +
          ` (${gatedCode ? '401 GatedRepo' : `HTTP ${response.status}`}): the "Agree and Access" click may not have been completed` +
          ` with the account that owns this token, or the token belongs to a different account. ${remediation}`)
        : report(gatedCode ? 'gated' : 'no-access-token', true, true, `${repository} requires a HuggingFace license acceptance and an access token, and neither is available here` +
          ` (${gatedCode ? '401 GatedRepo' : `HTTP ${response.status}`}). ${remediation}`);
    }
    // 200/206 (the fetch layer served the request itself), or the 3xx that redirect: 'manual'
    // hands back untouched, all mean the file resolves for this request: access is granted.
    if (response.ok || [302, 303, 307, 308].includes(response.status)) {
      return report('accessible', false, false, `HuggingFace access to ${repository} is granted: the LTX-2.5 files resolve for this machine, so installation can download them.`);
    }
    return report('unknown', false, false, `LTX-2.5 HuggingFace access could not be determined: HuggingFace answered HTTP ${response.status} for ${probe.name}. Re-check in a moment.`);
  } catch (error) {
    return report('unknown', false, false, `LTX-2.5 HuggingFace access could not be determined (${error?.message || error}). Re-check in a moment.`);
  }
}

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

const COORDINATE_RETURN_ORIGINAL = '        return latent_coords\n';
const COORDINATE_RETURN_PATCHED = '        return latent_coords.to(device)\n';

// Build the patched 0.3.57 source in memory, or return null when it does not match the pin.
// The pristine ComfyUI 0.3.57 file ends get_latent_coords with `return latent_coords` (the
// coordinate grid stays on CPU after the meshgrid patch); it must be returned to the target
// device as a now-4D tensor so downstream model code gets it where the latents live.
function patchCoordinateSource(normalized) {
  let patched = normalized;
  if (!patched.includes(COORDINATE_PATCHED)) {
    if (!patched.includes(COORDINATE_ORIGINAL)) return null;
    patched = patched.replace(COORDINATE_ORIGINAL, COORDINATE_PATCHED);
  }
  if (!patched.includes('return latent_coords.to(device)')) {
    if (!patched.includes(COORDINATE_RETURN_ORIGINAL)) return null;
    patched = patched.replace(COORDINATE_RETURN_ORIGINAL, COORDINATE_RETURN_PATCHED);
  }
  return patched;
}

// Shared by the LTX installer and by managed DirectML launches: a runtime installed before a
// compatibility patch existed (or set up outside the installer) would otherwise fail mid-sampling
// with "the dimesion of at::Tensor must be 4 or lower, but got 5" (5D LTX coordinate tensors on
// DirectML). Returns 'patched', 'already-patched', 'missing' or 'unrecognized'.
export async function applyLtxCoordinatePatch(comfyRoot, log = () => {}) {
  const target = path.join(comfyRoot, 'comfy', 'ldm', 'lightricks', 'symmetric_patchifier.py');
  let source;
  try { source = await readFile(target, 'utf8'); } catch { return 'missing'; }
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const normalized = source.replace(/\r\n/g, '\n');
  if (normalized.includes(COORDINATE_PATCHED) && normalized.includes('return latent_coords.to(device)')) return 'already-patched';
  const patched = patchCoordinateSource(normalized);
  if (patched === null) return 'unrecognized';
  await writeFile(target, patched.replace(/\n/g, newline), 'utf8');
  log('Applied the DirectML 5D-coordinate compatibility patch.');
  return 'patched';
}

const DIRECTML13B_CAST_ANCHOR = 'def cast_to(weight, dtype=None, device=None, non_blocking=False, copy=False, stream=None):\n';
const DIRECTML13B_CAST_PATCH = '    if directml_enabled and weight.dtype in FLOAT8_TYPES and dtype is not None and weight.dtype != dtype and device is not None and weight.device != device:\n        weight = weight.to(dtype=dtype)\n';
const DIRECTML13B_LOAD_ANCHOR = '        self.model_use_more_vram(use_more_vram, force_patch_weights=force_patch_weights)\n        real_model = self.model.model';
const DIRECTML13B_LOAD_PATCH = '        if directml_enabled and lowvram_model_memory > 0:\n            self.model.patch_model(self.device, lowvram_model_memory=lowvram_model_memory)\n        else:\n            self.model_use_more_vram(use_more_vram, force_patch_weights=force_patch_weights)\n        real_model = self.model.model';

// Read-only checks used before deciding whether an already-running managed runtime must be
// restarted to load repaired compatibility patches (a running process keeps the old modules).
export async function ltxCoordinatePatchNeeded(comfyRoot) {
  try {
    const source = await readFile(path.join(comfyRoot, 'comfy', 'ldm', 'lightricks', 'symmetric_patchifier.py'), 'utf8');
    const normalized = source.replace(/\r\n/g, '\n');
    if (normalized.includes(COORDINATE_PATCHED) && normalized.includes('return latent_coords.to(device)')) return false;
    return patchCoordinateSource(normalized) !== null; // False for unrecognized builds: never auto-repair/restart for them.
  } catch {
    return false;
  }
}

export async function directml13bPatchNeeded(comfyRoot) {
  try {
    const source = await readFile(path.join(comfyRoot, 'comfy', 'model_management.py'), 'utf8');
    const normalized = source.replace(/\r\n/g, '\n');
    if (normalized.includes(DIRECTML13B_CAST_PATCH) && normalized.includes(DIRECTML13B_LOAD_PATCH)) return false;
    if (!normalized.includes(DIRECTML13B_CAST_PATCH) && normalized.split(DIRECTML13B_CAST_ANCHOR).length !== 2) return false;
    if (!normalized.includes(DIRECTML13B_LOAD_PATCH) && normalized.split(DIRECTML13B_LOAD_ANCHOR).length !== 2) return false;
    return true;
  } catch {
    return false;
  }
}

export async function applyDirectml13bPatch(comfyRoot, log = () => {}) {
  const target = path.join(comfyRoot, 'comfy', 'model_management.py');
  let source;
  try { source = await readFile(target, 'utf8'); } catch { return 'missing'; }
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const normalized = source.replace(/\r\n/g, '\n');
  let patched = normalized;
  let applied = false;
  if (!patched.includes(DIRECTML13B_CAST_PATCH)) {
    if (patched.split(DIRECTML13B_CAST_ANCHOR).length !== 2) return 'unrecognized';
    patched = patched.replace(DIRECTML13B_CAST_ANCHOR, DIRECTML13B_CAST_ANCHOR + DIRECTML13B_CAST_PATCH);
    applied = true;
  }
  if (!patched.includes(DIRECTML13B_LOAD_PATCH)) {
    if (patched.split(DIRECTML13B_LOAD_ANCHOR).length !== 2) return 'unrecognized';
    patched = patched.replace(DIRECTML13B_LOAD_ANCHOR, DIRECTML13B_LOAD_PATCH);
    applied = true;
  }
  if (!applied) return 'already-patched';
  await writeFile(target, patched.replace(/\n/g, newline), 'utf8');
  log('Applied the verified DirectML FP8-storage and low-memory compatibility patches.');
  return 'patched';
}

async function exists(target) {
  try { await stat(target); return true; } catch { return false; }
}

export function createLocalVideoInstaller({ dataRoot, engineRoot, beforeInstall, onInstalled, getRuntimeRoot }) {
  let job = {
    status: 'idle', percent: 0, stage: 'Not installed',
    message: 'Select a local video model to install or verify.',
    targetRoot: null, videoModel: 'ltx2b', model: LTX_MODEL_LABEL, receivedBytes: 0,
    totalBytes: LTX_MODELS.ltx2b.downloads.reduce((sum, item) => sum + (item.bytes || 0), 0), files: [],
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
      const totalBytes = profile.downloads.reduce((sum, item) => sum + (item.bytes || 0), 0);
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
      if (item.bytes != null && info.size !== item.bytes) return false;
      return verificationMode(item) !== 'sha256' || await sha256(target) === item.sha256;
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
    const span = item.bytes || 0;
    if (await verified(target, item)) {
      update('working', 8 + (completedBytes + span) / job.totalBytes * 76, 'Model verification', `${item.name} is already downloaded and verified.`, fileStatus(item.name, { status: 'verified', receivedBytes: item.bytes, totalBytes: item.bytes, sha256: item.sha256, verification: verificationMode(item) }));
      return target;
    }

    const partial = `${target}.part`;
    let received = 0;
    try { received = (await stat(partial)).size; } catch { /* A new download starts at zero. */ }
    if (item.bytes != null && received === item.bytes && await verified(partial, item)) {
      await rename(partial, target);
      return target;
    }
    if (item.bytes != null && received >= item.bytes) {
      await rm(partial, { force: true });
      received = 0;
    }
    // Gated HuggingFace repositories reject anonymous access outright (401 GatedRepo). Fail
    // with actionable guidance before any bytes move instead of leaving a huge partial file;
    // a token from an account that clicked "Agree and Access" unlocks the same URL.
    const repository = gatedRepositoryFor(item.url);
    const token = huggingFaceToken();
    const trustedHost = new URL(item.url).hostname.toLowerCase() === HF_HOST;
    if (repository && !token) throw new Error(gatedModelError(item.name, repository));
    // Credentials are only ever attached to huggingface.co itself, only for a known gated
    // repository or a retry after the host reported 401/GatedRepo, and never logged: the token
    // stays in this request header and out of job state, capture() and error messages.
    const attachAuth = (base) => token && trustedHost ? { ...base, Authorization: `Bearer ${token}` } : base;
    const request = (base) => fetch(item.url, { headers: base, signal: controller.signal, redirect: 'follow' });
    async function gatedRequest(base) {
      let attempt = await request(repository ? attachAuth(base) : base);
      if (attempt.status !== 401 && attempt.headers.get('x-error-code') !== 'GatedRepo') return attempt;
      attempt.body?.cancel();
      const gate = repository || huggingFaceRepository(item.url) || 'this HuggingFace repository';
      if (!token || !trustedHost) throw new Error(gatedModelError(item.name, gate));
      capture(`${item.name} was gated (401 GatedRepo); retrying with the configured HF token.`);
      attempt = await request(attachAuth(base));
      if (attempt.status === 401 || attempt.headers.get('x-error-code') === 'GatedRepo') {
        attempt.body?.cancel();
        throw new Error(`${gatedModelError(item.name, gate)} The configured HF token was refused with 401: it must belong to the HuggingFace account that accepted ${gate}'s license.`);
      }
      return attempt;
    }
    const headers = { 'User-Agent': 'ContentEngine-LTXInstaller/1.0' };
    if (received) headers.Range = `bytes=${received}-`;
    update('working', 8 + (completedBytes + received) / job.totalBytes * 76, 'AI video models', `${received ? 'Resuming' : 'Downloading'} ${item.name}…`, {
      receivedBytes: completedBytes + received,
      ...fileStatus(item.name, { status: received ? 'resuming' : 'downloading', receivedBytes: received, totalBytes: item.bytes }),
    });
    let response = await gatedRequest(headers);
    if (received && response.status === 200) {
      response.body?.cancel();
      received = 0;
      response = await gatedRequest({ 'User-Agent': headers['User-Agent'] });
    }
    if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}): ${item.url}`);
    if (received) {
      if (response.status !== 206) throw new Error(`The model host did not honor the resume request for ${item.name}.`);
      const range = response.headers.get('content-range');
      const match = range?.match(/^bytes (\d+)-(\d+)\/(\d+)$/i);
      if (!match || Number(match[1]) !== received || (item.bytes != null && Number(match[3]) !== item.bytes)) throw new Error(`The model host returned an invalid resume range for ${item.name}.`);
    } else if (item.bytes != null) {
      const length = Number(response.headers.get('content-length'));
      if (length && length !== item.bytes) throw new Error(`The model host returned an unexpected size for ${item.name}.`);
    }
    const source = Readable.fromWeb(response.body);
    source.on('data', (chunk) => {
      received += chunk.length;
      if (item.bytes != null && received > item.bytes) {
        source.destroy(new Error(`The download exceeded the expected size for ${item.name}.`));
        return;
      }
      update('working', 8 + (completedBytes + received) / job.totalBytes * 76, 'AI video models', `Downloading ${item.name} · ${(received / 1024 ** 3).toFixed(2)} GB${item.bytes != null ? ` of ${(item.bytes / 1024 ** 3).toFixed(2)} GB` : ''}`, {
        receivedBytes: completedBytes + received,
        ...fileStatus(item.name, { status: 'downloading', receivedBytes: received, totalBytes: item.bytes }),
      });
    });
    await pipeline(source, createWriteStream(partial, { flags: received ? 'a' : 'w' }));
    assertActive();
    if (item.bytes != null && received !== item.bytes) throw new Error(`Incomplete download for ${item.name}: ${received} of ${item.bytes} bytes. Run installation again to resume.`);
    const mode = verificationMode(item);
    update('working', 8 + (completedBytes + span) / job.totalBytes * 76,
      mode === 'sha256' ? 'Checksum verification' : mode === 'size-only' ? 'Size verification' : 'Verification',
      mode === 'sha256' ? `Verifying the complete SHA-256 checksum for ${item.name}…`
        : mode === 'size-only' ? `Verifying the exact byte size of ${item.name}… (size-only verification: no SHA-256 is registered for this file)`
          : `${item.name} has no registered size or checksum: accepting it unverified.`,
      { receivedBytes: completedBytes + span });
    const actual = mode === 'sha256' ? await sha256(partial) : null;
    if (mode === 'sha256' && actual !== item.sha256) throw new Error(`Checksum mismatch for ${item.name}. Expected ${item.sha256}, received ${actual}. The unverified file was not installed.`);
    await rename(partial, target);
    update('working', 8 + (completedBytes + span) / job.totalBytes * 76, 'Model verification',
      mode === 'sha256' ? `${item.name} passed checksum verification.` : mode === 'size-only' ? `${item.name} passed size-only verification (no registered SHA-256).` : `${item.name} is downloaded and unverified (no registered size or checksum).`,
      fileStatus(item.name, { status: 'verified', receivedBytes: item.bytes, totalBytes: item.bytes, sha256: actual, verification: mode }));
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
      const mode = verificationMode(item);
      throw new Error(`The installed copy of ${item.name} failed ${mode === 'sha256' ? 'checksum' : mode === 'size-only' ? 'size-only' : 'verification'} verification.`);
    }
    await rename(temporary, target);
  }

  async function patchCoordinates(comfyRoot) {
    const result = await applyLtxCoordinatePatch(comfyRoot, capture);
    if (result === 'missing' || result === 'unrecognized') {
      const version = readComfyUiVersionSync(comfyRoot);
      const details = version && version !== PINNED_COMFY_VERSION
        ? ` ComfyUI at this runtime is version ${version}; Content Engine's DirectML runtime is pinned to ComfyUI ${PINNED_COMFY_VERSION}.`
        : '';
      throw new Error(`The pinned ComfyUI LTX coordinate source does not match the supported release. The DirectML compatibility patch was not applied.${details} In AI provider setup, click "Verify DirectML installation" first to restore the pinned ${PINNED_COMFY_VERSION} DirectML runtime (downloaded models are kept), then verify the LTX model again.`);
    }
  }

  async function patchDirectml13b(comfyRoot) {
    const result = await applyDirectml13bPatch(comfyRoot, capture);
    if (result === 'missing') throw new Error('The pinned DirectML cast function did not match; no 13B compatibility patch was applied.');
    if (result === 'unrecognized') throw new Error('The pinned low-memory loader did not match; no 13B compatibility patch was applied.');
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

  // Auto-installs the Lightricks ComfyUI-LTXVideo custom node pack (required by the LTX-2.x
  // bring-your-own-workflow models) into the managed ComfyUI's custom_nodes folder. git is not
  // assumed to exist anywhere in this codebase, so the pinned GitHub tarball is fetched and
  // unpacked with the managed venv's python. The bundled content_engine_ltx extension is left
  // untouched — this pack is additive. Re-installs and verify runs stop at the marker file
  // (pinned commit) unless the pinned commit changes; a pre-existing folder without the marker
  // is overlaid rather than deleted, so a manually cloned pack is never wiped.
  async function prepareLtxVideoNodes(targetRoot, comfyRoot) {
    const python = path.join(targetRoot, 'comfyui-directml-venv', 'Scripts', 'python.exe');
    const packRoot = path.join(comfyRoot, 'custom_nodes', LTX_VIDEO_NODE_PACK.folder);
    const marker = path.join(packRoot, LTX_VIDEO_NODE_PACK.marker);
    const pinned = existsSync(path.join(packRoot, '__init__.py')) && existsSync(path.join(packRoot, 'requirements.txt')) &&
      await readFile(marker, 'utf8').then((text) => text.trim() === LTX_VIDEO_NODE_PACK.commit).catch(() => false);
    if (pinned) {
      capture(`ComfyUI-LTXVideo is already installed at pinned commit ${LTX_VIDEO_NODE_PACK.commit}.`);
      update('working', 94, 'ComfyUI-LTXVideo', 'The LTXVideo custom node pack is already installed at the pinned commit.', fileStatus(LTX_VIDEO_NODE_PACK.folder, { status: 'verified' }));
      return;
    }
    function run(args, failure) {
      return new Promise((resolve, reject) => {
        const child = spawn(python, args, { windowsHide: true, signal: controller.signal });
        child.stdout.on('data', capture);
        child.stderr.on('data', capture);
        child.on('error', reject);
        child.on('close', code => code === 0 ? resolve() : reject(new Error(`${failure} ${log.slice(-900)}`)));
      });
    }
    update('working', 93, 'ComfyUI-LTXVideo', `Downloading the LTXVideo custom node pack (${LTX_VIDEO_NODE_PACK.commit.slice(0, 12)})…`);
    await mkdir(path.join(comfyRoot, 'custom_nodes'), { recursive: true });
    const response = await fetch(LTX_VIDEO_NODE_PACK.archive, { headers: { 'User-Agent': 'ContentEngine-LTXInstaller/1.0' }, signal: controller.signal, redirect: 'follow' });
    if (!response.ok || !response.body) throw new Error(`Could not download the ComfyUI-LTXVideo node pack (${response.status}): ${LTX_VIDEO_NODE_PACK.archive}`);
    const staging = path.join(targetRoot, `.node-pack-${LTX_VIDEO_NODE_PACK.commit.slice(0, 12)}`);
    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true });
    await pipeline(Readable.fromWeb(response.body), createWriteStream(path.join(staging, 'pack.tar.gz')));
    assertActive();
    update('working', 95, 'ComfyUI-LTXVideo', 'Unpacking the LTXVideo custom node pack…');
    await run(['-m', 'tarfile', '-e', path.join(staging, 'pack.tar.gz'), staging], 'Unpacking the ComfyUI-LTXVideo node pack failed.');
    const extracted = path.join(staging, `ComfyUI-LTXVideo-${LTX_VIDEO_NODE_PACK.commit}`);
    if (!existsSync(path.join(extracted, '__init__.py')) || !existsSync(path.join(extracted, 'requirements.txt'))) {
      throw new Error('The ComfyUI-LTXVideo archive did not contain the expected node pack layout (missing __init__.py or requirements.txt).');
    }
    await cp(extracted, packRoot, { recursive: true, force: true });
    await writeFile(marker, `${LTX_VIDEO_NODE_PACK.commit}\n`, 'utf8');
    await rm(staging, { recursive: true, force: true });
    update('working', 97, 'ComfyUI-LTXVideo', 'Installing the LTXVideo custom node pack requirements…');
    await run(['-m', 'pip', 'install', '--disable-pip-version-check', '-r', path.join(packRoot, 'requirements.txt'), '--timeout', '90'],
      'ComfyUI-LTXVideo dependency installation failed.');
    capture(`Installed ComfyUI-LTXVideo (pinned commit ${LTX_VIDEO_NODE_PACK.commit}) into ${packRoot}; the bundled content_engine_ltx extension is unchanged.`);
    update('working', 98, 'ComfyUI-LTXVideo', 'The LTXVideo custom node pack is installed.');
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
    // Fail fast on gated repositories before any transfer: a missing HF token must not burn
    // tens of GB of anonymous downloads and only then report the gate. Files already verified
    // in the shared models folder or in the install cache still satisfy the entry, so the
    // documented manual fallback keeps working (download() re-checks per file and also handles
    // 401/GatedRepo responses, preserving resume/cancel semantics).
    const token = huggingFaceToken();
    for (const item of profile.downloads) {
      const repository = gatedRepositoryFor(item.url);
      if (!repository || token) continue;
      if (await verified(path.join(sharedModels, item.folder, item.name), item)) continue;
      if (await verified(path.join(cacheRoot, item.name), item)) continue;
      throw new Error(gatedModelError(item.name, repository));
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
      completedBytes += item.bytes || 0;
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
        capture(`Removed the verified install cache copy ${downloaded} (${((item.bytes || 0) / 1024 ** 3).toFixed(2)} GB); the verified model is installed in ${target}.`);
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
      if (videoModel === 'ltx23' || videoModel === 'ltx25') await prepareLtxVideoNodes(targetRoot, comfyRoot);
      if (workflowPath) {
        const saved = path.join(dataRoot, 'comfy-video-workflow.json');
        await copyFile(workflowPath, saved);
        workflowPath = saved;
      } else {
        capture(`${profile.label} ships no bundled workflow: ${workflowGuidance(videoModel)} before rendering.`);
      }
    }
    if (profile.license) {
      const licenseRoot = path.join(sharedModels, 'licenses');
      await mkdir(licenseRoot, { recursive: true });
      await copyFile(path.join(engineRoot, 'licenses', profile.license), path.join(licenseRoot, profile.license));
    } else {
      capture(`${profile.label} ships no local license text; it is distributed under Lightricks' LTX-2 community license on its HuggingFace page (see README licensing notes).`);
    }
    assertActive();
    if (onInstalled) await onInstalled({ workflowPath, videoModel, model: profile.label, checkpoint: profile.checkpoint, targetRoot });
    update('ready', 100, 'Ready', `${profile.label} is verified and ready for text-to-video and reference-guided moving shots.${workflowPath ? '' : ` It renders with a ComfyUI workflow of your own: ${workflowGuidance(videoModel)}.`}`, {
      targetRoot, workflowPath, videoModel, model: profile.label, checkpoint: profile.checkpoint,
      completedAt: new Date().toISOString(), receivedBytes: null, totalBytes: job.totalBytes,
    });
  }

  function start(videoModel = 'ltx2b') {
    if (['working', 'cancelling'].includes(job.status)) return state();
    if (!Object.hasOwn(VIDEO_MODELS, videoModel)) {
      update('error', 0, 'Unknown model', 'Choose LTX Video 2B, LTX Video 13B, Wan 2.2, LTX-2.3 22B or LTX-2.5 22B.', { error: 'Unknown local video model.' });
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
    // A manually upgraded ComfyUI source (for example 0.48.2) cannot match the pinned LTX
    // compatibility patches. Fail immediately with the exact recovery step instead of verifying
    // and downloading tens of GB only to crash at the patch step.
    const comfyVersion = readComfyUiVersionSync(path.join(targetRoot, 'ComfyUI-DirectML'));
    if (comfyVersion && comfyVersion !== PINNED_COMFY_VERSION) {
      const guidance = `This DirectML runtime has ComfyUI ${comfyVersion}, but Content Engine is pinned to ComfyUI ${PINNED_COMFY_VERSION} (the LTX DirectML compatibility patches target that build). In AI provider setup, click "Verify DirectML installation" first to restore the pinned runtime (your downloaded models and caches are kept), then verify the LTX model again.`;
      update('error', 0, 'Pinned ComfyUI runtime required', guidance, { error: guidance, targetRoot, videoModel, model: profile.label });
      return state();
    }
    cancelled = false;
    controller = new AbortController();
    log = '';
    update('working', 1, 'Starting', `Checking the DirectML runtime and verified ${profile.label} cache…`, {
      targetRoot, videoModel, model: profile.label, startedAt: new Date().toISOString(), completedAt: null, error: null,
      receivedBytes: 0, totalBytes: profile.downloads.reduce((sum, item) => sum + (item.bytes || 0), 0), files: [],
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
