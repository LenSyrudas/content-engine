import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { outputFilesFromRecord, runKeyframeToShot, runSequence, runShot, shotTimeoutMs } from '../server/scene.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('shot timeouts scale with clip length and quality and can be overridden', () => {
  assert.equal(shotTimeoutMs({ seconds: 5 }, {}), 45 * 60 * 1000);
  assert.equal(shotTimeoutMs({ seconds: 10 }, {}), 60 * 60 * 1000);
  assert.equal(shotTimeoutMs({ seconds: 15 }, {}), 75 * 60 * 1000);
  assert.equal(shotTimeoutMs({ seconds: 5, quality: 'dfr' }, {}), 90 * 60 * 1000);
  assert.equal(shotTimeoutMs({ seconds: 5, quality: 'dfr48' }, {}), 120 * 60 * 1000);
  assert.equal(shotTimeoutMs({ seconds: 5 }, { CONTENT_ENGINE_SHOT_TIMEOUT_MINUTES: '150' }), 150 * 60 * 1000);
  assert.equal(shotTimeoutMs({ seconds: 5, timeoutMs: 1234 }, { CONTENT_ENGINE_SHOT_TIMEOUT_MINUTES: '150' }), 1234);
});

test('runSequence errors name the failing shot, mode and quality', async () => {
  const store = { packInstalled: async () => true };
  await assert.rejects(
    runSequence({ supervisor: {}, store, shots: [{ id: 'scene-01-est', mode: 'flf2v', prompt: 'x' }] }),
    /Shot 1\/1 "scene-01-est" \(flf2v\) failed: .*requires lastFramePrompt/,
  );
});

test('outputFilesFromRecord extracts engine outputs from history records', () => {
  const files = outputFilesFromRecord({ outputs: { '10': { images: [{ filename: 'a.png', subfolder: 'v4', type: 'output' }] }, '32': { images: [{ filename: 'b.mp4', subfolder: '', type: 'output' }], animated: true } } });
  assert.deepEqual(files, [
    { filename: 'a.png', subfolder: 'v4', type: 'output' },
    { filename: 'b.mp4', subfolder: '', type: 'output' },
  ]);
});

async function createFakeEngine(t) {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-scene-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const inputDir = path.join(temporary, 'input');
  const outputDir = path.join(temporary, 'output');
  await mkdir(path.join(outputDir, 'v4'), { recursive: true });
  await writeFile(path.join(outputDir, 'v4', 'keyframe_00001_.png'), 'PNG-KEYFRAME');
  const calls = [];
  let videoCounter = 0;
  const supervisor = {
    start: async () => ({ running: true, inputDir, outputDir }),
    state: () => ({ running: true, inputDir, outputDir, python: 'python' }),
    runPrompt: async (graph) => {
      const inputImages = Object.values(graph).filter((node) => node.class_type === 'LoadImage').map((node) => node.inputs.image);
      for (const name of inputImages) assert.ok(existsSync(path.join(inputDir, name)), `input image ${name} must be copied into the engine input folder`);
      calls.push({ graph, inputImages });
      if (graph['10']?.class_type === 'SaveImage') {
        return { promptId: `key-${calls.length}`, record: { outputs: { '10': { images: [{ filename: 'keyframe_00001_.png', subfolder: 'v4', type: 'output' }] } } } };
      }
      videoCounter += 1;
      const outputId = Object.keys(graph).find((key) => graph[key].class_type === 'SaveVideo') || '29';
      const kind = graph['18']?.class_type === 'LTXVAddGeneratedKeyframes' ? 'dfr'
        : graph['11']?.class_type === 'LTXVAddGuide' ? 'flf'
          : graph['8']?.class_type === 'LoadImage' ? 'i2v' : 't2v';
      const filename = `${kind}_0000${videoCounter}_.mp4`;
      await writeFile(path.join(outputDir, 'v4', filename), `VIDEO:${filename}`);
      return { promptId: `${kind}-${videoCounter}`, record: { outputs: { [outputId]: { images: [{ filename, subfolder: 'v4', type: 'output' }] } } } };
    },
  };
  let extractorCounter = 0;
  const lastFrameExtractor = async (videoPath, outputPath) => {
    extractorCounter += 1;
    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `LAST-FRAME:${path.basename(videoPath)}`);
    return outputPath;
  };
  return { temporary, inputDir, outputDir, supervisor, calls, lastFrameExtractor };
}

