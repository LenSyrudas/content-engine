import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { createWriterRuntime, extractZip, WRITER_GGUF_PATH, WRITER_SERVER_FILE } from '../server/writer-runtime.mjs';
import { createWriterService, createMockWriterLLM } from '../server/screenplay.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.content || '', 'utf8');
    const stored = Boolean(entry.store);
    const compressed = stored ? data : deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6);
    local.writeUInt16LE(stored ? 0 : 8, 8); local.writeUInt32LE(0, 14);
    local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(stored ? 0 : 8, 10); central.writeUInt32LE(0, 16);
    central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, name, compressed);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

function fakeChild({ exitImmediately = false } = {}) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.pid = 4242;
  proc.exitCode = null;
  proc.kill = () => { if (proc.exitCode === null) { proc.exitCode = 0; proc.emit('exit', 0, null); } };
  if (exitImmediately) {
    setImmediate(() => { proc.exitCode = 1; proc.emit('exit', 1, null); });
  }
  return proc;
}

test('extractZip unpacks nested files and rejects path traversal', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-zip-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const zipPath = path.join(temporary, 'sample.zip');
  await writeFile(zipPath, buildZip([
    { name: 'top.txt', content: 'hello zip' },
    { name: 'nested/stored.bin', content: 'stored-data', store: true },
  ]));
  const count = await extractZip(zipPath, path.join(temporary, 'out'));
  assert.equal(count, 2);
  assert.equal(await readFile(path.join(temporary, 'out', 'top.txt'), 'utf8'), 'hello zip');
  assert.equal(await readFile(path.join(temporary, 'out', 'nested', 'stored.bin'), 'utf8'), 'stored-data');
  const evil = path.join(temporary, 'evil.zip');
  await writeFile(evil, buildZip([{ name: '../escape.txt', content: 'no' }]));
  await assert.rejects(() => extractZip(evil, path.join(temporary, 'evil-out')), /Unsafe path/);
});

test('bundled writer runtime extracts, starts llama-server on loopback, and stops cleanly', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-writer-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const modelRoot = path.join(temporary, 'models');
  const archive = path.join(modelRoot, 'writer', 'llama.zip');
  const gguf = path.join(modelRoot, WRITER_GGUF_PATH);
  await mkdir(path.dirname(archive), { recursive: true });
  await writeFile(archive, 'zip-bytes');
  await writeFile(gguf, 'gguf-bytes');
  const extractDir = path.join(modelRoot, 'writer', 'llama');
  const spawns = [];
  let healthCalls = 0;
  let children = [];
  const runtime = createWriterRuntime({
    dataRoot: temporary, modelRoot,
    archivePath: archive, ggufPath: gguf, extractDir,
    store: { packInstalled: async (id) => id === 'writer-qwen3-8b' },
    extractImpl: async (_zip, destination) => {
      await mkdir(destination, { recursive: true });
      await writeFile(path.join(destination, WRITER_SERVER_FILE), 'MZ');
      await writeFile(path.join(destination, 'ggml.dll'), 'dll');
    },
    spawnImpl: (exe, args, options) => {
      const proc = fakeChild();
      children.push(proc);
      spawns.push({ exe, args, options });
      return proc;
    },
    fetchImpl: async (url) => {
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/health$/);
      healthCalls += 1;
      return { ok: healthCalls >= 2 };
    },
    healthIntervalMs: 5, idleStopMs: 40, startupTimeoutMs: 2000,
  });
  assert.equal(await runtime.installed(), true);
  const started = await runtime.ensureStarted();
  assert.match(started.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(started.model, 'qwen3-8b');
  assert.equal(started.provider, 'llama.cpp');
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].exe, path.join(extractDir, WRITER_SERVER_FILE));
  assert.equal(spawns[0].options.windowsHide, true);
  const args = spawns[0].args;
  assert.equal(args[args.indexOf('-m') + 1], gguf);
  assert.equal(args[args.indexOf('--host') + 1], '127.0.0.1');
  assert.equal(args[args.indexOf('--port') + 1], String(started.port));
  assert.equal(args[args.indexOf('-c') + 1], '8192');
  assert.equal(args[args.indexOf('-ngl') + 1], '99');
  assert.equal(args[args.indexOf('--reasoning-budget') + 1], '0');
  assert.ok(args.includes('--no-webui'));
  assert.equal(await readFile(path.join(extractDir, 'ggml.dll'), 'utf8'), 'dll');
  assert.equal(runtime.state().running, true);
  assert.equal(runtime.state().baseUrl, started.baseUrl);

  const again = await runtime.ensureStarted();
  assert.equal(again.baseUrl, started.baseUrl);
  assert.equal(spawns.length, 1, 'a running writer server is reused');
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(runtime.state().running, true, 'ensureStarted must not arm an idle timer during a long screenplay');
  runtime.scheduleStop(30);
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(runtime.state().running, false, 'scheduleStop stops the idle server');
  assert.equal(children[0].exitCode, 0);
  assert.equal((await runtime.stop()).stopped, false);
});

