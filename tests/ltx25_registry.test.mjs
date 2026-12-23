import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LTX_MODELS, VIDEO_MODELS, checkLtx25HuggingFaceAccess, createLocalVideoInstaller, gatedModelError, gatedRepositoryFor, verificationMode,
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

// --- Proactive LTX-2.5 HuggingFace access probing ---------------------------
// The probe is exercised strictly offline: globalThis.fetch is replaced with a faked
// responder per test (restored in finally), the HF token env vars are saved and restored
// exactly like the token tests above, and no test may ever reach huggingface.co.

function fakeResponse(status, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(headers),
    body: { cancelled: false, async cancel() { this.cancelled = true; } },
  };
}

async function withMockedFetch(responder, run, tokenEnv = {}) {
  const savedFetch = globalThis.fetch;
  const savedToken = process.env.HF_TOKEN;
  const savedHub = process.env.HUGGING_FACE_HUB_TOKEN;
  const requests = [];
  const responses = [];
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url, options });
    const response = await responder(url, options);
    responses.push(response);
    return response;
  };
  delete process.env.HF_TOKEN;
  delete process.env.HUGGING_FACE_HUB_TOKEN;
  Object.assign(process.env, tokenEnv);
  try {
    await run(requests, responses);
  } finally {
    globalThis.fetch = savedFetch;
    if (savedToken === undefined) delete process.env.HF_TOKEN; else process.env.HF_TOKEN = savedToken;
    if (savedHub === undefined) delete process.env.HUGGING_FACE_HUB_TOKEN; else process.env.HUGGING_FACE_HUB_TOKEN = savedHub;
  }
}

test('the access probe is a headers-only HEAD on the smallest ltx25 registry file and reports accessible on a 3xx', async () => {
  // The probe must come from the live registry (never a copied URL literal) and must target
  // the smallest asset, so even the ranged-GET fallback cannot be a multi-GB transfer.
  const smallest = LTX_MODELS.ltx25.downloads.reduce((best, item) => (best == null || item.bytes < best.bytes ? item : best), null);
  assert.ok(Number.isSafeInteger(smallest.bytes) && smallest.bytes < 1024 ** 3, 'the probe asset must be well under 1 GiB');
  await withMockedFetch(async () => fakeResponse(302, { location: 'https://cas-bridge.example.invalid/redirect-target' }), async (requests) => {
    const result = await checkLtx25HuggingFaceAccess({ timeoutMs: 1000 });
    assert.equal(requests.length, 1, 'exactly one probe request may be made');
    assert.equal(requests[0].url, smallest.url, 'the probe must use the smallest ltx25 registry URL');
    assert.equal(requests[0].options.method, 'HEAD', 'the probe must be headers-only');
    assert.equal(requests[0].options.redirect, 'manual', 'the probe must never follow the CDN redirect');
    assert.ok(requests[0].options.signal, 'the probe must carry a bounded timeout signal');
    assert.equal(requests[0].options.headers.Authorization, undefined, 'no token may be sent when none is configured');
    assert.equal(result.status, 'accessible');
    assert.equal(result.needsBrowserConsent, false);
    assert.equal(result.needsToken, false);
    assert.match(result.message, /granted/);
    assert.match(String(result.checkedAt), /^\d{4}-\d{2}-\d{2}T.*Z$/, 'checkedAt must be an ISO timestamp');
  });
});

test('a 401 GatedRepo without any HF token reports gated and names both manual steps (consent click and token)', async () => {
  await withMockedFetch(async () => fakeResponse(401, { 'x-error-code': 'GatedRepo', 'x-error-message': 'Access to this repository is restricted' }), async (requests) => {
    const result = await checkLtx25HuggingFaceAccess({ timeoutMs: 1000 });
    assert.equal(requests[0].options.headers.Authorization, undefined, 'no token may be sent when none is configured');
    assert.equal(result.status, 'gated');
    assert.equal(result.needsBrowserConsent, true, 'the browser consent click is still outstanding');
    assert.equal(result.needsToken, true, 'a token is also still needed');
    assert.match(result.message, /Agree and Access/);
    assert.match(result.message, /https:\/\/huggingface\.co\/Lightricks\/LTX-2\.5/);
    assert.match(result.message, /https:\/\/huggingface\.co\/settings\/tokens/);
    assert.match(result.message, /HF_TOKEN/);
    assert.ok(!/\bhf_[A-Za-z0-9]{10,}/.test(result.message), 'the message must never contain a token value');
  });
});

