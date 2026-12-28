import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess, SAMPLE_RATE } from './audio-mix.mjs';
import { findFfmpeg } from './media.mjs';

const pad2 = (value) => String(value).padStart(2, '0');

export function srtTimestamp(seconds) {
  const totalMs = Math.max(0, Math.round(Number(seconds) * 1000));
  const ms = totalMs % 1000;
  const totalSeconds = Math.floor(totalMs / 1000);
  const s = totalSeconds % 60;
  const m = Math.floor(totalSeconds / 60) % 60;
  const h = Math.floor(totalSeconds / 3600);
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${String(ms).padStart(3, '0')}`;
}

/** Cues follow the audible narration: one cue per shot that has spoken text, on the shot grid. */
export function buildCues({ shots, spokenByShot = {} }) {
  const cues = [];
  let cursor = 0;
  for (const shot of shots) {
    const start = cursor;
    const end = cursor + Number(shot.seconds || 0);
    cursor = end;
    const text = String(spokenByShot[shot.id]?.text ?? spokenByShot[shot.id] ?? '').trim();
    if (text) cues.push({ start, end, text });
  }
  return cues;
}

export function formatSrt(cues) {
  return cues.map((cue, index) => `${index + 1}\n${srtTimestamp(cue.start)} --> ${srtTimestamp(cue.end)}\n${cue.text}\n`).join('\n');
}

export function formatVtt(cues) {
  const stamp = (seconds) => srtTimestamp(seconds).replace(',', '.');
  return `WEBVTT\n\n${cues.map((cue) => `${stamp(cue.start)} --> ${stamp(cue.end)}\n${cue.text}\n`).join('\n')}`;
}

export function formatAss(cues, { width, height, title = 'Content Engine' }) {
  const assTime = (seconds) => {
    const totalCs = Math.max(0, Math.round(Number(seconds) * 100));
    const cs = totalCs % 100;
    const totalSeconds = Math.floor(totalCs / 100);
    const s = totalSeconds % 60;
    const m = Math.floor(totalSeconds / 60) % 60;
    const h = Math.floor(totalSeconds / 3600);
    return `${h}:${pad2(m)}:${pad2(s)}.${pad2(cs)}`;
  };
  const marginX = Math.round(width * 0.08);
  const marginV = Math.round(height * 0.08);
  const fontSize = Math.max(22, Math.round(height * 0.042));
  const header = [
    '[Script Info]', `Title: ${title}`, 'ScriptType: v4.00+', `PlayResX: ${width}`, `PlayResY: ${height}`,
    'WrapStyle: 0', 'ScaledBorderAndShadow: yes', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Caption,Arial,${fontSize},&H00FFFFFF,&H00FFFFFF,&H00101010,&H80000000,0,0,0,0,100,100,0,0,1,2,0,2,${marginX},${marginX},${marginV},1`,
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ].join('\n');
  const events = cues.map((cue) => `Dialogue: 0,${assTime(cue.start)},${assTime(cue.end)},Caption,,0,0,0,,${String(cue.text).replace(/\r?\n/g, '\\N')}`);
  return `${header}\n${events.join('\n')}${events.length ? '\n' : ''}`;
}

export async function sha256File(file) {
  const digest = createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = createReadStream(file);
    stream.on('data', (chunk) => digest.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return digest.digest('hex');
}

/**
 * Editorial assembly: trims each shot clip to its exact shot duration, normalizes to the film
 * format (24 fps, project resolution, SAR 1, 48 kHz stereo native audio) and joins clean cuts.
 * Produces a video-only picture master and the shot native-audio track.
 */
export async function concatShots({ ffmpeg = findFfmpeg(), shots, picturePath, nativeAudioPath, width, height, fps = 24, crf = 16 }) {
  if (!ffmpeg) throw new Error('FFmpeg was not found; it is required for editorial assembly.');
  if (!Array.isArray(shots) || shots.length === 0) throw new Error('Editorial assembly needs at least one shot.');
  await mkdir(path.dirname(picturePath), { recursive: true });
  await mkdir(path.dirname(nativeAudioPath), { recursive: true });
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  const filters = [];
  const concatPairs = [];
  shots.forEach((shot, index) => {
    if (!shot.videoPath) throw new Error(`Shot ${shot.id || index + 1} has no rendered video.`);
    const seconds = Number(shot.seconds);
    if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`Shot ${shot.id || index + 1} has an invalid duration.`);
    args.push('-i', shot.videoPath);
    const samples = Math.round(seconds * SAMPLE_RATE);
    filters.push(`[${index}:v]trim=duration=${seconds},setpts=PTS-STARTPTS,scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p[v${index}]`);
    filters.push(`[${index}:a]atrim=duration=${seconds},asetpts=PTS-STARTPTS,aresample=${SAMPLE_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=end_sample=${samples}[a${index}]`);
    concatPairs.push(`[v${index}][a${index}]`);
  });
  filters.push(`${concatPairs.join('')}concat=n=${shots.length}:v=1:a=1[v][a]`);
  args.push(
    '-filter_complex', filters.join(';'),
    '-map', '[v]', '-an', '-c:v', 'libx264', '-preset', 'medium', '-crf', String(crf), '-pix_fmt', 'yuv420p',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-r', String(fps), picturePath,
    '-map', '[a]', '-vn', '-c:a', 'pcm_s16le', '-ar', String(SAMPLE_RATE), '-ac', '2', '-rf64', 'auto', nativeAudioPath,
  );
  const result = await runProcess(ffmpeg, args);
  if (result.code !== 0) throw new Error(`Shot assembly failed: ${result.stderr.slice(-1600)}`);
  const totalSeconds = shots.reduce((sum, shot) => sum + Number(shot.seconds), 0);
  return { picturePath, nativeAudioPath, durationSeconds: totalSeconds };
}

