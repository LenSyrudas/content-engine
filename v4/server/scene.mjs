import { existsSync } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { extractLastFrame } from './media.mjs';
import { renderLtx25Dfr, renderLtx25Flf2v, renderLtx25I2v, renderLtx25T2v, renderZImageTurbo } from './workflows.mjs';

export function outputFilesFromRecord(record) {
  const files = [];
  const walk = (value) => {
    if (Array.isArray(value)) { for (const item of value) walk(item); return; }
    if (!value || typeof value !== 'object') return;
    if (typeof value.filename === 'string' && typeof value.type === 'string') { files.push({ filename: value.filename, subfolder: String(value.subfolder || ''), type: value.type }); return; }
    for (const item of Object.values(value)) walk(item);
  };
  walk(record?.outputs || {});
  return files;
}

export function outputFilePath(outputDir, file) {
  return path.resolve(outputDir, file.subfolder || '', file.filename);
}

const isVideoFile = (file) => /\.(mp4|mov|mkv|webm)$/i.test(file.filename);
const isImageFile = (file) => /\.(png|jpe?g|webp)$/i.test(file.filename);
const safeSegment = (value) => String(value || 'shot').replace(/[^a-zA-Z0-9_-]/g, '_');

// Per-shot generation timeout. Standard LTX-2.5 5 s shots take ~8 min on an RX 9070 XT, so the
// baseline keeps a wide safety margin; longer clips and the heavier DFR / DFR+48 fps graphs get
// proportionally more time. Override for all shots with CONTENT_ENGINE_SHOT_TIMEOUT_MINUTES.
export function shotTimeoutMs(shot = {}, env = process.env) {
  const explicit = Number(shot.timeoutMs);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const overrideMinutes = Number(env.CONTENT_ENGINE_SHOT_TIMEOUT_MINUTES);
  if (Number.isFinite(overrideMinutes) && overrideMinutes > 0) return Math.round(overrideMinutes * 60 * 1000);
  const seconds = Math.max(1, Number(shot.seconds) || 5);
  const blocks = Math.max(1, Math.ceil(seconds / 5));
  const quality = String(shot.quality || 'standard');
  const minutes = quality === 'dfr48' ? 90 + 30 * blocks : quality === 'dfr' ? 60 + 30 * blocks : 30 + 15 * blocks;
  return minutes * 60 * 1000;
}

function frameDimensions(width, height) {
  return { width: Math.max(256, Math.round(width / 16) * 16), height: Math.max(256, Math.round(height / 16) * 16) };
}

// Keyframes keep the shot's aspect ratio on a ~1024x576 pixel budget (multiples of 16) unless the
// shot overrides keyframeWidth/keyframeHeight explicitly.
function keyframeDimensions(width, height) {
  const scale = Math.sqrt((1024 * 576) / (width * height));
  return frameDimensions(width * scale, height * scale);
}

async function generateKeyframe({ supervisor, engine, prompt, width, height, seed, filenamePrefix, inputName, label = 'keyframe' }) {
  const rendered = await renderZImageTurbo({ prompt, width, height, seed, filenamePrefix });
  const result = await supervisor.runPrompt(rendered.graph, { timeoutMs: 10 * 60 * 1000 });
  const files = outputFilesFromRecord(result.record);
  const imageFile = files.find(isImageFile);
  if (!imageFile) throw new Error(`Z-Image-Turbo finished the ${label} without an image output: ${JSON.stringify(files)}`);
  const sourcePath = outputFilePath(engine.outputDir, imageFile);
  await mkdir(engine.inputDir, { recursive: true });
  await copyFile(sourcePath, path.join(engine.inputDir, inputName));
  return { promptId: result.promptId, files, path: sourcePath, inputName };
}

async function importFrame({ engine, sourcePath, inputName }) {
  await mkdir(engine.inputDir, { recursive: true });
  await copyFile(sourcePath, path.join(engine.inputDir, inputName));
  return inputName;
}

const SHOT_SIGNATURE_KEYS = [
  'id', 'mode', 'prompt', 'negativePrompt', 'seconds', 'width', 'height', 'seed', 'takes', 'quality',
  'keyframePrompt', 'firstFramePrompt', 'lastFramePrompt', 'firstFrameStrength', 'firstGuideStrength',
  'lastGuideStrength', 'videoCfg', 'audioCfg', 'fps', 'cfg',
];

/** Stable fingerprint of everything that determines a shot render (used to resume long films). */
export function shotSignature(shot) {
  const value = {};
  for (const key of SHOT_SIGNATURE_KEYS) value[key] = shot[key] ?? null;
  return JSON.stringify(value);
}

