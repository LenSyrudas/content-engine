import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createModelStore, loadV4Manifest, validateV4Manifest } from '../server/model-store.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const PAYLOAD = Buffer.from('hello v4 model store payload');

async function withServer(handler, run) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run({ url, requests });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

function demoManifest(baseUrl, overrides = {}) {
  return {
    schema: 1,
    runtime: { id: 'test-runtime' },
    packs: {
      demo: {
        label: 'Demo pack', role: 'video', required: true, dependsOn: [], gated: false,
        license: { id: 'MIT', url: 'https://example.test/license', requireAcceptance: true },
        files: [{
          path: 'demo/model.bin', url: `${baseUrl}/file`, bytes: PAYLOAD.length, sha256: sha256(PAYLOAD),
        }],
        ...overrides,
      },
    },
  };
}

test('v4 models manifest is valid and contains the chosen realism stack', async () => {
  const manifest = await loadV4Manifest();
  assert.equal(validateV4Manifest(manifest), manifest);
  assert.equal(manifest.runtime.python, '3.12');
  assert.match(manifest.runtime.gpu, /RX 9070 XT/);
  assert.ok(manifest.runtime.wheels.some((wheel) => wheel.name === 'torch' && wheel.url.includes('torch-2.9.1%2Brocm7.2.1-cp312-cp312-win_amd64.whl')));
  assert.ok(manifest.runtime.wheels.some((wheel) => wheel.name === 'rocm_sdk_core'));
  assert.match(manifest.runtime.engine.version, /^0\.48\./);
  const ltx = manifest.packs['ltx-2.5'];
  assert.equal(ltx.gated, true);
  assert.equal(ltx.license.requireAcceptance, true);
  const ltxBytes = ltx.files.reduce((sum, file) => sum + file.bytes, 0);
  assert.ok(ltxBytes > 39e9 && ltxBytes < 40e9, `unexpected LTX-2.5 pack size ${ltxBytes}`);
  assert.ok(ltx.files.some((file) => file.path.includes('latent-spatial-upscaler')));
  assert.ok(manifest.packs['ltx-2.5-refine'].dependsOn.includes('ltx-2.5'));
  const zImage = manifest.packs['z-image-turbo'];
  assert.equal(zImage.license.id, 'Apache-2.0');
  assert.ok(zImage.files.some((file) => file.path === 'diffusion_models/z_image_turbo_int8_convrot.safetensors' && file.sha256));
  assert.equal(manifest.packs['ace-step-1.5'].license.id, 'MIT');
  assert.equal(manifest.packs['ace-step-1.5'].files.some((file) => file.sha256), true);
  const writer = manifest.packs['writer-qwen3-8b'];
  assert.equal(writer.role, 'writer');
  assert.equal(writer.gated, false);
  assert.equal(writer.license.id, 'Apache-2.0');
  const writerBytes = writer.files.reduce((sum, file) => sum + file.bytes, 0);
  assert.ok(writerBytes > 5e9 && writerBytes < 5.2e9, `unexpected writer pack size ${writerBytes}`);
  assert.ok(writer.files.every((file) => file.sha256));
  assert.ok(writer.files.some((file) => file.path.endsWith('Qwen3-8B-Q4_K_M.gguf')));
  assert.ok(writer.files.some((file) => file.path.includes('llama-') && file.path.includes('vulkan-x64.zip')));
});

test('licence acceptance gates install, then files download, verify and are not fetched twice', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-store-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  await withServer((req, res) => {
    if (req.url !== '/file') { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': PAYLOAD.length });
    res.end(PAYLOAD);
  }, async ({ url, requests }) => {
    const store = createModelStore({ dataRoot: temporary, manifest: demoManifest(url) });
    await assert.rejects(store.installPack('demo'), /Licence acceptance required/);
    await store.acceptLicense('demo');
    assert.equal(await store.isLicenseAccepted('demo'), true);
    const progress = [];
    const installed = await store.installPack('demo', { onProgress: (event) => progress.push(event) });
    assert.equal(installed.installed, true);
    assert.equal(installed.installedBytes, PAYLOAD.length);
    assert.equal(await readFile(store.fileTarget(manifestFile(store, 'demo')) , 'utf8'), PAYLOAD.toString());
    const [pack] = await store.listPacks();
    assert.equal(pack.installed, true);
    assert.equal(pack.files[0].verification, 'sha256');
    assert.ok(progress.some((event) => event.stage === 'done' && event.percent === 100));
    const verified = await store.verifyPack('demo');
    assert.equal(verified.ok, true);
    const requestsAfterFirstInstall = requests.length;
    assert.equal(requestsAfterFirstInstall, 1);
    await store.installPack('demo');
    assert.equal(requests.length, requestsAfterFirstInstall, 'already installed files must not be re-downloaded');
    const removed = await store.removePack('demo');
    assert.equal(removed.installed, false);
    assert.equal(existsSync(store.fileTarget(manifestFile(store, 'demo'))), false);
    // Licence acceptance survives removing files.
    assert.equal(await store.isLicenseAccepted('demo'), true);
  });
});

function manifestFile(store, packId) {
  return store.manifest.packs[packId].files[0];
}

