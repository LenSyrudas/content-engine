import { spawn } from 'node:child_process';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { findFfmpeg } from './media.mjs';

export const LOUDNESS_TARGETS = { web: -14, film: -16, broadcast: -23 };
export const SAMPLE_RATE = 48000;

export function runProcess(command, args, { cwd, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => { stdout = `${stdout}${chunk}`.slice(-40000); });
    child.stderr?.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-40000); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    signal?.addEventListener('abort', () => { if (child.exitCode === null) child.kill(); }, { once: true });
  });
}

export function parseDuration(stderr) {
  const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : null;
}

export async function probeDuration(ffmpeg, file) {
  const result = await runProcess(ffmpeg, ['-hide_banner', '-i', file]);
  const duration = parseDuration(result.stderr);
  if (duration === null) throw new Error(`FFmpeg could not inspect the duration of ${file}: ${result.stderr.slice(-400)}`);
  return duration;
}

export function clampVolume(value, fallback = 1) {
  const number = Number(value);
  return Math.min(2, Math.max(0, Number.isFinite(number) ? number : fallback));
}

export function trimNarrationText(text, ratio) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '';
  const keep = Math.max(1, Math.floor(words.length * Math.max(0.05, Math.min(1, ratio))));
  return `${words.slice(0, keep).join(' ').replace(/[,;:.\-]+$/, '')}…`;
}

/** Fits one narration clip into its shot slot (48 kHz stereo PCM): atempo up to 2x, pad/trim to duration. */
export async function fitSpeech({ ffmpeg = findFfmpeg(), source, target, duration, pitch = 1 }) {
  if (!ffmpeg) throw new Error('FFmpeg was not found; it is required for narration fitting.');
  const speech = await probeDuration(ffmpeg, source);
  const ratio = Math.min(2, Math.max(0.5, speech / Math.max(0.5, duration)));
  const pitchValue = Math.min(1.25, Math.max(0.75, Number(pitch) || 1));
  const pitchFilter = pitchValue !== 1 ? `aresample=${SAMPLE_RATE},asetrate=${SAMPLE_RATE}*${pitchValue.toFixed(5)},aresample=${SAMPLE_RATE},atempo=${(1 / pitchValue).toFixed(5)},` : '';
  await mkdir(path.dirname(target), { recursive: true });
  const result = await runProcess(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', source,
    '-af', `${pitchFilter}atempo=${ratio.toFixed(5)},apad,atrim=0:${Number(duration).toFixed(3)}`,
    '-ar', String(SAMPLE_RATE), '-ac', '2', '-c:a', 'pcm_s16le', target,
  ]);
  if (result.code !== 0) throw new Error(`Could not align narration: ${result.stderr.slice(-800)}`);
  return { target, speechSeconds: speech, tempo: ratio };
}

const concatEntry = (file) => `file '${file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'\n`;

/**
 * Builds a narration track of the exact film length: each shot's fitted clip (or silence) is
 * concatenated in order on the shot grid.
 * shots: [{ id, seconds }]; narrationByShot: { [shotId]: wavPath }.
 */
export async function buildNarrationTrack({ ffmpeg = findFfmpeg(), shots, narrationByShot = {}, totalDuration = null, outputPath, workDir, pitch = 1 }) {
  if (!ffmpeg) throw new Error('FFmpeg was not found; it is required to assemble narration.');
  if (!Array.isArray(shots) || shots.length === 0) throw new Error('Narration needs at least one shot.');
  const dir = workDir || path.dirname(outputPath);
  await mkdir(dir, { recursive: true });
  const duration = Number(totalDuration || shots.reduce((sum, shot) => sum + Number(shot.seconds), 0));
  const entries = [];
  const silences = new Map();
  for (let index = 0; index < shots.length; index += 1) {
    const shot = shots[index];
    const source = narrationByShot[shot.id];
    if (source) {
      const target = path.join(dir, `narration-${String(index + 1).padStart(2, '0')}-${shot.id}.wav`);
      await fitSpeech({ ffmpeg, source, target, duration: shot.seconds, pitch });
      entries.push(concatEntry(target));
    } else {
      const key = Number(shot.seconds).toFixed(3);
      if (!silences.has(key)) {
        const silence = path.join(dir, `silence-${key}.wav`);
        const result = await runProcess(ffmpeg, [
          '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `anullsrc=channel_layout=stereo:sample_rate=${SAMPLE_RATE}`,
          '-t', key, '-ar', String(SAMPLE_RATE), '-ac', '2', '-c:a', 'pcm_s16le', silence,
        ]);
        if (result.code !== 0) throw new Error(`Could not create narration silence: ${result.stderr.slice(-600)}`);
        silences.set(key, silence);
      }
      entries.push(concatEntry(silences.get(key)));
    }
  }
  const concatFile = path.join(dir, 'narration-concat.txt');
  await writeFile(concatFile, entries.join(''), 'utf8');
  const result = await runProcess(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', concatFile,
    '-af', `aresample=${SAMPLE_RATE},apad,atrim=0:${duration.toFixed(3)}`, '-ar', String(SAMPLE_RATE), '-ac', '2',
    '-c:a', 'pcm_s16le', '-rf64', 'auto', outputPath,
  ]);
  if (result.code !== 0) throw new Error(`Could not assemble narration: ${result.stderr.slice(-800)}`);
  return { outputPath, duration };
}

