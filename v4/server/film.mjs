import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { buildNarrationTrack, mixFilmAudio, probeDuration, trimNarrationText } from './audio-mix.mjs';
import { buildCues, concatShots, exportDeliverables } from './assembly.mjs';
import { findFfmpeg } from './media.mjs';
import { synthesizeNarration as defaultSynthesizeNarration } from './narration.mjs';
import { createProjectStore } from './project.mjs';
import { outputFilesFromRecord, outputFilePath, runSequence } from './scene.mjs';
import { renderAceStepScore } from './workflows.mjs';

export function buildMusicTags(spec) {
  const moods = [...new Set((spec.shots || []).map((shot) => String(shot.musicMood || '').trim()).filter(Boolean))];
  const mood = moods.length ? moods.join(', ') : 'restrained cinematic mood';
  return `Cinematic film score, instrumental, no vocals, no lyrics, ${mood}`;
}

/**
 * Full Phase 2 film pipeline for one project:
 *   shots (Z-Image keyframes + LTX-2.5 I2V/FLF2V with native audio) → ACE-Step score →
 *   Kokoro narration → editorial assembly (24 fps, clean cuts) → audio mix (EBU R128) →
 *   web MP4 + ProRes 422 HQ master + captions + SHA-256 manifest.
 */
export async function runFilm({
  supervisor, store, dataRoot, projectStore = null, projectId = null, spec = null,
  options = {}, resume = false, onStage, lastFrameExtractor, synthesizeNarrationImpl = defaultSynthesizeNarration,
}) {
  if (!dataRoot) throw new Error('runFilm requires dataRoot.');
  const projects = projectStore || createProjectStore({ dataRoot });
  const project = projectId ? await projects.getProject(projectId) : await projects.createProject(spec);
  const id = project.id;
  const paths = projects.paths(id);
  const film = project.spec;
  const width = film.shots[0].width;
  const height = film.shots[0].height;
  const fps = Number(film.fps) || 24;
  const totalDuration = film.shots.reduce((sum, shot) => sum + Number(shot.seconds), 0);
  const opts = { ...(project.options || {}), ...Object.fromEntries(Object.entries(options || {}).filter(([, value]) => value !== undefined)) };
  const persistedOptions = {
    loudness: opts.loudness || 'web', music: opts.music !== false, narration: opts.narration !== false,
    ...(opts.bpm !== undefined ? { bpm: opts.bpm } : {}), ...(opts.ducking !== undefined ? { ducking: opts.ducking } : {}),
  };
  const existingShots = resume && project.shots ? { ...project.shots } : {};
  let current = { ...project, status: 'generating', error: null, options: persistedOptions, shots: existingShots };
  const stage = (name, message, extra = {}) => onStage?.({ stage: name, message, ...extra });
  const checkpoint = async () => { await projects.saveProject(id, current).catch(() => {}); };

  try {
    if (!(await store.packInstalled('ltx-2.5'))) throw new Error('Install the ltx-2.5 model pack first.');
    await mkdir(paths.audioDir, { recursive: true });
    await mkdir(paths.rendersDir, { recursive: true });
    await mkdir(paths.deliveryDir, { recursive: true });
    await supervisor.start();
    const engine = supervisor.state();
    const ffmpeg = opts.ffmpeg || findFfmpeg({ python: engine.python });
    if (!ffmpeg) throw new Error('FFmpeg is not available. Update the engine runtime so the bundled imageio-ffmpeg binary is installed.');

    stage('shots', `Rendering ${film.shots.length} shots (${totalDuration}s total, ${fps} fps)${resume ? ' — resuming' : ''}…`);
    const sequence = await runSequence({
      supervisor, store, shots: film.shots, width, height,
      frameDir: path.join(paths.shotsDir, '_continuity'), lastFrameExtractor,
      existing: existingShots,
      onShot: async ({ result }) => {
        current = { ...current, shots: { ...(current.shots || {}), [result.id]: result } };
        await checkpoint();
      },
      onStage: (event) => stage(event.stage === 'sequence' ? 'shots' : `shot:${event.stage}`, event.message || '', { shotId: event.shotId, shotIndex: event.shotIndex, reused: event.reused }),
    });
    const shotResults = Object.fromEntries(sequence.shots.map((shot) => [shot.id, shot]));
    current = { ...current, shots: shotResults };

    let musicPath = null;
    let musicInfo = null;
    const previousMusic = resume && project.music?.path && existsSync(project.music.path) ? project.music : null;
    if (opts.music !== false && previousMusic) {
      stage('music', 'Reusing the previously composed score…');
      musicPath = previousMusic.path;
      musicInfo = previousMusic;
      current = { ...current, music: musicInfo };
    } else if (opts.music !== false && (await store.packInstalled('ace-step-1.5'))) {
      stage('music', 'Composing the original score with ACE-Step 1.5…');
      const tags = opts.musicTags || buildMusicTags(film);
      const seconds = Math.max(5, Number(opts.musicSeconds || Math.ceil(totalDuration)));
      const rendered = await renderAceStepScore({
        tags, lyrics: '', seconds, seed: Number(opts.musicSeed ?? film.seed), bpm: Number(opts.bpm || 90),
        filenamePrefix: `v4/${id}-score`,
      });
      const result = await supervisor.runPrompt(rendered.graph, { timeoutMs: 30 * 60 * 1000 });
      const files = outputFilesFromRecord(result.record);
      const audioFile = files.find((file) => /\.(flac|wav|mp3|ogg|opus)$/i.test(file.filename));
      if (!audioFile) throw new Error(`ACE-Step finished without an audio output: ${JSON.stringify(files)}`);
      musicPath = outputFilePath(engine.outputDir, audioFile);
      musicInfo = { promptId: result.promptId, tags, seconds, files, path: musicPath };
      current = { ...current, music: musicInfo };
      await checkpoint();
    } else {
      stage('music', 'ACE-Step pack not installed; continuing without an original score.');
    }

    let narrationPath = null;
    const spokenByShot = {};
    const narrationSegments = [];
    const lines = film.shots
      .filter((shot) => String(shot.dialogue || '').trim() || (shot.dialogueLines || []).some((line) => String(line.line || '').trim()))
      .map((shot) => {
        const dialogueLines = (shot.dialogueLines || []).filter((line) => String(line.line || '').trim());
        const text = String(shot.dialogue || '').trim() || dialogueLines.map((line) => line.line.trim()).join(' ');
        // Script scenes carry speaker voices on each line; legacy specs fall back to the film narrator voice.
        const voice = dialogueLines.find((line) => String(line.voice || '').trim())?.voice || film.narration?.voice || 'marin';
        return { id: shot.id, text, voice, speed: 1 };
      });
    const previousNarration = resume && project.narration?.trackPath && existsSync(project.narration.trackPath) ? project.narration : null;
    if (opts.narration !== false && previousNarration) {
      stage('narration', 'Reusing the previously synthesized narration…');
      narrationPath = previousNarration.trackPath;
      Object.assign(spokenByShot, previousNarration.spokenByShot || {});
      narrationSegments.push(...(previousNarration.segments || []));
      current = { ...current, narration: previousNarration };
    } else if (opts.narration !== false && lines.length && engine.python && (await store.packInstalled('kokoro-82m')) && film.narration?.enabled !== false) {
      stage('narration', `Synthesizing ${lines.length} narration line${lines.length > 1 ? 's' : ''} with Kokoro-82M…`);
      const synth = (items, take) => synthesizeNarrationImpl({
        python: engine.python, dataRoot, store,
        segments: items.map((line) => ({ ...line, output: path.join(paths.audioDir, `narration-${line.id}-take${take}.wav`) })),
      });
      const first = await synth(lines, 1);
      const narrationByShot = {};
      for (const line of lines) {
        const shot = film.shots.find((item) => item.id === line.id);
        const info = first.find((item) => item.id === line.id);
        if (!info?.output) throw new Error(`Kokoro returned no narration file for shot ${line.id}.`);
        let spoken = line.text;
        let wavPath = info.output;
        const duration = await probeDuration(ffmpeg, wavPath);
        const allowed = Math.max(0.5, Number(shot.seconds) * 1.15);
        if (duration > allowed) {
          spoken = trimNarrationText(line.text, allowed / Math.max(duration, 0.1));
          const second = await synth([{ ...line, text: spoken }], 2);
          if (!second[0]?.output) throw new Error(`Kokoro returned no trimmed narration file for shot ${line.id}.`);
          wavPath = second[0].output;
        }
        narrationByShot[line.id] = wavPath;
        spokenByShot[line.id] = { text: spoken };
        narrationSegments.push({ id: line.id, text: spoken, path: wavPath });
      }
      narrationPath = path.join(paths.audioDir, 'narration-track.wav');
      await buildNarrationTrack({ ffmpeg, shots: film.shots, narrationByShot, totalDuration, outputPath: narrationPath, workDir: paths.audioDir });
      current = { ...current, narration: { segments: narrationSegments, spokenByShot, trackPath: narrationPath } };
    } else if (lines.length && opts.narration !== false) {
      stage('narration', 'Kokoro pack not installed; continuing without spoken narration.');
    }

    stage('assembly', `Assembling picture and native shot audio (${fps} fps clean cuts)…`);
    const picturePath = path.join(paths.rendersDir, 'picture.mp4');
    const nativeAudioPath = path.join(paths.audioDir, 'native-track.wav');
    await concatShots({
      ffmpeg, width, height, fps, picturePath, nativeAudioPath,
      shots: film.shots.map((shot) => ({ id: shot.id, seconds: shot.seconds, videoPath: shotResults[shot.id]?.videoPath })),
    });

    stage('mix', 'Mixing score, narration and native shot audio…');
    const mixedAudioPath = path.join(paths.audioDir, 'mixed-audio.wav');
    const mix = await mixFilmAudio({
      ffmpeg, outputPath: mixedAudioPath, durationSeconds: totalDuration, musicPath, narrationPath, nativePath: nativeAudioPath,
      loudness: opts.loudness || 'web', musicVolume: opts.musicVolume, narrationVolume: opts.narrationVolume,
      nativeVolume: opts.nativeVolume, ducking: opts.ducking !== false, workDir: paths.audioDir,
    });
    current = { ...current, mix: { ...mix, nativeAudioPath, musicPath, narrationPath } };

    stage('delivery', 'Encoding web MP4 + ProRes 422 HQ master, captions and SHA-256 manifest…');
    const cues = buildCues({ shots: film.shots, spokenByShot });
    const delivery = await exportDeliverables({
      ffmpeg, picturePath, mixedAudioPath, cues, title: film.title, outputDir: paths.deliveryDir,
      width, height, fps, durationSeconds: totalDuration, loudness: mix, presets: opts.presets || ['web', 'prores'],
    });
    current = { ...current, delivery: { ...delivery, durationSeconds: totalDuration, width, height, fps }, status: 'done', error: null, completedAt: new Date().toISOString() };
    await projects.saveProject(id, current);
    stage('done', 'Film complete.');
    return current;
  } catch (error) {
    current = { ...current, status: 'failed', error: error.message };
    await projects.saveProject(id, current).catch(() => {});
    throw error;
  }
}