test('runKeyframeToShot chains a Z-Image keyframe into an LTX-2.5 image-to-video shot', async (t) => {
  const { supervisor, lastFrameExtractor } = await createFakeEngine(t);
  const store = { packInstalled: async () => true };
  const stages = [];
  const result = await runKeyframeToShot({
    supervisor, store, lastFrameExtractor,
    keyframe: { prompt: 'A stormy lighthouse at dusk', width: 1024, height: 576, seed: 3, filenamePrefix: 'v4/keyframe' },
    shot: { prompt: 'The lighthouse beam sweeps through rain', seconds: 5, seed: 3, filenamePrefix: 'v4/shot' },
    onStage: (event) => stages.push(event.stage),
  });
  assert.deepEqual(stages, ['keyframe', 'shot']);
  assert.ok(result.keyframe.promptId.startsWith('key-'));
  assert.equal(await readFile(result.keyframe.path, 'utf8'), 'PNG-KEYFRAME');
  assert.ok(result.shot.promptId.startsWith('i2v-'));
  assert.equal(result.shot.files[0].filename, 'i2v_00001_.mp4');
  assert.equal(result.shot.frames, 121);
  assert.equal(result.shot.width, 1280);
  assert.equal(result.shot.height, 704);
  assert.equal(await readFile(result.finalFramePath, 'utf8'), 'LAST-FRAME:i2v_00001_.mp4');
});

test('runKeyframeToShot refuses to run without the required model packs', async () => {
  const supervisor = { start: async () => ({}) };
  await assert.rejects(runKeyframeToShot({ supervisor, store: { packInstalled: async () => false }, keyframe: { prompt: 'x' }, shot: { prompt: 'x' } }), /Install the z-image-turbo model pack first/);
});

test('runShot supports FLF2V with two keyframes and multiple takes', async (t) => {
  const { supervisor, inputDir, lastFrameExtractor } = await createFakeEngine(t);
  const store = { packInstalled: async () => true };
  const result = await runShot({
    supervisor, store, lastFrameExtractor,
    shot: { id: 'flf', mode: 'flf2v', prompt: 'Keeper raises the lantern', firstFramePrompt: 'Keeper standing at the window', lastFramePrompt: 'Keeper raising lantern high', seconds: 5, seed: 10, takes: 2, width: 1024, height: 576 },
  });
  assert.equal(result.mode, 'flf2v');
  assert.equal(result.takes.length, 2);
  assert.deepEqual(result.takes.map((take) => take.seed), [10, 7929]);
  assert.ok(result.takes.every((take) => take.files[0].filename.startsWith('flf_')));
  assert.ok(result.takes.every((take) => take.lastFramePath.includes('flf-take')));
  assert.equal(result.width, 1024);
  assert.equal(result.height, 576);
  assert.ok(result.keyframes.firstPath && result.keyframes.lastPath);
  assert.equal(existsSync(inputDir), true);
});

test('runSequence chains continuous shots through the previous final frame (FLF2V when lastFramePrompt is set)', async (t) => {
  const { supervisor, inputDir, outputDir, calls, lastFrameExtractor } = await createFakeEngine(t);
  const store = { packInstalled: async () => true };
  const result = await runSequence({
    supervisor, store, lastFrameExtractor,
    shots: [
      { id: 'one', mode: 'i2v', keyframePrompt: 'Lighthouse exterior', prompt: 'The lighthouse beam sweeps through rain', seed: 1 },
      { id: 'two', mode: 'continuous', lastFramePrompt: 'The keeper opens the lantern room door, same lighting', prompt: 'The keeper climbs into the lantern room', seed: 2 },
    ],
  });
  assert.equal(result.shots.length, 2);
  assert.equal(result.shots[0].mode, 'i2v');
  assert.equal(result.shots[1].mode, 'continuous');
  assert.equal(result.shots[0].videoPath, path.join(outputDir, 'v4', 'i2v_00001_.mp4'));
  // Calls: keyframe shot1, i2v shot1, last-keyframe shot2, flf2v shot2.
  assert.equal(calls.length, 4);
  const flfCall = calls[3];
  assert.equal(flfCall.graph['11'].class_type, 'LTXVAddGuide');
  assert.equal(flfCall.inputImages.length, 2);
  const [firstInput, lastInput] = flfCall.inputImages;
  assert.equal(await readFile(path.join(inputDir, firstInput), 'utf8'), 'LAST-FRAME:i2v_00001_.mp4', 'first frame of the continuous shot must be the previous shot final frame');
  assert.equal(await readFile(path.join(inputDir, lastInput), 'utf8'), 'PNG-KEYFRAME', 'last frame of the continuous shot comes from the Z-Image keyframe');
  assert.equal(result.finalFramePath, result.shots[1].finalFramePath);
});

test('runShot rejects invalid mode requirements', async () => {
  const store = { packInstalled: async () => true };
  await assert.rejects(runShot({ supervisor: {}, store, shot: { mode: 'flf2v', prompt: 'x' } }), /requires lastFramePrompt/);
  await assert.rejects(runShot({ supervisor: {}, store, shot: { mode: 'continuous', prompt: 'x' } }), /requires the previous shot final frame/);
});