test('bundled writer runtime falls back to CPU layers when the GPU launch exits early', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-writer-cpu-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const modelRoot = path.join(temporary, 'models');
  const archive = path.join(modelRoot, 'writer', 'llama.zip');
  const gguf = path.join(modelRoot, WRITER_GGUF_PATH);
  await mkdir(path.dirname(archive), { recursive: true });
  await writeFile(archive, 'zip-bytes');
  await writeFile(gguf, 'gguf-bytes');
  const extractDir = path.join(modelRoot, 'writer', 'llama');
  const spawns = [];
  let healthy = false;
  const runtime = createWriterRuntime({
    dataRoot: temporary, modelRoot, archivePath: archive, ggufPath: gguf, extractDir,
    store: { packInstalled: async () => true },
    extractImpl: async (_zip, destination) => {
      await mkdir(destination, { recursive: true });
      await writeFile(path.join(destination, WRITER_SERVER_FILE), 'MZ');
    },
    spawnImpl: (exe, args) => {
      spawns.push({ exe, args });
      if (spawns.length === 1) return fakeChild({ exitImmediately: true });
      return fakeChild();
    },
    fetchImpl: async () => ({ ok: healthy }),
    healthIntervalMs: 5, startupTimeoutMs: 1000, idleStopMs: 60000,
  });
  setTimeout(() => { healthy = true; }, 20);
  const started = await runtime.ensureStarted();
  assert.match(started.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(spawns.length, 2);
  assert.equal(spawns[0].args[spawns[0].args.indexOf('-ngl') + 1], '99');
  assert.equal(spawns[1].args[spawns[1].args.indexOf('-ngl') + 1], '0');
  await runtime.stop();
});

test('bundled writer runtime reports missing files and startup failures', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-writer-missing-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const runtime = createWriterRuntime({ dataRoot: temporary, modelRoot: path.join(temporary, 'models') });
  assert.equal(await runtime.installed(), false);
  await assert.rejects(() => runtime.ensureStarted(), /archive is missing/);

  const modelRoot = path.join(temporary, 'models');
  const archive = path.join(modelRoot, 'writer', 'llama.zip');
  const gguf = path.join(modelRoot, WRITER_GGUF_PATH);
  await mkdir(path.dirname(archive), { recursive: true });
  await writeFile(archive, 'x'); await writeFile(gguf, 'y');
  const failing = createWriterRuntime({
    dataRoot: temporary, modelRoot, archivePath: archive, ggufPath: gguf, extractDir: path.join(modelRoot, 'ex'),
    store: { packInstalled: async () => true },
    extractImpl: async (_zip, dest) => { await mkdir(dest, { recursive: true }); await writeFile(path.join(dest, WRITER_SERVER_FILE), 'MZ'); },
    spawnImpl: () => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter(); proc.exitCode = null;
      proc.kill = () => {};
      setImmediate(() => { proc.exitCode = 3; proc.emit('exit', 3, null); });
      return proc;
    },
    fetchImpl: async () => { throw new Error('refused'); },
    healthIntervalMs: 5, startupTimeoutMs: 1000,
  });
  await assert.rejects(() => failing.ensureStarted(), /failed to start/);
});

test('writer service prefers the bundled runtime and routes generations through it', async (t) => {
  const calls = [];
  const managedWriter = {
    model: 'qwen3-8b',
    installed: async () => true,
    state: () => ({ running: false, model: 'qwen3-8b', baseUrl: null }),
    ensureStarted: async ({ onStage } = {}) => {
      calls.push('start');
      onStage?.({ stage: 'writer:load', percent: 1, message: 'loading' });
      return { baseUrl: 'http://127.0.0.1:9999', model: 'qwen3-8b' };
    },
    scheduleStop: () => calls.push('schedule'),
    stop: async () => { calls.push('stop'); return { stopped: true }; },
  };
  const mock = createMockWriterLLM();
  const fetchImpl = async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:9999/v1/chat/completions');
    const body = JSON.parse(init.body);
    const content = await mock.complete(body.messages[0].content, body.messages[1].content);
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) };
  };
  const service = createWriterService({ env: {}, managedWriter, fetchImpl });
  const status = await service.status();
  assert.equal(status.available, true);
  assert.equal(status.managed, true);
  assert.equal(status.provider, 'llama.cpp');
  assert.equal(status.model, 'qwen3-8b');
  assert.equal(calls.length, 0, 'status must not start the model');

  const stages = [];
  const result = await service.generate({ brief: 'A storm traps a keeper.', title: 'Bundled', shotCount: 2, secondsPerShot: 5, critiqueRounds: 0, onStage: (event) => stages.push(event.stage) });
  assert.equal(result.screenplay.title, 'Bundled');
  assert.equal(result.screenplay.scenes.length, 2);
  assert.equal(result.screenplay.writer.provider, 'llama.cpp');
  assert.equal(result.spec.shots.length, 2);
  assert.ok(calls.includes('start'));
  assert.ok(calls.includes('schedule'));
  assert.ok(stages.includes('writer:load'));
  await service.stop();
  assert.ok(calls.includes('stop'));
});

test('writer service prefers an explicit endpoint over the bundled runtime', async () => {
  let managedChecked = false;
  const service = createWriterService({
    env: { CONTENT_ENGINE_WRITER_BASE_URL: 'http://127.0.0.1:11434' },
    managedWriter: { installed: async () => { managedChecked = true; return true; }, state: () => ({}) },
    fetchImpl: async (url) => {
      if (url === 'http://127.0.0.1:11434/api/tags') return { ok: true, json: async () => ({ models: [{ name: 'qwen3:8b' }] }) };
      return { ok: false, status: 404 };
    },
  });
  const status = await service.status();
  assert.equal(status.available, true);
  assert.equal(status.managed, false);
  assert.equal(status.provider, 'ollama');
  assert.equal(managedChecked, false);
});
