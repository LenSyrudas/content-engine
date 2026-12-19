import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createLocalVideoInstaller, gatedModelError, gatedRepositoryFor, huggingFaceRepository, huggingFaceToken,
  LTX_MODELS, LTX_VIDEO_NODE_PACK, VIDEO_MODELS, verificationMode, workflowGuidance,
} from '../server/local-video-installer.mjs';
import { sanitizeOperationalValue } from '../server/operations.mjs';

// Exact byte sizes fetched from the live HuggingFace tree APIs:
//   https://huggingface.co/api/models/Lightricks/LTX-2.3/tree/main?recursive=true
//   https://huggingface.co/api/models/google/gemma-3-12b-it-qat-q4_0-unquantized/tree/main?recursive=true
// Lightricks publishes no checksum manifest for these artifacts (the gated Gemma tree even masks
// its LFS oids), so the registry must not invent hashes and the installer falls back to the
// exact-size verification path labeled 'size-only'. The Gemma repository is gated (live probes
// returned 401 X-Error-Code: GatedRepo) while Lightricks/LTX-2.3 downloads anonymously.
const LTX23_CHECKPOINT = ['checkpoints', 'ltx-2.3-22b-distilled-1.1.safetensors', 46149345334];
const GEMMA_FOLDER = 'text_encoders/gemma-3-12b-it-qat-q4_0-unquantized';
const LTX23_GEMMA_FILES = [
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
];
const LTX23_TOTAL_BYTES = 70563482344;
const GEMMA_TOTAL_BYTES = 24414137010;

test('ltx23 is a bring-your-own-workflow registry entry with the real LTX-2.3 checkpoint and Gemma-3 snapshot', () => {
  const profile = LTX_MODELS.ltx23;
  assert.ok(profile, 'LTX_MODELS must contain an ltx23 entry');
  assert.equal(profile.label, 'LTX-2.3 22B distilled (bring-your-own-workflow)');
  assert.equal(profile.workflow, null, 'no API-format workflow may be fabricated for LTX-2.3');
  assert.equal(profile.checkpoint, 'ltx-2.3-22b-distilled-1.1.safetensors');
  assert.equal(profile.license, null, 'the LTX-2.x license text is not bundled, so no license file may be claimed');
  assert.equal(profile.downloads.length, LTX23_GEMMA_FILES.length + 1);

  const [folder, name, bytes] = LTX23_CHECKPOINT;
  const checkpoint = profile.downloads.find((entry) => entry.folder === folder && entry.name === name);
  assert.ok(checkpoint, `${folder}/${name} is missing from the ltx23 downloads`);
  assert.equal(checkpoint.bytes, bytes, 'unexpected byte size for the LTX-2.3 checkpoint');
  assert.ok(Number.isSafeInteger(checkpoint.bytes) && checkpoint.bytes > 0);
  assert.equal(checkpoint.url, `https://huggingface.co/Lightricks/LTX-2.3/resolve/main/${name}`);

  let gemmaBytes = 0;
  for (const [gemmaName, gemmaSize] of LTX23_GEMMA_FILES) {
    const item = profile.downloads.find((entry) => entry.folder === GEMMA_FOLDER && entry.name === gemmaName);
    assert.ok(item, `${GEMMA_FOLDER}/${gemmaName} is missing from the ltx23 downloads`);
    assert.equal(item.bytes, gemmaSize, `unexpected byte size for ${gemmaName}`);
    assert.ok(Number.isSafeInteger(item.bytes) && item.bytes > 0, `byte size for ${gemmaName} must be a real exact value`);
    assert.equal(item.url, `https://huggingface.co/google/gemma-3-12b-it-qat-q4_0-unquantized/resolve/main/${gemmaName}`);
    gemmaBytes += item.bytes;
  }
  assert.equal(gemmaBytes, GEMMA_TOTAL_BYTES, 'the Gemma snapshot total must match the fetched tree sizes');
});