/**
 * Generates one shot of a film:
 *   t2v        — LTX-2.5 text-to-video with native audio
 *   i2v        — Z-Image-Turbo keyframe → LTX-2.5 image-to-video
 *   flf2v      — Z-Image-Turbo first + last keyframes → LTX-2.5 interpolation
 *   continuous — previous shot's final frame as the first frame; FLF2V when lastFramePrompt is
 *                given, otherwise I2V animating forward from that frame
 * After each take renders, the final frame is extracted for continuity into the next shot.
 */
export async function runShot({ supervisor, store, shot, previousFinalFrame = null, frameDir = null, lastFrameExtractor = extractLastFrame, onStage }) {
  const id = shot.id || 'shot';
  const mode = shot.mode || 'i2v';
  if (!['t2v', 'i2v', 'flf2v', 'continuous'].includes(mode)) throw new Error(`Unknown shot mode: ${mode}`);
  const continuousFlf2v = mode === 'continuous' && Boolean(shot.lastFramePrompt);
  const usesZImage = mode === 'i2v' || mode === 'flf2v' || continuousFlf2v;
  const quality = String(shot.quality || 'standard');
  if (!['standard', 'dfr', 'dfr48'].includes(quality)) throw new Error(`Unknown shot quality: ${quality}`);
  const dfr = quality !== 'standard';
  if (dfr && (mode === 'flf2v' || continuousFlf2v)) throw new Error('DFR quality is only supported for i2v shots and continuous shots without lastFramePrompt.');
  if (usesZImage && !(await store.packInstalled('z-image-turbo'))) throw new Error('Install the z-image-turbo model pack first.');
  if (!(await store.packInstalled('ltx-2.5'))) throw new Error('Install the ltx-2.5 model pack first.');
  if (dfr && !(await store.packInstalled('ltx-2.5-refine'))) throw new Error('Install the ltx-2.5-refine DFR quality pack first (or choose standard quality).');
  if (mode === 'continuous' && !previousFinalFrame) throw new Error('A continuous shot requires the previous shot final frame.');
  if (mode === 'flf2v' && !shot.lastFramePrompt) throw new Error('An flf2v shot requires lastFramePrompt.');
  if (!String(shot.prompt || '').trim()) throw new Error('A prompt is required for the shot.');

  await supervisor.start();
  const engine = supervisor.state();
  if (!engine.inputDir || !engine.outputDir) throw new Error('The engine supervisor did not report its workspace folders.');

  const width = Number(shot.width || 1280);
  const height = Number(shot.height || 704);
  const kfRaw = shot.keyframeWidth || shot.keyframeHeight
    ? frameDimensions(Number(shot.keyframeWidth || width), Number(shot.keyframeHeight || height))
    : keyframeDimensions(width, height);
  const framesDir = frameDir || path.join(engine.outputDir, 'v4', 'continuity');
  await mkdir(framesDir, { recursive: true });
  const safeId = safeSegment(id);
  const stamp = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
  const baseSeed = Math.trunc(Number(shot.seed ?? 42));
  const takes = Math.max(1, Math.min(3, Math.trunc(Number(shot.takes || 1))));
  const prefix = String(shot.filenamePrefix || 'v4/shot').replace(/\/+$/, '');

  let keyframes = { promptId: null, firstPromptId: null, lastPromptId: null, firstPath: null, lastPath: null, files: [] };
  let firstImageName = null;
  let lastImageName = null;

  if (mode === 'i2v' || mode === 'flf2v') {
    onStage?.({ stage: 'keyframe', message: 'Generating first keyframe with Z-Image-Turbo…' });
    const firstPrompt = shot.firstFramePrompt || shot.keyframePrompt || shot.prompt;
    const first = await generateKeyframe({
      supervisor, engine, prompt: firstPrompt, width: kfRaw.width, height: kfRaw.height, seed: baseSeed,
      filenamePrefix: `${prefix}-keyframe`, inputName: `first-${safeId}-${stamp}.png`, label: 'first keyframe',
    });
    keyframes = { ...keyframes, promptId: first.promptId, firstPromptId: first.promptId, firstPath: first.path, files: first.files };
    firstImageName = first.inputName;
    if (mode === 'flf2v') {
      const last = await generateKeyframe({
        supervisor, engine, prompt: shot.lastFramePrompt, width: kfRaw.width, height: kfRaw.height, seed: baseSeed + 1,
        filenamePrefix: `${prefix}-last-keyframe`, inputName: `last-${safeId}-${stamp}.png`, label: 'last keyframe',
      });
      keyframes = { ...keyframes, lastPromptId: last.promptId, lastPath: last.path };
      lastImageName = last.inputName;
    }
  } else {
    onStage?.({ stage: 'keyframe', message: continuousFlf2v ? 'Anchoring the first frame on the previous shot and generating the last keyframe…' : 'Using the previous shot final frame as this shot first frame…' });
    firstImageName = await importFrame({ engine, sourcePath: previousFinalFrame, inputName: `first-${safeId}-${stamp}.png` });
    keyframes = { ...keyframes, firstPath: previousFinalFrame };
    if (continuousFlf2v) {
      const last = await generateKeyframe({
        supervisor, engine, prompt: shot.lastFramePrompt, width: kfRaw.width, height: kfRaw.height, seed: baseSeed + 1,
        filenamePrefix: `${prefix}-last-keyframe`, inputName: `last-${safeId}-${stamp}.png`, label: 'last keyframe',
      });
      keyframes = { ...keyframes, lastPromptId: last.promptId, lastPath: last.path };
      lastImageName = last.inputName;
    }
  }

  const results = [];
  for (let take = 0; take < takes; take += 1) {
    const seed = baseSeed + take * 7919;
    const filenamePrefix = takes > 1 ? `${prefix}-t${take + 1}` : prefix;
    onStage?.({ stage: 'shot', message: `Generating shot ${id}${takes > 1 ? ` (take ${take + 1}/${takes})` : ''} with LTX-2.5${dfr ? (quality === 'dfr48' ? ' DFR + 48 fps temporal upscale' : ' DFR') : ''}…`, take });
    const started = Date.now();
    let rendered;
    if (mode === 't2v') {
      rendered = await renderLtx25T2v({ prompt: shot.prompt, negativePrompt: shot.negativePrompt, width, height, seconds: shot.seconds, seed, filenamePrefix, videoCfg: shot.videoCfg, audioCfg: shot.audioCfg, fps: shot.fps });
    } else if (mode === 'flf2v' || continuousFlf2v) {
      rendered = await renderLtx25Flf2v({
        prompt: shot.prompt, negativePrompt: shot.negativePrompt, firstImageName, lastImageName, width, height, seconds: shot.seconds,
        seed, filenamePrefix, videoCfg: shot.videoCfg, audioCfg: shot.audioCfg, fps: shot.fps,
        firstGuideStrength: shot.firstGuideStrength, lastGuideStrength: shot.lastGuideStrength,
      });
    } else if (dfr) {
      rendered = await renderLtx25Dfr({
        prompt: shot.prompt, negativePrompt: shot.negativePrompt, imageName: firstImageName, width, height, seconds: shot.seconds,
        seed, filenamePrefix, cfg: shot.cfg ?? 1, imageStrength: shot.firstFrameStrength ?? 1,
        temporalUpscale: quality === 'dfr48',
      });
    } else {
      rendered = await renderLtx25I2v({
        prompt: shot.prompt, negativePrompt: shot.negativePrompt, imageName: firstImageName, width, height, seconds: shot.seconds,
        seed, filenamePrefix, videoCfg: shot.videoCfg, audioCfg: shot.audioCfg, fps: shot.fps, firstFrameStrength: shot.firstFrameStrength,
      });
    }
    const result = await supervisor.runPrompt(rendered.graph, { timeoutMs: shotTimeoutMs(shot) });
    const files = outputFilesFromRecord(result.record);
    const videoFile = files.find(isVideoFile);
    let videoPath = null;
    let lastFramePath = null;
    if (videoFile) {
      videoPath = outputFilePath(engine.outputDir, videoFile);
      lastFramePath = await lastFrameExtractor(videoPath, path.join(framesDir, `${safeId}-take${take + 1}-last.png`), { python: engine.python || null });
    }
    results.push({
      take: take + 1, seed, promptId: result.promptId, files, videoPath, lastFramePath,
      width: rendered.outputWidth, height: rendered.outputHeight,
      frames: rendered.outputFrames ?? rendered.frames, sourceFrames: rendered.frames,
      fps: rendered.fps ?? shot.fps ?? 24, quality, ms: Date.now() - started,
    });
  }
  const selected = results[0];
  return {
    id, mode, quality, signature: shotSignature(shot), keyframes, takes: results, selectedTake: 1, promptId: selected.promptId, files: selected.files,
    videoPath: selected.videoPath, finalFramePath: selected.lastFramePath, width: selected.width, height: selected.height,
    frames: selected.frames, fps: selected.fps, ms: selected.ms,
  };
}

