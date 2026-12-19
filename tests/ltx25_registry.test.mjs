import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LTX_MODELS, VIDEO_MODELS, createLocalVideoInstaller, gatedModelError, gatedRepositoryFor, verificationMode,
} from '../server/local-video-installer.mjs';

// Exact byte sizes fetched from the live Lightricks/LTX-2.5 HuggingFace tree
// (https://huggingface.co/api/models/Lightricks/LTX-2.5/tree/main?recursive=true). Lightricks
// publishes no SHA-256 hashes for these files, so the registry must not invent any and the
// installer falls back to exact-size verification labeled 'size-only'.
const LTX25_FILES = [
  ['diffusion_models', 'ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors', 21504034224],
  ['text_encoders', 'gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors', 15372969374],
  ['vae', 'ltx-2.5-video-vae-conv-bf16.safetensors', 1452269922],
  ['vae', 'ltx-2.5-audio-vae-bf16.safetensors', 364866540],
];

test('ltx25 is a bring-your-own-workflow registry entry with the verified low-VRAM file set', () => {
  const profile = LTX_MODELS.ltx25;
  assert.ok(profile, 'LTX_MODELS must contain an ltx25 entry');
  assert.equal(profile.label, 'LTX-2.5 22B distilled (low-VRAM)');
  assert.equal(profile.workflow, null, 'no API-format workflow may be fabricated for LTX-2.5');
  assert.equal(profile.checkpoint, null);
  assert.equal(profile.license, null, 'the LTX-2.x license text is not bundled, so no license file may be claimed');
  assert.equal(profile.downloads.length, LTX25_FILES.length);
  for (const [folder, name, bytes] of LTX25_FILES) {
    const item = profile.downloads.find((entry) => entry.folder === folder && entry.name === name);
    assert.ok(item, `${folder}/${name} is missing from the ltx25 downloads`);
    assert.equal(item.bytes, bytes, `unexpected byte size for ${name}`);
    assert.ok(Number.isSafeInteger(item.bytes) && item.bytes > 0, `byte size for ${name} must be a real exact value`);
    assert.equal(item.url, `https://huggingface.co/Lightricks/LTX-2.5/resolve/main/${folder}/${name}`);
  }
});

test('ltx25 downloads carry no fabricated sha256 and select the size-only verification path', () => {
  assert.ok(LTX_MODELS.ltx25.downloads.length > 0);
  for (const item of LTX_MODELS.ltx25.downloads) {
    assert.equal(item.sha256 ?? null, null, `${item.name} must not claim a sha256 hash`);
    assert.equal(verificationMode(item), 'size-only', `${item.name} must use size-only verification`);
  }
});

test('ltx2b, ltx13b and wan22 keep real SHA-256 hashes and full checksum verification', () => {
  const pinned = [
    ...LTX_MODELS.ltx2b.downloads,
    ...LTX_MODELS.ltx13b.downloads,
    ...VIDEO_MODELS.wan22.downloads,
  ];
  assert.ok(pinned.length >= 7, 'expected the two LTX text/checkpoint sets plus the three Wan files');
  for (const item of pinned) {
    assert.match(String(item.sha256), /^[A-F0-9]{64}$/, `${item.name} must keep a real SHA-256 hash`);
    assert.equal(verificationMode(item), 'sha256', `${item.name} must stay on checksum verification`);
    assert.ok(Number.isSafeInteger(item.bytes) && item.bytes > 0, `${item.name} must keep an exact byte size`);
  }
});

test('the installer state exposes ltx25 with its exact download size', () => {
  const installer = createLocalVideoInstaller({ dataRoot: 'tests/.ltx25-registry-no-such-dir', engineRoot: 'tests/.ltx25-registry-no-such-dir' });
  const entry = installer.state().models.ltx25;
  assert.ok(entry, 'the installer state must list ltx25');
  assert.equal(entry.label, 'LTX-2.5 22B distilled (low-VRAM)');
  assert.equal(entry.checkpoint, null);
  assert.equal(entry.downloadBytes, 38694140060, 'downloadBytes must be the exact sum of verified HF tree sizes');
  assert.equal(entry.recommendedFreeBytes, 38694140060 * 2);
});

test('every ltx25 download URL is recognized as the gated Lightricks/LTX-2.5 repository for HF-token auth', () => {
  assert.ok(LTX_MODELS.ltx25.downloads.length > 0);
  for (const item of LTX_MODELS.ltx25.downloads) {
    assert.equal(gatedRepositoryFor(item.url), 'Lightricks/LTX-2.5', `${item.name} must map to the gated repository`);
  }
  // The actionable refusal error must keep naming: the click-through page, the token page,
  // the exact environment variables, and the manual CONTENT_ENGINE_INSTALLER_CACHE fallback.
  const message = gatedModelError('ltx-2.5-audio-vae-bf16.safetensors', 'Lightricks/LTX-2.5');
  assert.match(message, /https:\/\/huggingface\.co\/Lightricks\/LTX-2\.5/);
  assert.match(message, /Agree and Access/);
  assert.match(message, /https:\/\/huggingface\.co\/settings\/tokens/);
  assert.match(message, /HF_TOKEN/);
  assert.match(message, /CONTENT_ENGINE_INSTALLER_CACHE/);
});