/**
 * Encodes final deliverables from the picture master + PCM mix: H.264 web MP4, ProRes 422 HQ
 * master, audio WAV, SRT/VTT/ASS captions, poster, SHA-256 manifest.
 */
export async function exportDeliverables({
  ffmpeg = findFfmpeg(), picturePath, mixedAudioPath, cues = [], title = 'Content Engine film', outputDir,
  width, height, fps = 24, durationSeconds, loudness = null, presets = ['web', 'prores'],
}) {
  if (!ffmpeg) throw new Error('FFmpeg was not found; it is required for delivery export.');
  await mkdir(outputDir, { recursive: true });
  const srt = formatSrt(cues);
  const vtt = formatVtt(cues);
  const ass = formatAss(cues, { width, height, title });
  await writeFile(path.join(outputDir, 'captions.srt'), srt, 'utf8');
  await writeFile(path.join(outputDir, 'captions.vtt'), vtt, 'utf8');
  await writeFile(path.join(outputDir, 'captions.ass'), `\uFEFF${ass}`, 'utf8');
  const mixedCopy = path.join(outputDir, 'mixed-audio.wav');
  if (path.resolve(mixedCopy) !== path.resolve(mixedAudioPath)) await copyFile(mixedAudioPath, mixedCopy);

  const files = [];
  const encode = async (preset) => {
    const isProres = preset === 'prores';
    const name = isProres ? 'master.mov' : 'web.mp4';
    const target = path.join(outputDir, name);
    const temporary = `${target}.rendering${isProres ? '.mov' : '.mp4'}`;
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', picturePath, '-i', mixedAudioPath, '-map', '0:v:0', '-map', '1:a:0'];
    if (isProres) {
      args.push('-c:v', 'prores_ks', '-profile:v', '3', '-pix_fmt', 'yuv422p10le', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-c:a', 'pcm_s24le', '-ar', String(SAMPLE_RATE));
    } else {
      args.push('-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-c:a', 'aac', '-b:a', '192k', '-ar', String(SAMPLE_RATE), '-movflags', '+faststart');
    }
    args.push('-r', String(fps), '-shortest', temporary);
    const result = await runProcess(ffmpeg, args);
    if (result.code !== 0) { await rm(temporary, { force: true }); throw new Error(`${isProres ? 'ProRes master' : 'H.264 web'} encode failed: ${result.stderr.slice(-1200)}`); }
    await rm(target, { force: true });
    await rename(temporary, target);
    const info = await stat(target);
    files.push({ name, preset, bytes: info.size, videoCodec: isProres ? 'ProRes 422 HQ' : 'H.264', audioCodec: isProres ? 'PCM 24-bit' : 'AAC 192 kbps', sha256: await sha256File(target) });
    return target;
  };
  for (const preset of presets) {
    if (!['web', 'prores'].includes(preset)) throw new Error(`Unknown delivery preset: ${preset}`);
    await encode(preset);
  }
  const posterPath = path.join(outputDir, 'poster.jpg');
  const posterSource = files.some((file) => file.name === 'web.mp4') ? path.join(outputDir, 'web.mp4') : files.length ? path.join(outputDir, files[0].name) : null;
  if (posterSource) {
    await runProcess(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-ss', '0.5', '-i', posterSource, '-frames:v', '1', '-q:v', '2', posterPath]);
  }
  const manifestFiles = [...files.map((file) => file.name), 'mixed-audio.wav', 'captions.srt', 'captions.vtt', 'captions.ass'];
  if (posterSource) manifestFiles.push('poster.jpg');
  const checksums = [];
  for (const name of manifestFiles) {
    const file = path.join(outputDir, name);
    const info = await stat(file);
    checksums.push(`${(await sha256File(file))}  ${name}`);
  }
  const manifest = {
    schema: 'content-engine/v4-delivery', title, createdAt: new Date().toISOString(),
    width, height, fps, durationSeconds: Number(durationSeconds),
    files, mixedAudio: { name: 'mixed-audio.wav', sampleRate: SAMPLE_RATE, sampleFormat: 'PCM 24-bit', loudness },
    captions: { srt: 'captions.srt', vtt: 'captions.vtt', ass: 'captions.ass', cues: cues.length },
    poster: posterSource ? 'poster.jpg' : null,
  };
  await writeFile(path.join(outputDir, 'delivery-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  checksums.push(`${await sha256File(path.join(outputDir, 'delivery-manifest.json'))}  delivery-manifest.json`);
  await writeFile(path.join(outputDir, 'SHA256SUMS.txt'), `${checksums.join('\n')}\n`, 'utf8');
  return { outputDir, files, manifest, captions: { srt: 'captions.srt', vtt: 'captions.vtt', ass: 'captions.ass' }, checksums: path.join(outputDir, 'SHA256SUMS.txt') };
}