export async function runKeyframeToShot({ supervisor, store, keyframe, shot, onStage, lastFrameExtractor }) {
  const result = await runShot({
    supervisor, store, lastFrameExtractor,
    shot: {
      id: shot.id || 'scene', mode: 'i2v', prompt: shot.prompt, negativePrompt: shot.negativePrompt,
      width: shot.width, height: shot.height, seconds: shot.seconds, seed: shot.seed ?? keyframe.seed ?? 42,
      keyframePrompt: keyframe.prompt, keyframeWidth: keyframe.width, keyframeHeight: keyframe.height,
      filenamePrefix: shot.filenamePrefix || 'v4/scene', videoCfg: shot.videoCfg, audioCfg: shot.audioCfg,
      firstFrameStrength: shot.firstFrameStrength, takes: shot.takes || 1,
    },
    onStage: (event) => onStage?.({ stage: event.stage === 'keyframe' ? 'keyframe' : 'shot', message: event.message }),
  });
  return {
    keyframe: { promptId: result.keyframes.promptId, files: result.keyframes.files, path: result.keyframes.firstPath },
    shot: {
      promptId: result.promptId, files: result.files, videoPath: result.videoPath, finalFramePath: result.finalFramePath,
      width: result.width, height: result.height, frames: result.frames,
    },
    takes: result.takes, finalFramePath: result.finalFramePath,
  };
}

