import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { buildNarrationTrack, fitSpeech, mixFilmAudio, probeDuration, trimNarrationText } from '../server/audio-mix.mjs';
import { buildCues, concatShots, exportDeliverables, formatAss, formatSrt, formatVtt, sha256File } from '../server/assembly.mjs';
import { findFfmpeg } from '../server/media.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ffmpeg = findFfmpeg();

function run(args) {
  const result = spawnSync(ffmpeg, args, { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(`ffmpeg fixture failed: ${result.stderr.slice(-500)}`);
}

function makeTone(file, { frequency = 440, seconds = 2 } = {}) {
  run(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=${frequency}:sample_rate=48000:duration=${seconds}`, '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', file]);
}

function makeClip(file, { frequency = 330, seconds = 1 } = {}) {
  run([
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `testsrc=size=320x192:rate=24:duration=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=${frequency}:sample_rate=48000:duration=${seconds}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-shortest', file,
  ]);
}

async function tempDir(t) {
  const dir = await mkdtemp(path.join(root, 'diagnostics', 'v4-audio-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('caption cues and SRT/VTT/ASS formatting', () => {
  const cues = buildCues({ shots: [{ id: 'a', seconds: 1.5 }, { id: 'b', seconds: 2.5 }, { id: 'c', seconds: 1 }], spokenByShot: { b: { text: 'Second line' }, c: 'Third line' } });
  assert.deepEqual(cues, [{ start: 1.5, end: 4, text: 'Second line' }, { start: 4, end: 5, text: 'Third line' }]);
  const srt = formatSrt(cues);
  assert.match(srt, /1\n00:00:01,500 --> 00:00:04,000\nSecond line\n/);
  assert.match(srt, /2\n00:00:04,000 --> 00:00:05,000\nThird line/);
  const vtt = formatVtt(cues);
  assert.match(vtt, /^WEBVTT\n\n00:00:01\.500 --> 00:00:04\.000\nSecond line/);
  const ass = formatAss(cues, { width: 1280, height: 704, title: 'Test' });
  assert.match(ass, /PlayResX: 1280/);
  assert.match(ass, /Style: Caption,Arial,30,/);
  assert.match(ass, /Dialogue: 0,0:00:01\.50,0:00:04\.00,Caption,,0,0,0,,Second line/);
  assert.equal(trimNarrationText('one two three four five six', 0.5), 'one two three…');
});

test('audio pipeline: fit speech, narration track, ducked mix and EBU R128 measurement', async (t) => {
  if (!ffmpeg) { t.skip('FFmpeg is not available'); return; }
  const dir = await tempDir(t);
  const music = path.join(dir, 'music.wav');
  const native = path.join(dir, 'native.wav');
  const speech = path.join(dir, 'speech.wav');
  makeTone(music, { frequency: 220, seconds: 3 });
  makeTone(native, { frequency: 330, seconds: 3 });
  makeTone(speech, { frequency: 500, seconds: 2.5 });

  const fitted = path.join(dir, 'fitted.wav');
  const fit = await fitSpeech({ ffmpeg, source: speech, target: fitted, duration: 1 });
  assert.ok(fit.tempo >= 0.5 && fit.tempo <= 2);
  assert.ok(Math.abs((await probeDuration(ffmpeg, fitted)) - 1) < 0.08);

  const track = path.join(dir, 'narration-track.wav');
  await buildNarrationTrack({ ffmpeg, shots: [{ id: 'a', seconds: 1 }, { id: 'b', seconds: 1 }], narrationByShot: { a: speech }, totalDuration: 2, outputPath: track, workDir: dir });
  assert.ok(Math.abs((await probeDuration(ffmpeg, track)) - 2) < 0.08);

  const mixed = path.join(dir, 'mixed.wav');
  const mix = await mixFilmAudio({ ffmpeg, outputPath: mixed, durationSeconds: 2, musicPath: music, narrationPath: track, nativePath: native, loudness: 'web', workDir: dir });
  assert.equal(mix.ducking, true);
  assert.deepEqual(mix.sources, ['music', 'narration', 'native']);
  assert.equal(mix.loudnessTargetLUFS, -14);
  assert.ok(Number.isFinite(mix.measuredIntegratedLUFS) && Number.isFinite(mix.measuredTruePeakDBTP));
  assert.ok(Math.abs(mix.measuredIntegratedLUFS - (-14)) < 1.5, `two-pass loudness should land near -14 LUFS (got ${mix.measuredIntegratedLUFS})`);
  assert.ok(Math.abs((await probeDuration(ffmpeg, mixed)) - 2) < 0.08);

  const nativeOnly = path.join(dir, 'native-only.wav');
  const plain = await mixFilmAudio({ ffmpeg, outputPath: nativeOnly, durationSeconds: 2, nativePath: native, loudness: 'broadcast', workDir: dir });
  assert.equal(plain.ducking, false);
  assert.equal(plain.loudnessTargetLUFS, -23);
  assert.ok(Math.abs(plain.measuredIntegratedLUFS - (-23)) < 1.5, `two-pass loudness should land near -23 LUFS (got ${plain.measuredIntegratedLUFS})`);
  assert.deepEqual(plain.sources, ['native']);
  await assert.rejects(mixFilmAudio({ ffmpeg, outputPath: mixed, durationSeconds: 2 }), /At least one audio source/);
});

test('editorial assembly joins trimmed shots and exports web MP4, ProRes master, captions and checksums', async (t) => {
  if (!ffmpeg) { t.skip('FFmpeg is not available'); return; }
  const dir = await tempDir(t);
  const clipA = path.join(dir, 'a.mp4');
  const clipB = path.join(dir, 'b.mp4');
  makeClip(clipA, { frequency: 330, seconds: 1 });
  makeClip(clipB, { frequency: 440, seconds: 1 });
  const picture = path.join(dir, 'picture.mp4');
  const native = path.join(dir, 'native.wav');
  const assembled = await concatShots({ ffmpeg, shots: [{ id: 'one', seconds: 1, videoPath: clipA }, { id: 'two', seconds: 1, videoPath: clipB }], picturePath: picture, nativeAudioPath: native, width: 320, height: 192 });
  assert.equal(assembled.durationSeconds, 2);
  assert.ok(Math.abs((await probeDuration(ffmpeg, picture)) - 2) < 0.12);
  assert.ok(Math.abs((await probeDuration(ffmpeg, native)) - 2) < 0.08);

  const mixed = path.join(dir, 'mixed.wav');
  const mixedInfo = await mixFilmAudio({ ffmpeg, outputPath: mixed, durationSeconds: 2, nativePath: native, loudness: 'web' });
  const cues = buildCues({ shots: [{ id: 'one', seconds: 1 }, { id: 'two', seconds: 1 }], spokenByShot: { two: { text: 'The end.' } } });
  const outDir = path.join(dir, 'delivery');
  const delivery = await exportDeliverables({ ffmpeg, picturePath: picture, mixedAudioPath: mixed, cues, title: 'Test Film', outputDir: outDir, width: 320, height: 192, durationSeconds: 2, loudness: mixedInfo });
  for (const name of ['web.mp4', 'master.mov', 'mixed-audio.wav', 'captions.srt', 'captions.vtt', 'captions.ass', 'poster.jpg', 'delivery-manifest.json', 'SHA256SUMS.txt']) {
    assert.equal(existsSync(path.join(outDir, name)), true, `${name} should be exported`);
  }
  assert.deepEqual(delivery.files.map((file) => file.name), ['web.mp4', 'master.mov']);
  assert.ok(delivery.files.every((file) => file.bytes > 1000 && /^[a-f0-9]{64}$/.test(file.sha256)));
  const sums = await readFile(path.join(outDir, 'SHA256SUMS.txt'), 'utf8');
  assert.match(sums, /  web\.mp4/);
  assert.match(sums, /  master\.mov/);
  assert.match(sums, /  delivery-manifest\.json/);
  assert.equal(sums.includes(`${await sha256File(path.join(outDir, 'web.mp4'))}  web.mp4`), true);
  assert.ok(Math.abs((await probeDuration(ffmpeg, path.join(outDir, 'web.mp4'))) - 2) < 0.15);
  assert.ok(Math.abs((await probeDuration(ffmpeg, path.join(outDir, 'master.mov'))) - 2) < 0.15);
  const manifest = JSON.parse(await readFile(path.join(outDir, 'delivery-manifest.json'), 'utf8'));
  assert.equal(manifest.schema, 'content-engine/v4-delivery');
  assert.equal(manifest.files[0].videoCodec, 'H.264');
  assert.equal(manifest.files[1].videoCodec, 'ProRes 422 HQ');
  await assert.rejects(exportDeliverables({ ffmpeg, picturePath: picture, mixedAudioPath: mixed, outputDir: outDir, width: 320, height: 192, presets: ['unknown'] }), /Unknown delivery preset/);
});
