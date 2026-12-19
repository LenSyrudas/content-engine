import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createLocalComfyManager } from '../server/local-comfy.mjs';

const root = path.resolve(import.meta.dirname, '..');
const dataRoot = await mkdtemp(path.join(root, 'productions', 'Wan-sequence-'));
const job = path.join(dataRoot, 'project');
await mkdir(job);
const runtime = createLocalComfyManager({ engineRoot: root, dataRoot });
await runtime.initialize();
const prompt = process.argv[2] || 'A young woman in a yellow rain jacket walks cautiously along a wet wooden dock toward the edge of a blue mountain lake. She slips off the edge, falls sideways into the lake and hits the water with a splash.';
const duration = Number(process.argv[3] || 10);
const opening = process.argv[8];
if (opening) {
  await mkdir(path.join(job, 'inputs'));
  await copyFile(opening, path.join(job, 'inputs', 'opening.png'));
}
const spec = { prompt, duration, quality: process.argv[6] || 'draft', videoMode: 'ai-video', videoProvider: 'comfy',
  assetFiles: opening ? { opening: 'opening.png' } : {},
  videoModel: 'wan22', aspectRatio: '16:9', referenceStrength: 1, subjectAnchorStrength: 0,
  wanWriter: process.argv[4] || '',
  autoRetake: true, visionModel: process.argv[5] || '',
  continuityBible: process.argv[7] || (process.argv[2] ? '' : 'One adult woman with a dark ponytail, yellow raincoat, blue jeans. Wooden dock on the left, lake to the right, pine forest backdrop, golden sunrise. Side view.') };
await writeFile(path.join(job, 'spec.json'), JSON.stringify(spec));
console.log(dataRoot);
try {
  for (const phase of ['--plan', '--render']) {
    if (phase === '--render') {
      const state = await runtime.start(undefined, 'wan22');
      assert.equal(state.runningBackend, 'cuda');
    }
    const child = spawn(path.join(root, '.runtime/python/python.exe'), ['content_engine_runner.py', job, phase], {
      cwd: root, stdio: 'inherit', env: { ...process.env, CONTENT_MACHINE_LLM_BASE_URL: '' },
    });
    const code = await new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
    if (code) throw new Error(runtime.state().logTail || `${phase} failed`);
    if (phase === '--plan' && opening) {
      const file = path.join(job, 'package.json');
      const storyboard = JSON.parse(await readFile(file));
      storyboard.shots[0].reference_asset = 'opening';
      await writeFile(file, JSON.stringify(storyboard, null, 2));
    }
  }
  const { media, package: plan } = JSON.parse(await readFile(path.join(job, 'result.json')));
  assert.equal(media.durationSeconds, duration);
  assert.equal(media.aiVideoShots.length, plan.shots.length);
  for (const [index, shot] of plan.shots.entries()) {
    const record = media.aiVideoShots[index];
    assert.equal(record.motionContextFrames, shot.continuity_mode === 'previous-only' ? 5 : 0);
    assert.equal(record.model, 'Wan 2.2 TI2V-5B');
    assert.ok(record.qualityReview.takes.length >= 1 && record.qualityReview.takes.length <= 2);
    if (spec.visionModel) assert.ok(record.qualityReview.takes[0].vision);
  }
  await copyFile(path.join(job, 'clean-master.mp4'), path.join(dataRoot, 'Sequence.mp4'));
  console.log(media.continuity, JSON.stringify(media.qualityReviews), dataRoot);
} finally { await runtime.stop(); }