test('runShot renders DFR high-quality graphs (24 fps and 48 fps temporal) and requires the refine pack', async (t) => {
  const { supervisor, calls, lastFrameExtractor } = await createFakeEngine(t);
  let refineInstalled = false;
  const store = { packInstalled: async (id) => (id === 'ltx-2.5-refine' ? refineInstalled : true) };
  await assert.rejects(runShot({ supervisor, store, shot: { id: 'd', mode: 'i2v', quality: 'dfr', prompt: 'The keeper opens the door', seconds: 5 } }), /ltx-2\.5-refine DFR quality pack/);
  await assert.rejects(runShot({ supervisor, store, shot: { id: 'd', mode: 'flf2v', quality: 'dfr', prompt: 'x', lastFramePrompt: 'y' } }), /only supported for i2v/);
  refineInstalled = true;

  const dfr48 = await runShot({ supervisor, store, lastFrameExtractor, shot: { id: 'd48', mode: 'i2v', quality: 'dfr48', prompt: 'The keeper opens the door', keyframePrompt: 'Keeper at the door', seconds: 5, seed: 4 } });
  assert.equal(dfr48.quality, 'dfr48');
  assert.equal(dfr48.fps, 48);
  assert.equal(dfr48.frames, 241);
  assert.ok(dfr48.files[0].filename.startsWith('dfr_'));
  const temporalCall = calls.filter((call) => call.graph['93']?.class_type === 'SaveVideo').at(-1);
  assert.equal(temporalCall.graph['43'].class_type, 'LTXVGeneratedKeyframesToGuides');
  assert.equal(temporalCall.graph['44'].class_type, 'LTXVAddGeneratedKeyframes');
  assert.equal(temporalCall.graph['90'].class_type, 'VAEDecodeTiled');
  assert.deepEqual(temporalCall.graph['90'].inputs.samples, ['55', 2]);

  const dfr24 = await runShot({ supervisor, store, lastFrameExtractor, shot: { id: 'd24', mode: 'i2v', quality: 'dfr', prompt: 'The beam sweeps past', seconds: 5, seed: 5 } });
  assert.equal(dfr24.quality, 'dfr');
  assert.equal(dfr24.fps, 24);
  assert.equal(dfr24.frames, 121);
  const spatialCall = calls.filter((call) => call.graph['93']?.class_type === 'SaveVideo').at(-1);
  assert.equal(spatialCall.graph['41'], undefined, 'stage 3 is pruned when temporal upscale is off');
  assert.deepEqual(spatialCall.graph['90'].inputs.samples, ['40', 2]);
});

test('runSequence resume reuses rendered shots and continues from the stored final frame', async (t) => {
  const context = await createFakeEngine(t);
  const store = { packInstalled: async () => true };
  const shots = [
    { id: 'one', mode: 'i2v', keyframePrompt: 'Lighthouse exterior', prompt: 'The beam sweeps through rain', seed: 1 },
    { id: 'two', mode: 'continuous', prompt: 'The keeper climbs the stairs', seed: 2 },
  ];
  const first = await runSequence({ supervisor: context.supervisor, store, shots, lastFrameExtractor: context.lastFrameExtractor });
  assert.equal(first.shots.length, 2);
  assert.equal(context.calls.length, 3, 'keyframe + I2V for shot one, continuous I2V for shot two');
  assert.equal(typeof first.shots[0].signature, 'string');

  const existing = Object.fromEntries(first.shots.map((shot) => [shot.id, shot]));
  const resumed = await runSequence({ supervisor: context.supervisor, store, shots, existing, lastFrameExtractor: context.lastFrameExtractor });
  assert.equal(context.calls.length, 3, 'fully rendered project reuses every shot without touching the engine');
  assert.deepEqual(resumed.shots.map((shot) => shot.reused), [true, true]);

  const events = [];
  const partial = await runSequence({ supervisor: context.supervisor, store, shots, existing: { one: first.shots[0] }, lastFrameExtractor: context.lastFrameExtractor, onShot: (event) => events.push({ id: event.result.id, reused: event.reused }) });
  assert.equal(context.calls.length, 4, 'only the missing continuous shot is rendered');
  assert.equal(partial.shots[0].reused, true);
  assert.equal(partial.shots[1].reused, undefined);
  assert.deepEqual(events, [{ id: 'one', reused: true }, { id: 'two', reused: false }]);
  const [inputName] = context.calls[3].inputImages;
  assert.equal(await readFile(path.join(context.inputDir, inputName), 'utf8'), 'LAST-FRAME:i2v_00001_.mp4', 'resumed continuous shot starts from the stored final frame');

  const before = context.calls.length;
  await runSequence({ supervisor: context.supervisor, store, shots: shots.map((shot) => (shot.id === 'one' ? { ...shot, prompt: 'changed prompt' } : shot)), existing, lastFrameExtractor: context.lastFrameExtractor });
  assert.equal(context.calls.length, before + 3, 'changing shot one re-renders it and the continuous shot that depends on it');
});
