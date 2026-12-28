import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { outputFilesFromRecord, runKeyframeToShot } from '../server/scene.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('outputFilesFromRecord extracts engine outputs from history records', () => {
  const files = outputFilesFromRecord({ outputs: { '10': { images: [{ filename: 'a.png', subfolder: 'v4', type: 'output' }] }, '32': { images: [{ filename: 'b.mp4', subfolder: '', type: 'output' }], animated: true } } });
  assert.deepEqual(files, [
    { filename: 'a.png', subfolder: 'v4', type: 'output' },
    { filename: 'b.mp4', subfolder: '', type: 'output' },
  ]);
});

test('runKeyframeToShot chains a Z-Image keyframe into an LTX-2.5 image-to-video shot', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-scene-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const inputDir = path.join(temporary, 'input');
  const outputDir = path.join(temporary, 'output');
  await mkdir(path.join(outputDir, 'v4'), { recursive: true });
  await writeFile(path.join(outputDir, 'v4', 'keyframe_00001_.png'), 'PNG-KEYFRAME');
  let started = 0;
  let uploadedImageName = null;
  const supervisor = {
    start: async () => { started += 1; return { running: true, inputDir, outputDir }; },
    state: () => ({ running: started > 0, inputDir, outputDir }),
    runPrompt: async (graph) => {
      if (graph['10']?.class_type === 'SaveImage') {
        return { promptId: 'key-1', record: { outputs: { '10': { images: [{ filename: 'keyframe_00001_.png', subfolder: 'v4', type: 'output' }] } } } };
      }
      uploadedImageName = graph['8'].inputs.image;
      assert.equal(graph['8'].class_type, 'LoadImage');
      assert.ok(existsSync(path.join(inputDir, uploadedImageName)), 'the keyframe must be copied into the engine input folder');
      return { promptId: 'shot-1', record: { outputs: { '32': { images: [{ filename: 'shot_00001_.mp4', subfolder: 'v4', type: 'output' }] } } } };
    },
  };
  const store = { packInstalled: async () => true };
  const stages = [];
  const result = await runKeyframeToShot({
    supervisor, store,
    keyframe: { prompt: 'A stormy lighthouse at dusk', width: 1024, height: 576, seed: 3, filenamePrefix: 'v4/keyframe' },
    shot: { prompt: 'The lighthouse beam sweeps through rain', seconds: 5, seed: 3, filenamePrefix: 'v4/shot' },
    onStage: (event) => stages.push(event.stage),
  });
  assert.equal(started, 1);
  assert.deepEqual(stages, ['keyframe', 'shot']);
  assert.equal(result.keyframe.promptId, 'key-1');
  assert.equal(await readFile(result.keyframe.path, 'utf8'), 'PNG-KEYFRAME');
  assert.ok(uploadedImageName && /\.png$/.test(uploadedImageName));
  assert.equal(result.shot.promptId, 'shot-1');
  assert.equal(result.shot.files[0].filename, 'shot_00001_.mp4');
  assert.equal(result.shot.frames, 121);
  assert.equal(result.shot.width, 1280);
  assert.equal(result.shot.height, 704);
  assert.equal(await readFile(path.join(inputDir, uploadedImageName), 'utf8'), 'PNG-KEYFRAME');
});

test('runKeyframeToShot refuses to run without the required model packs', async () => {
  const supervisor = { start: async () => ({}) };
  await assert.rejects(runKeyframeToShot({ supervisor, store: { packInstalled: async () => false }, keyframe: { prompt: 'x' }, shot: { prompt: 'x' } }), /Install the z-image-turbo model pack first/);
});