/** EBU R128 analysis pass (values used both for reporting and for the linear loudnorm pass). */
export async function analyzeLoudness({ ffmpeg = findFfmpeg(), file, loudness = LOUDNESS_TARGETS.web }) {
  const result = await runProcess(ffmpeg, [
    '-hide_banner', '-nostats', '-i', file,
    '-af', `loudnorm=I=${loudness}:TP=-1.5:LRA=11:print_format=json`, '-f', 'null', '-',
  ]);
  const matches = [...result.stderr.matchAll(/\{\s*"input_i".*?\}/gs)];
  if (result.code !== 0 || !matches.length) throw new Error(`Could not measure the mix loudness: ${result.stderr.slice(-800)}`);
  const raw = JSON.parse(matches[matches.length - 1][0]);
  return {
    input_i: Number(raw.input_i), input_tp: Number(raw.input_tp), input_lra: Number(raw.input_lra),
    input_thresh: Number(raw.input_thresh), target_offset: Number(raw.target_offset),
  };
}

export async function measureLoudness({ ffmpeg = findFfmpeg(), file, loudness = LOUDNESS_TARGETS.web }) {
  const measured = await analyzeLoudness({ ffmpeg, file, loudness });
  return {
    measuredIntegratedLUFS: measured.input_i,
    measuredTruePeakDBTP: measured.input_tp,
    measuredLoudnessRangeLU: measured.input_lra,
    measuredThresholdLUFS: measured.input_thresh,
  };
}

/**
 * Mixes score + narration (sidechain-ducked) + native shot audio into one 48 kHz 24-bit PCM master
 * normalized to the requested EBU R128 target, exactly durationSeconds long.
 */
