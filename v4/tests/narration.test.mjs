import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { KOKORO_VOICES, narrationModelPaths, synthesizeNarration } from '../server/narration.mjs';

function fakeProcess(onPayload) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    end(payload) {
      onPayload(payload, child);
    },
  };
  return child;
}

test('synthesizeNarration sends segments to the Kokoro worker with pack model paths', async () => {
  let seen = null;
  const result = await synthesizeNarration({
    python: 'C:/engine/python.exe', dataRoot: 'C:/data',
    store: { packInstalled: async (id) => id === 'kokoro-82m' },
    segments: [
      { id: 'shot-01', text: ' The light must not die. ', voice: 'cedar', speed: 1.05, output: 'C:/data/a.wav' },
      { id: 'shot-02', text: '   ', output: 'C:/data/b.wav' },
    ],
    spawnImpl: (_command, args) => fakeProcess((payload, child) => {
      seen = { args, payload: JSON.parse(payload) };
      process.nextTick(() => {
        child.stdout.emit('data', `${JSON.stringify({ segments: [{ id: 'shot-01', output: 'C:/data/a.wav', voice: 'am_michael', sampleRate: 24000, durationSeconds: 1.2, text: 'The light must not die.' }] })}\n`);
        child.emit('close', 0);
      });
    }),
  });
  assert.equal(KOKORO_VOICES.includes('marin'), true);
  assert.match(seen.args[0], /kokoro_speak\.py$/);
  assert.equal(seen.payload.model, narrationModelPaths('C:/data').model);
  assert.equal(seen.payload.voices, narrationModelPaths('C:/data').voices);
  assert.equal(seen.payload.segments.length, 1, 'empty narration segments are skipped');
  assert.deepEqual(seen.payload.segments[0], { id: 'shot-01', text: 'The light must not die.', voice: 'cedar', speed: 1.05, output: 'C:/data/a.wav' });
  assert.equal(result[0].durationSeconds, 1.2);
});

test('synthesizeNarration rejects when the pack is missing and surfaces worker errors', async () => {
  await assert.rejects(synthesizeNarration({
    python: 'python', dataRoot: 'C:/data', store: { packInstalled: async () => false },
    segments: [{ id: 'a', text: 'Hello', output: 'C:/a.wav' }],
  }), /Install the kokoro-82m model pack first/);
  assert.deepEqual(await synthesizeNarration({ python: 'python', dataRoot: 'C:/data', segments: [{ id: 'a', text: '  ', output: 'C:/a.wav' }] }), []);
  await assert.rejects(synthesizeNarration({
    python: 'python', dataRoot: 'C:/data', segments: [{ id: 'a', text: 'Hello', output: 'C:/a.wav' }],
    spawnImpl: () => fakeProcess((_payload, child) => {
      process.nextTick(() => {
        child.stderr.emit('data', 'Kokoro narration failed: Unsupported Kokoro voice: bogus');
        child.emit('close', 1);
      });
    }),
  }), /Kokoro narration failed \(exit 1\): Kokoro narration failed: Unsupported Kokoro voice: bogus/);
  await assert.rejects(synthesizeNarration({
    python: 'python', dataRoot: 'C:/data', segments: [{ id: 'a', text: 'Hello', output: 'C:/a.wav' }],
    spawnImpl: () => fakeProcess((_payload, child) => {
      process.nextTick(() => {
        child.stdout.emit('data', 'not json\n');
        child.emit('close', 0);
      });
    }),
  }), /unreadable result/);
});
