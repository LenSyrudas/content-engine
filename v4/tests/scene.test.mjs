import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { outputFilesFromRecord, runKeyframeToShot, runSequence, runShot } from '../server/scene.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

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
    state: () => ({ running: true, inputDir, outputDir }),
    runPrompt: async (graph) => {
      const inputImages = Object.values(graph).filter((node) => node.class_type === 'LoadImage').map((node) => node.inputs.image);
      for (const name of inputImages) assert.ok(existsSync(path.join(inputDir, name)), `input image ${name} must be copied into the engine input folder`);
      calls.push({ graph, inputImages });
      if (graph['10']?.class_type === 'SaveImage') {
        return { promptId: `key-${calls.length}`, record: { outputs: { '10': { images: [{ filename: 'keyframe_00001_.png', subfolder: 'v4', type: 'output' }] } } } };
      }
      videoCounter += 1;
      const kind = graph['11']?.class_type === 'LTXVAddGuide' ? 'flf' : graph['8']?.class_type === 'LoadImage' ? 'i2v' : 't2v';
      return { promptId: `${kind}-${videoCounter}`, record: { outputs: { [graph['25'] ? '25' : graph['32'] ? '32' : '29']: { images: [{ filename: `${kind}_0000${videoCounter}_.mp4`, subfolder: 'v4', type: 'output' }] } } } };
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