test('ltx23 checkpoint has the real HuggingFace LFS sha256; Gemma files stay size-only (gated, oids masked)', () => {
  assert.ok(LTX_MODELS.ltx23.downloads.length > 0);
  const checkpoint = LTX_MODELS.ltx23.downloads.find((item) => item.name === 'ltx-2.3-22b-distilled-1.1.safetensors');
  assert.ok(checkpoint, 'the LTX-2.3 checkpoint entry must exist');
  // Real LFS content hash, fetched live from
  // https://huggingface.co/api/models/Lightricks/LTX-2.3/tree/main?recursive=true
  assert.equal(checkpoint.sha256, 'B33B7FE4BBFE084F484BE4AAF90B0F1D95DCA20D403AC4C0E037EB8C4F0AF7CC');
  assert.equal(verificationMode(checkpoint), 'sha256');
  for (const item of LTX_MODELS.ltx23.downloads.filter((entry) => entry.name !== 'ltx-2.3-22b-distilled-1.1.safetensors')) {
    assert.equal(item.sha256 ?? null, null, `${item.name} must not claim a sha256 hash (gated repo, oid masked)`);
    assert.equal(verificationMode(item), 'size-only', `${item.name} must use size-only verification`);
    assert.ok(Number.isSafeInteger(item.bytes) && item.bytes > 0, `${item.name} must keep an exact byte size`);
  }
  // The graceful degrade for a hypothetical file without any published byte size is labeled
  // honestly instead of claiming size verification it cannot perform.
  assert.equal(verificationMode({ sha256: null, bytes: null }), 'unverified');
  assert.equal(verificationMode({ sha256: null, bytes: 1 }), 'size-only');
  assert.equal(verificationMode({ sha256: 'A'.repeat(64), bytes: null }), 'sha256');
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

test('the installer state exposes ltx23 with its exact download size and never auto-selects it', () => {
  const installer = createLocalVideoInstaller({ dataRoot: 'tests/.ltx23-registry-no-such-dir', engineRoot: 'tests/.ltx23-registry-no-such-dir' });
  const entry = installer.state().models.ltx23;
  assert.ok(entry, 'the installer state must list ltx23');
  assert.equal(entry.label, 'LTX-2.3 22B distilled (bring-your-own-workflow)');
  assert.equal(entry.checkpoint, 'ltx-2.3-22b-distilled-1.1.safetensors');
  assert.equal(entry.downloadBytes, LTX23_TOTAL_BYTES, 'downloadBytes must be the exact sum of the fetched tree sizes');
  assert.equal(entry.recommendedFreeBytes, LTX23_TOTAL_BYTES * 2);
  // The ltx2b default must be untouched by the additive entries.
  assert.equal(installer.state().videoModel, 'ltx2b');
});

test('gated HuggingFace repositories are recognized while anonymous LTX-2.3 downloads are not', () => {
  for (const item of LTX_MODELS.ltx25.downloads) {
    assert.equal(gatedRepositoryFor(item.url), 'Lightricks/LTX-2.5');
  }
  for (const item of LTX_MODELS.ltx23.downloads) {
    const expected = item.folder === GEMMA_FOLDER ? 'google/gemma-3-12b-it-qat-q4_0-unquantized' : null;
    assert.equal(gatedRepositoryFor(item.url), expected, `${item.name} gate detection regressed`);
  }
  assert.equal(gatedRepositoryFor('https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/split_files/vae/wan2.2_vae.safetensors'), null);
  assert.equal(huggingFaceRepository('https://example.com/Lightricks/LTX-2.5/x'), null, 'non-HuggingFace URLs must never be treated as HF repositories');
});

test('the HF token resolution order is HF_TOKEN then HUGGING_FACE_HUB_TOKEN', () => {
  const savedA = process.env.HF_TOKEN;
  const savedB = process.env.HUGGING_FACE_HUB_TOKEN;
  try {
    process.env.HF_TOKEN = 'hf_primary_probe';
    process.env.HUGGING_FACE_HUB_TOKEN = 'hf_secondary_probe';
    assert.equal(huggingFaceToken(), 'hf_primary_probe');
    delete process.env.HF_TOKEN;
    assert.equal(huggingFaceToken(), 'hf_secondary_probe');
    delete process.env.HUGGING_FACE_HUB_TOKEN;
    assert.equal(huggingFaceToken(), '');
  } finally {
    if (savedA === undefined) delete process.env.HF_TOKEN; else process.env.HF_TOKEN = savedA;
    if (savedB === undefined) delete process.env.HUGGING_FACE_HUB_TOKEN; else process.env.HUGGING_FACE_HUB_TOKEN = savedB;
  }
});

test('the gated-repository error names the acceptance URL, the token page and HF_TOKEN, and never echoes the token', () => {
  const saved = process.env.HF_TOKEN;
  process.env.HF_TOKEN = 'hf_must_not_leak';
  try {
    for (const repository of ['Lightricks/LTX-2.5', 'google/gemma-3-12b-it-qat-q4_0-unquantized']) {
      const message = gatedModelError('model.safetensors', repository);
      assert.ok(message.includes(`https://huggingface.co/${repository}`), 'must name the page to click "Agree and Access"');
      assert.match(message, /Agree and Access/);
      assert.ok(message.includes('https://huggingface.co/settings/tokens'), 'must name the token creation page');
      assert.match(message, /HF_TOKEN/, 'must name the exact environment variable');
      assert.match(message, /HUGGING_FACE_HUB_TOKEN/);
      assert.match(message, /CONTENT_ENGINE_INSTALLER_CACHE/, 'must keep the documented manual fallback');
      assert.ok(!message.includes('hf_must_not_leak'), 'the error must never echo the configured token');
    }
  } finally {
    if (saved === undefined) delete process.env.HF_TOKEN; else process.env.HF_TOKEN = saved;
  }
});

test('operations log sanitization strips token-named keys, Bearer values and token=value strings', () => {
  const secret = 'hf_super_secret_probe_value';
  const sanitized = sanitizeOperationalValue({
    hfToken: secret,
    authorization: `Bearer ${secret}`,
    nested: { access: { hf_token: secret } },
    message: `Authorization: Bearer ${secret} and HF_TOKEN=${secret}`,
    safe: 'visible',
  });
  const serialized = JSON.stringify(sanitized);
  assert.ok(!serialized.includes(secret), 'the HF token must never survive log sanitization');
  assert.equal(sanitized.safe, 'visible', 'non-secret fields must remain readable');
});

test('workflow: null entries share one bring-your-own-workflow guidance path', () => {
  assert.equal(LTX_MODELS.ltx23.workflow, null);
  assert.equal(LTX_MODELS.ltx25.workflow, null);
  for (const videoModel of ['ltx23', 'ltx25']) {
    const guidance = workflowGuidance(videoModel);
    assert.match(guidance, /API format/, `${videoModel} guidance must insist on the API-format export`);
    assert.ok(!/\w+\(\)/.test(guidance), `${videoModel} guidance must not fabricate ComfyUI node class names`);
  }
  assert.ok(workflowGuidance('ltx23').includes('example_workflows/2.3'), 'ltx23 guidance must point at the real shipped example folder');
  assert.ok(workflowGuidance('ltx23').includes('LTX-2.3_T2V_I2V_Single_Stage_Distilled_Full.json'), 'ltx23 guidance must name a real shipped example file');
  assert.ok(workflowGuidance('ltx25').includes('video_ltx2_5_i2v'), 'ltx25 guidance must keep the vendor template name');
});

test('the ComfyUI-LTXVideo node pack is pinned to a real commit archive and is additive to the bundled extension', () => {
  assert.match(LTX_VIDEO_NODE_PACK.commit, /^[0-9a-f]{40}$/, 'the pin must be a full git commit id');
  assert.equal(LTX_VIDEO_NODE_PACK.commit, 'ced6bad92b82f90028e1e1fd5a37527302550fc5');
  assert.equal(LTX_VIDEO_NODE_PACK.repository, 'https://github.com/Lightricks/ComfyUI-LTXVideo');
  assert.equal(LTX_VIDEO_NODE_PACK.archive, `https://github.com/Lightricks/ComfyUI-LTXVideo/archive/${LTX_VIDEO_NODE_PACK.commit}.tar.gz`);
  assert.equal(LTX_VIDEO_NODE_PACK.folder, 'ComfyUI-LTXVideo');
  assert.notEqual(LTX_VIDEO_NODE_PACK.folder, 'content_engine_ltx', 'the bundled decoder extension must stay a separate pack');
  assert.equal(LTX_VIDEO_NODE_PACK.marker, '.content-engine-pinned-commit');
  // ltx23 and ltx25 are the auto-install triggers for this pack and must stay registry-shared.
  assert.equal(VIDEO_MODELS.ltx23, LTX_MODELS.ltx23);
  assert.equal(VIDEO_MODELS.ltx25, LTX_MODELS.ltx25);
});

test('a missing HF token fails ltx23/ltx25 installation before any transfer with actionable guidance', async () => {
  const savedToken = process.env.HF_TOKEN;
  const savedHub = process.env.HUGGING_FACE_HUB_TOKEN;
  const savedRoot = process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT;
  delete process.env.HF_TOKEN;
  delete process.env.HUGGING_FACE_HUB_TOKEN;
  const root = await mkdtemp(path.join(tmpdir(), 'content-engine-gate-'));
  const targetRoot = path.join(root, 'local-services');
  await mkdir(path.join(targetRoot, 'ComfyUI-DirectML'), { recursive: true });
  await mkdir(path.join(targetRoot, 'comfyui-directml-venv', 'Scripts'), { recursive: true });
  await writeFile(path.join(targetRoot, 'ComfyUI-DirectML', 'main.py'), '# offline test stub\n');
  await writeFile(path.join(targetRoot, 'comfyui-directml-venv', 'Scripts', 'python.exe'), 'offline test stub');
  process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT = targetRoot;
  try {
    for (const [videoModel, repository] of [['ltx23', 'google/gemma-3-12b-it-qat-q4_0-unquantized'], ['ltx25', 'Lightricks/LTX-2.5']]) {
      const installer = createLocalVideoInstaller({ dataRoot: root, engineRoot: root });
      installer.start(videoModel);
      const deadline = Date.now() + 5000;
      while (['working', 'cancelling'].includes(installer.state().status) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const state = installer.state();
      assert.equal(state.status, 'error', `${videoModel} must fail fast without an HF token (status: ${state.status}, message: ${state.message})`);
      assert.ok(state.message.includes(`https://huggingface.co/${repository}`), `${videoModel} failure must name the gated repository page`);
      assert.match(state.message, /Agree and Access/);
      assert.match(state.message, /HF_TOKEN/);
      assert.ok(!/\bhf_[A-Za-z0-9]{10,}/.test(state.message), 'the failure message must never contain a token value');
    }
  } finally {
    if (savedToken === undefined) delete process.env.HF_TOKEN; else process.env.HF_TOKEN = savedToken;
    if (savedHub === undefined) delete process.env.HUGGING_FACE_HUB_TOKEN; else process.env.HUGGING_FACE_HUB_TOKEN = savedHub;
    if (savedRoot === undefined) delete process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT; else process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT = savedRoot;
    await rm(root, { recursive: true, force: true });
  }
});