test('a 401 GatedRepo with a configured token reports gated (needsToken) and never echoes the token', async () => {
  const secret = 'hf_ltx25_access_probe_must_not_leak';
  await withMockedFetch(async () => fakeResponse(401, { 'x-error-code': 'GatedRepo' }), async (requests) => {
    const result = await checkLtx25HuggingFaceAccess({ timeoutMs: 1000 });
    assert.equal(new URL(requests[0].url).hostname, 'huggingface.co', 'credentials may only go to huggingface.co itself');
    assert.equal(requests[0].options.headers.Authorization, `Bearer ${secret}`, 'the token is attached exactly like the downloader does');
    assert.equal(result.status, 'gated');
    assert.equal(result.needsToken, true, 'the configured token was refused: the consent click for its account is missing');
    assert.equal(result.needsBrowserConsent, true);
    assert.match(result.message, /token is configured/);
    assert.match(result.message, /Agree and Access/);
    assert.ok(!JSON.stringify(result).includes(secret), 'the status object must never contain the token');
  }, { HF_TOKEN: secret });
});

test('a refused authentication without the GatedRepo code reports no-access-token only when no token exists', async () => {
  await withMockedFetch(async () => fakeResponse(403), async () => {
    const result = await checkLtx25HuggingFaceAccess({ timeoutMs: 1000 });
    assert.equal(result.status, 'no-access-token');
    assert.equal(result.needsToken, true);
    assert.match(result.message, /HF_TOKEN/);
  });
});

test('the probe never throws: network failure and timeout report unreachable, odd answers report unknown', async () => {
  await withMockedFetch(async () => { throw new TypeError('fetch failed'); }, async () => {
    const result = await checkLtx25HuggingFaceAccess({ timeoutMs: 1000 });
    assert.equal(result.status, 'unreachable');
    assert.equal(result.needsBrowserConsent, false);
    assert.equal(result.needsToken, false);
    assert.match(result.message, /could not be reached/);
    assert.match(String(result.checkedAt), /^\d{4}-\d{2}-\d{2}T.*Z$/);
  });
  await withMockedFetch(async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); }, async () => {
    const result = await checkLtx25HuggingFaceAccess({ timeoutMs: 1000 });
    assert.equal(result.status, 'unreachable', 'a bounded timeout must be reported as unreachable, not an error');
  });
  await withMockedFetch(async () => fakeResponse(500), async () => {
    const result = await checkLtx25HuggingFaceAccess({ timeoutMs: 1000 });
    assert.equal(result.status, 'unknown');
    assert.match(result.message, /500/);
  });
});

test('a server that rejects HEAD falls back to a single-byte ranged GET whose body is cancelled immediately', async () => {
  let calls = 0;
  await withMockedFetch(async () => (++calls === 1 ? fakeResponse(405) : fakeResponse(200)), async (requests, responses) => {
    const result = await checkLtx25HuggingFaceAccess({ timeoutMs: 1000 });
    assert.equal(requests.length, 2);
    assert.equal(requests[0].options.method, 'HEAD');
    assert.equal(requests[1].options.method, 'GET');
    assert.equal(requests[1].options.headers.Range, 'bytes=0-0', 'the fallback may request at most one byte');
    assert.equal(requests[1].options.redirect, 'manual');
    assert.equal(responses[0].body.cancelled, true, 'the discarded HEAD response body must be cancelled');
    assert.equal(result.status, 'accessible', 'the 200 answer from the fallback GET means access is granted');
    assert.equal(result.needsBrowserConsent, false);
    assert.equal(result.needsToken, false);
  });
});