test('gated HuggingFace-style 401 asks for a token and succeeds with the bearer token', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-gated-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  await withServer((req, res) => {
    if (req.headers.authorization !== 'Bearer hf_test') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Gated repository' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': PAYLOAD.length });
    res.end(PAYLOAD);
  }, async ({ url, requests }) => {
    const manifest = demoManifest(url, {
      gated: true,
      files: [{ path: 'gated/model.bin', url: `${url}/gated`, bytes: PAYLOAD.length, sha256: sha256(PAYLOAD) }],
    });
    const store = createModelStore({ dataRoot: temporary, manifest });
    await store.acceptLicense('demo');
    await assert.rejects(store.installPack('demo'), (error) => error.code === 'GATED_REPOSITORY' && error.httpStatus === 401 && /HuggingFace/.test(error.message));
    assert.equal(requests.length, 1);
    const installed = await store.installPack('demo', { token: 'hf_test' });
    assert.equal(installed.installed, true);
    assert.equal(requests.at(-1).headers.authorization, 'Bearer hf_test');
  });
});

test('partial downloads resume with an HTTP Range request', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-resume-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  await withServer((req, res) => {
    const range = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    if (range) {
      const start = Number(range[1]);
      const slice = PAYLOAD.subarray(start);
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes ${start}-${PAYLOAD.length - 1}/${PAYLOAD.length}`,
        'Content-Length': slice.length,
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, { 'Content-Length': PAYLOAD.length });
    res.end(PAYLOAD);
  }, async ({ url, requests }) => {
    const manifest = demoManifest(url, {
      license: { id: 'MIT', url: 'https://example.test', requireAcceptance: false },
    });
    const store = createModelStore({ dataRoot: temporary, manifest });
    const target = store.fileTarget(manifestFile(store, 'demo'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(`${target}.part`, PAYLOAD.subarray(0, 7));
    const installed = await store.installPack('demo');
    assert.equal(installed.installed, true);
    assert.equal(requests[0].headers.range, 'bytes=7-');
    assert.deepEqual(await readFile(target), PAYLOAD);
    const partRemoved = await stat(`${target}.part`).then(() => false, () => true);
    assert.equal(partRemoved, true);
  });
});

test('size and checksum mismatches are rejected and corrupted partial data is discarded', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-corrupt-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  await withServer((_req, res) => {
    res.writeHead(200, { 'Content-Length': PAYLOAD.length });
    res.end(PAYLOAD);
  }, async ({ url }) => {
    const wrongHash = '0'.repeat(64);
    const manifest = demoManifest(url, {
      license: { id: 'MIT', url: 'https://example.test', requireAcceptance: false },
      files: [{ path: 'corrupt/model.bin', url: `${url}/file`, bytes: PAYLOAD.length, sha256: wrongHash }],
    });
    const store = createModelStore({ dataRoot: temporary, manifest });
    const target = store.fileTarget(manifestFile(store, 'demo'));
    await assert.rejects(store.installPack('demo'), /Checksum mismatch/);
    assert.equal(existsSync(target), false);
    assert.equal(existsSync(`${target}.part`), false);

    const sizeManifest = demoManifest(url, {
      license: { id: 'MIT', url: 'https://example.test', requireAcceptance: false },
      files: [{ path: 'short/model.bin', url: `${url}/file`, bytes: PAYLOAD.length + 10, sha256: null }],
    });
    const sizeStore = createModelStore({ dataRoot: temporary, manifest: sizeManifest });
    await assert.rejects(sizeStore.installPack('demo'), /Size mismatch/);
  });
});

test('falls back to the Python downloader when Node fetch fails (Windows proxy/TLS)', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-fallback-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const manifest = demoManifest('https://example.test', {
    license: { id: 'MIT', url: 'https://example.test', requireAcceptance: false },
  });
  let fallbackCalls = 0;
  const store = createModelStore({
    dataRoot: temporary, manifest,
    fetchImpl: async () => { throw new TypeError('fetch failed'); },
    fallbackDownloader: async ({ part, onProgress }) => {
      fallbackCalls += 1;
      await mkdir(path.dirname(part), { recursive: true });
      await writeFile(part, PAYLOAD);
      onProgress?.(PAYLOAD.length);
    },
  });
  const installed = await store.installPack('demo');
  assert.equal(installed.installed, true);
  assert.equal(fallbackCalls, 1);
  assert.deepEqual(await readFile(store.fileTarget(manifestFile(store, 'demo'))), PAYLOAD);
});

test('dependent packs require their prerequisite pack first', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-deps-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  await withServer((_req, res) => { res.writeHead(200, { 'Content-Length': PAYLOAD.length }); res.end(PAYLOAD); }, async ({ url }) => {
    const base = demoManifest(url, { license: { id: 'MIT', url: 'https://example.test', requireAcceptance: false } });
    const manifest = {
      ...base,
      packs: {
        ...base.packs,
        refine: {
          label: 'Refine pack', role: 'video-refine', required: false, dependsOn: ['demo'], gated: false, license: { id: 'MIT', url: 'https://example.test', requireAcceptance: false },
          files: [{ path: 'refine/upscaler.bin', url: `${url}/file`, bytes: PAYLOAD.length, sha256: sha256(PAYLOAD) }],
        },
      },
    };
    const store = createModelStore({ dataRoot: temporary, manifest });
    await assert.rejects(store.installPack('refine'), /depends on demo/);
    await store.installPack('demo');
    const edited = await store.installPack('refine');
    assert.equal(edited.installed, true);
  });
});