export async function mixFilmAudio({
  ffmpeg = findFfmpeg(), outputPath, durationSeconds, musicPath = null, narrationPath = null, nativePath = null,
  musicVolume = 0.72, narrationVolume = 1.0, nativeVolume = 0.65, ducking = true, loudness = 'web', workDir,
}) {
  if (!ffmpeg) throw new Error('FFmpeg was not found; it is required to mix the film audio.');
  const duration = Number(durationSeconds);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('mixFilmAudio needs a positive durationSeconds.');
  const target = typeof loudness === 'number' ? loudness : (LOUDNESS_TARGETS[loudness] ?? LOUDNESS_TARGETS.web);
  const sources = [];
  if (musicPath) sources.push({ kind: 'music', path: musicPath });
  if (narrationPath) sources.push({ kind: 'narration', path: narrationPath });
  if (nativePath) sources.push({ kind: 'native', path: nativePath });
  if (!sources.length) throw new Error('At least one audio source (music, narration or native) is required.');
  const index = (kind) => sources.findIndex((source) => source.kind === kind);
  const filters = [];
  const mixLabels = [];
  if (musicPath) {
    filters.push(`[${index('music')}:a]aresample=${SAMPLE_RATE},volume=${clampVolume(musicVolume, 0.72).toFixed(3)}[music]`);
    mixLabels.push('[music]');
  }
  if (narrationPath) {
    const duckMusic = Boolean(musicPath && ducking);
    filters.push(`[${index('narration')}:a]aresample=${SAMPLE_RATE},volume=${clampVolume(narrationVolume, 1).toFixed(3)}${duckMusic ? ',asplit=2[narration][sidechain]' : '[narration]'}`);
    mixLabels.push('[narration]');
    if (duckMusic) {
      filters.push('[music][sidechain]sidechaincompress=threshold=0.02:ratio=8:attack=20:release=350[ducked]');
      mixLabels[mixLabels.indexOf('[music]')] = '[ducked]';
    }
  }
  if (nativePath) {
    filters.push(`[${index('native')}:a]aresample=${SAMPLE_RATE},volume=${clampVolume(nativeVolume, 0.65).toFixed(3)}[native]`);
    mixLabels.push('[native]');
  }
  const exactSamples = Math.round(duration * SAMPLE_RATE);
  const tone = loudness === 'none' ? '' : 'highpass=f=35,lowpass=f=16000,';
  filters.push(
    `${mixLabels.join('')}amix=inputs=${mixLabels.length}:normalize=0,`
    + `apad=whole_len=${exactSamples},atrim=end_sample=${exactSamples},${tone}`
    + `aresample=${SAMPLE_RATE},apad=whole_len=${exactSamples},atrim=end_sample=${exactSamples}[out]`,
  );
  await mkdir(path.dirname(outputPath), { recursive: true });
  const work = workDir || path.dirname(outputPath);
  await mkdir(work, { recursive: true });
  const rawMix = path.join(work, `mixed-${path.basename(outputPath)}.raw.wav`);
  const temporary = path.join(work, `mixed-${path.basename(outputPath)}.rendering.wav`);
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  for (const source of sources) args.push('-i', source.path);
  args.push('-filter_complex', filters.join(';'), '-map', '[out]', '-ar', String(SAMPLE_RATE), '-ac', '2', '-c:a', 'pcm_s24le', '-rf64', 'auto', rawMix);
  const result = await runProcess(ffmpeg, args);
  if (result.code !== 0) {
    await rm(rawMix, { force: true });
    throw new Error(`Audio mixing failed: ${result.stderr.slice(-1400)}`);
  }
  if (loudness === 'none') {
    await rm(outputPath, { force: true });
    await rename(rawMix, outputPath);
    return {
      outputPath, durationSeconds: duration, sampleRate: SAMPLE_RATE, sampleFormat: 'PCM 24-bit',
      loudnessTargetLUFS: null, ducking: Boolean(ducking && musicPath && narrationPath), sources: sources.map((source) => source.kind),
    };
  }
  // Two-pass loudness normalization: measure the raw mix, then let loudnorm apply linear gain so the
  // finished PCM master actually lands on the requested EBU R128 target (single-pass dynamic mode
  // can drift several dB on sparse mixes).
  const analysis = await analyzeLoudness({ ffmpeg, file: rawMix, loudness: target });
  const linear = [analysis.input_i, analysis.input_tp, analysis.input_lra, analysis.input_thresh, analysis.target_offset].every(Number.isFinite);
  const normalize = linear
    ? `loudnorm=I=${target}:TP=-1.5:LRA=11:measured_I=${analysis.input_i}:measured_TP=${analysis.input_tp}:measured_LRA=${analysis.input_lra}:measured_thresh=${analysis.input_thresh}:offset=${analysis.target_offset}:linear=true`
    : `loudnorm=I=${target}:TP=-1.5:LRA=11`;
  const secondPass = await runProcess(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', rawMix,
    '-af', `${normalize},aresample=${SAMPLE_RATE},apad=whole_len=${exactSamples},atrim=end_sample=${exactSamples}`,
    '-ar', String(SAMPLE_RATE), '-ac', '2', '-c:a', 'pcm_s24le', '-rf64', 'auto', temporary,
  ]);
  await rm(rawMix, { force: true });
  if (secondPass.code !== 0) {
    await rm(temporary, { force: true });
    throw new Error(`Loudness normalization failed: ${secondPass.stderr.slice(-1200)}`);
  }
  const measurement = await measureLoudness({ ffmpeg, file: temporary, loudness: target });
  await rm(outputPath, { force: true });
  await rename(temporary, outputPath);
  return {
    outputPath, durationSeconds: duration, sampleRate: SAMPLE_RATE, sampleFormat: 'PCM 24-bit',
    loudnessTargetLUFS: loudness === 'none' ? null : target, ...(measurement || {}),
    ducking: Boolean(ducking && musicPath && narrationPath), sources: sources.map((source) => source.kind),
  };
}
