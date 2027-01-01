import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { runFilm, buildMusicTags } from '../server/film.mjs';
import { findFfmpeg } from '../server/media.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ffmpeg = findFfmpeg();

function run(args) {
  const result = spawnSync(ffmpeg, args, { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(`ffmpeg fixture failed: ${result.stderr.slice(-500)}`);
}

test('buildMusicTags describes the score mood from the film spec', () => {
  const tags = buildMusicTags({ style: 'Neutral', shots: [{ musicMood: 'sparse atmospheric opening' }, { musicMood: 'low sustained tension' }, { musicMood: 'low sustained tension' }] });
  assert.equal(tags, 'Cinematic film score, instrumental, no vocals, no lyrics, sparse atmospheric opening, low sustained tension');
  assert.match(buildMusicTags({ shots: [] }), /restrained cinematic mood/);
});

test('runFilm produces a finished film project end-to-end (shots, score, narration, mix, web + ProRes masters)', async (t) => {
  if (!ffmpeg) { t.skip('FFmpeg is not available'); return; }
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-film-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const fixtures = path.join(temporary, 'fixtures');
  const inputDir = path.join(temporary, 'engine-input');
  const outputDir = path.join(temporary, 'engine-output');
  await mkdir(fixtures, { recursive: true });
  await mkdir(path.join(outputDir, 'v4'), { recursive: true });

  const keyframe = path.join(fixtures, 'keyframe.png');
  const clip = path.join(fixtures, 'clip.mp4');
  const narrationWav = path.join(fixtures, 'narration.wav');
  const musicWav = path.join(fixtures, 'music.wav');
  run(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=navy:s=320x256', '-frames:v', '1', keyframe]);
  run(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x256:rate=24:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=1', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-shortest', clip]);
  run(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=500:sample_rate=24000:duration=1', '-ar', '24000', '-ac', '1', '-c:a', 'pcm_s16le', narrationWav]);
  run(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=2', '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', musicWav]);

  let videoCounter = 0;
  let keyframeCounter = 0;
  const prompts = [];
  const supervisor = {
    start: async () => supervisor.state(),
    state: () => ({ running: true, endpoint: 'http://127.0.0.1:1234', inputDir, outputDir, python: 'python' }),
    runPrompt: async (graph) => {
      prompts.push(graph);
      if (graph['10']?.class_type === 'SaveImage') {
        keyframeCounter += 1;
        const filename = `keyframe_${String(keyframeCounter).padStart(5, '0')}_.png`;
        await copyFile(keyframe, path.join(outputDir, 'v4', filename));
        return { promptId: `key-${keyframeCounter}`, record: { outputs: { '10': { images: [{ filename, subfolder: 'v4', type: 'output' }] } } } };
      }
      if (graph['10']?.class_type === 'SaveAudioAdvanced') {
        const filename = 'score_00001_.flac';
        await copyFile(musicWav, path.join(outputDir, 'v4', filename));
        return { promptId: 'score-1', record: { outputs: { '10': { audio: [{ filename, subfolder: 'v4', type: 'output' }] } } } };
      }
      const videoNode = ['32', '25', '29'].find((id) => graph[id]?.class_type === 'SaveVideo');
      assert.ok(videoNode, 'a SaveVideo node must exist in the shot graph');
      videoCounter += 1;
      const filename = `shot_${String(videoCounter).padStart(5, '0')}_.mp4`;
      await copyFile(clip, path.join(outputDir, 'v4', filename));
      return { promptId: `shot-${videoCounter}`, record: { outputs: { [videoNode]: { images: [{ filename, subfolder: 'v4', type: 'output' }] } } } };
    },
  };
  const store = { packInstalled: async () => true };
  const lastFrameExtractor = async (_videoPath, outputPath) => {
    await mkdir(path.dirname(outputPath), { recursive: true });
    await copyFile(keyframe, outputPath);
    return outputPath;
  };
  const synthCalls = [];
  const synthesizeNarrationImpl = async ({ segments }) => {
    synthCalls.push(segments);
    const results = [];
    for (const segment of segments) {
      await copyFile(narrationWav, segment.output);
      results.push({ id: segment.id, output: segment.output, voice: 'af_sarah', sampleRate: 24000, durationSeconds: 1, text: segment.text });
    }
    return results;
  };
  const spec = {
    title: 'Tiny Lighthouse Film', aspectRatio: '16:9', seed: 5,
    shots: [
      { id: 'shot-01', mode: 'i2v', seconds: 1, width: 320, height: 256, prompt: 'Lighthouse beam sweeps through rain', keyframePrompt: 'Stormy lighthouse at dusk', dialogue: 'The light must not die.', dialogueLines: [{ speaker: 'Keeper', line: 'The light must not die.', voice: 'cedar' }], musicMood: 'low sustained tension' },
      { id: 'shot-02', mode: 'continuous', seconds: 1, width: 320, height: 256, prompt: 'The keeper climbs the stairs', lastFramePrompt: 'The keeper in the lantern room', musicMood: 'gentle resolving cadence' },
    ],
  };
  const stages = [];
  const project = await runFilm({
    supervisor, store, dataRoot: temporary, spec,
    options: { ffmpeg, musicSeconds: 5, loudness: 'web', presets: ['web', 'prores'] },
    lastFrameExtractor, synthesizeNarrationImpl,
    onStage: (event) => stages.push(event.stage),
  });
  assert.equal(project.status, 'done', project.error || '');
  assert.match(project.id, /^tiny-lighthouse-film-[a-f0-9]{8}$/);
  assert.deepEqual(Object.keys(project.shots).sort(), ['shot-01', 'shot-02']);
  assert.ok(project.shots['shot-01'].videoPath && project.shots['shot-02'].videoPath);
  assert.equal(project.music.path.endsWith('score_00001_.flac'), true);
  assert.equal(synthCalls.length, 1);
  assert.equal(synthCalls[0].length, 1);
  assert.equal(synthCalls[0][0].voice, 'cedar', 'per-character voice from screenplay dialogueLines is passed to Kokoro');
  assert.equal(project.narration.spokenByShot['shot-01'].text, 'The light must not die.');
  assert.equal(project.mix.ducking, true);
  assert.deepEqual(project.mix.sources, ['music', 'narration', 'native']);
  assert.equal(project.mix.loudnessTargetLUFS, -14);
  assert.equal(project.delivery.files.length, 2);
  assert.ok(stages.includes('shots') && stages.includes('music') && stages.includes('narration') && stages.includes('assembly') && stages.includes('mix') && stages.includes('delivery') && stages.includes('done'));

  const projectFile = JSON.parse(await readFile(path.join(temporary, 'v4', 'projects', project.id, 'project.json'), 'utf8'));
  assert.equal(projectFile.status, 'done');
  assert.equal(projectFile.delivery.files[0].name, 'web.mp4');
  assert.equal(projectFile.delivery.files[1].name, 'master.mov');
  const deliveryDir = path.join(temporary, 'v4', 'projects', project.id, 'delivery');
  const srt = await readFile(path.join(deliveryDir, 'captions.srt'), 'utf8');
  assert.match(srt, /00:00:00,000 --> 00:00:01,000\nThe light must not die\./);
  const manifest = JSON.parse(await readFile(path.join(deliveryDir, 'delivery-manifest.json'), 'utf8'));
  assert.equal(manifest.schema, 'content-engine/v4-delivery');
  assert.equal(manifest.captions.cues, 1);
  assert.equal(manifest.mixedAudio.loudness.loudnessTargetLUFS, -14);
  // 2 Z-Image keyframes (one per shot), 2 LTX shots (I2V + continuous FLF2V), 1 ACE-Step score.
  assert.equal(prompts.filter((graph) => graph['10']?.class_type === 'SaveImage').length, 2);
  assert.equal(prompts.filter((graph) => graph['10']?.class_type === 'SaveAudioAdvanced').length, 1);
  assert.equal(prompts.filter((graph) => ['32', '25', '29'].some((id) => graph[id]?.class_type === 'SaveVideo')).length, 2);
  assert.equal(prompts.some((graph) => graph['11']?.class_type === 'LTXVAddGuide'), true, 'the continuous shot uses the FLF2V graph');

  // Resuming a finished project reuses every shot, the score and the narration without engine prompts.
  const promptsBefore = prompts.length;
  const resumed = await runFilm({
    supervisor, store, dataRoot: temporary, projectId: project.id, resume: true,
    options: { ffmpeg, loudness: 'web' },
    lastFrameExtractor, synthesizeNarrationImpl,
  });
  assert.equal(resumed.status, 'done');
  assert.equal(resumed.shots['shot-01'].reused, true);
  assert.equal(resumed.shots['shot-02'].reused, true);
  assert.equal(prompts.length, promptsBefore, 'resume must not re-run engine prompts for finished shots, score or narration');
  assert.deepEqual(resumed.options, { loudness: 'web', music: true, narration: true });
});