/**
 * Renders shots in order. With `existing` (previous project.shots), shots whose stored result matches
 * the current shot signature are reused as a contiguous prefix per continuity chain — long films can
 * resume after a failure without re-rendering finished shots. `onShot` fires after every shot
 * (fresh or reused) so callers can checkpoint the project.
 */
export async function runSequence({
  supervisor, store, shots, width = 1280, height = 704, frameDir = null,
  lastFrameExtractor, onStage, existing = null, onShot = null,
}) {
  if (!Array.isArray(shots) || shots.length === 0) throw new Error('A sequence needs at least one shot.');
  const extractor = lastFrameExtractor || extractLastFrame;
  const results = [];
  let previousFinalFrame = null;
  let chainIntact = true;
  for (let index = 0; index < shots.length; index += 1) {
    const raw = shots[index] || {};
    const shot = { width, height, ...raw, id: raw.id || `shot-${index + 1}` };
    if (shot.mode === 'continuous' && index === 0) shot.mode = shot.lastFramePrompt ? 'flf2v' : 'i2v';
    const signature = shotSignature(shot);
    const stored = existing?.[shot.id];
    const storedVideoOk = Boolean(stored?.signature === signature && stored.videoPath && existsSync(stored.videoPath));
    if (storedVideoOk) {
      const continuousBlocked = shot.mode === 'continuous' && (!chainIntact || !previousFinalFrame || !existsSync(previousFinalFrame));
      if (!continuousBlocked) {
        let finalFrame = stored.finalFramePath && existsSync(stored.finalFramePath) ? stored.finalFramePath : null;
        if (!finalFrame) {
          try {
            const python = typeof supervisor.state === 'function' ? supervisor.state()?.python || null : null;
            finalFrame = await extractor(stored.videoPath, path.join(path.dirname(stored.videoPath), `${safeSegment(shot.id)}-resume-last.png`), { python });
          } catch { finalFrame = null; }
        }
        if (!(shot.mode === 'continuous' && !finalFrame)) {
          const reused = { ...stored, signature, reused: true };
          results.push(reused);
          previousFinalFrame = finalFrame;
          onStage?.({ stage: 'sequence', shotIndex: index, shotId: shot.id, reused: true, message: `Shot ${index + 1}/${shots.length} already rendered — reusing…` });
          await onShot?.({ shot, result: reused, reused: true, index });
          continue;
        }
      }
    }
    chainIntact = false;
    onStage?.({ stage: 'sequence', shotIndex: index, shotId: shot.id, message: `Shot ${index + 1}/${shots.length} (${shot.mode || 'i2v'}${shot.quality && shot.quality !== 'standard' ? ` · ${shot.quality}` : ''})…` });
    let result;
    try {
      result = await runShot({
        supervisor, store, shot, previousFinalFrame, frameDir, lastFrameExtractor: extractor,
        onStage: (event) => onStage?.({ ...event, shotIndex: index, shotId: shot.id }),
      });
    } catch (error) {
      const detail = [shot.mode || 'i2v', shot.quality && shot.quality !== 'standard' ? shot.quality : null, shot.seconds ? `${shot.seconds}s` : null].filter(Boolean).join(', ');
      throw new Error(`Shot ${index + 1}/${shots.length} "${shot.id}" (${detail}) failed: ${error.message}`, { cause: error });
    }
    results.push(result);
    previousFinalFrame = result.finalFramePath;
    await onShot?.({ shot, result, reused: false, index });
  }
  return { shots: results, finalFramePath: previousFinalFrame };
}
