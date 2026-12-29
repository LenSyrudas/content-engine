import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_ROOT = process.env.CONTENT_ENGINE_ENGINE_ROOT;
const PACKAGED_WORKFLOWS = ENGINE_ROOT ? path.resolve(ENGINE_ROOT, 'v4', 'engine', 'workflows') : null;
const WORKFLOW_DIR = PACKAGED_WORKFLOWS && existsSync(PACKAGED_WORKFLOWS) ? PACKAGED_WORKFLOWS : path.resolve(MODULE_DIR, '..', 'engine', 'workflows');

export async function loadWorkflowTemplate(name) {
  const file = path.join(WORKFLOW_DIR, name.endsWith('.json') ? name : `${name}.json`);
  return JSON.parse(await readFile(file, 'utf8'));
}

export function substituteWorkflow(value, replacements) {
  if (Array.isArray(value)) return value.map((item) => substituteWorkflow(item, replacements));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substituteWorkflow(item, replacements)]));
  }
  if (typeof value === 'string') {
    for (const [key, replacement] of Object.entries(replacements)) {
      const token = `{{${key}}}`;
      if (value === token) return replacement;
      value = value.replaceAll(token, String(replacement));
    }
  }
  return value;
}

// LTX-2.5 native frames live on the 8n+1 grid at 24 fps.
export function ltxFramesForSeconds(seconds, fps = 24) {
  const raw = Math.max(1, Math.round(Number(seconds) * fps));
  return Math.max(9, Math.round((raw - 1) / 8) * 8 + 1);
}

export async function renderZImageTurbo({ prompt, width = 1024, height = 1024, seed = 42, filenamePrefix = 'v4/keyframe' }) {
  if (!String(prompt || '').trim()) throw new Error('A prompt is required for Z-Image-Turbo.');
  for (const [name, value] of [['width', width], ['height', height]]) {
    if (!Number.isInteger(value) || value < 64 || value > 2048 || value % 16 !== 0) throw new Error(`Z-Image-Turbo ${name} must be a multiple of 16 between 64 and 2048.`);
  }
  const template = await loadWorkflowTemplate('z-image-turbo');
  return {
    graph: substituteWorkflow(template, { prompt: String(prompt), width, height, seed: Math.trunc(seed), filename_prefix: filenamePrefix }),
    outputNodeId: '10',
  };
}

export async function renderLtx25T2v({
  prompt, negativePrompt = 'blurry, low quality, distorted, static image, text, watermark', width = 1280, height = 704,
  seconds = 5, seed = 42, filenamePrefix = 'v4/shot', videoCfg = 1, audioCfg = 1, fps = 24,
}) {
  if (!String(prompt || '').trim()) throw new Error('A prompt is required for LTX-2.5.');
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > 15) throw new Error('LTX-2.5 clip duration must be between 1 and 15 seconds.');
  // Stage 1 samples at half the output resolution; the spatial upscaler doubles it for stage 2.
  const latentWidth = Math.max(64, Math.round(width / 64) * 32);
  const latentHeight = Math.max(64, Math.round(height / 64) * 32);
  const frames = ltxFramesForSeconds(seconds, fps);
  const template = await loadWorkflowTemplate('ltx-2.5-t2v');
  return {
    graph: substituteWorkflow(template, {
      prompt: String(prompt), negative_prompt: String(negativePrompt),
      latent_width: latentWidth, latent_height: latentHeight, frames, fps,
      seed: Math.trunc(seed), video_cfg: videoCfg, audio_cfg: audioCfg, filename_prefix: filenamePrefix,
    }),
    outputWidth: latentWidth * 2,
    outputHeight: latentHeight * 2,
    frames,
    outputNodeId: '29',
  };
}

export async function renderLtx25I2v({
  prompt, negativePrompt = 'blurry, low quality, distorted, static image, text, watermark', imageName,
  width = 1280, height = 704, seconds = 5, seed = 42, filenamePrefix = 'v4/shot-i2v',
  videoCfg = 1, audioCfg = 1, fps = 24, firstFrameStrength = 0.7,
}) {
  if (!String(prompt || '').trim()) throw new Error('A prompt is required for LTX-2.5.');
  if (!String(imageName || '').trim()) throw new Error('An input image filename is required for LTX-2.5 image-to-video.');
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > 15) throw new Error('LTX-2.5 clip duration must be between 1 and 15 seconds.');
  const strength = Math.min(1, Math.max(0, Number(firstFrameStrength)));
  const latentWidth = Math.max(64, Math.round(width / 64) * 32);
  const latentHeight = Math.max(64, Math.round(height / 64) * 32);
  const frames = ltxFramesForSeconds(seconds, fps);
  const template = await loadWorkflowTemplate('ltx-2.5-i2v');
  return {
    graph: substituteWorkflow(template, {
      prompt: String(prompt), negative_prompt: String(negativePrompt), image_name: String(imageName),
      latent_width: latentWidth, latent_height: latentHeight, frames, fps, seed: Math.trunc(seed),
      video_cfg: videoCfg, audio_cfg: audioCfg, filename_prefix: filenamePrefix, first_frame_strength: strength,
    }),
    outputWidth: latentWidth * 2,
    outputHeight: latentHeight * 2,
    frames,
    outputNodeId: '32',
  };
}

export async function renderLtx25Flf2v({
  prompt, negativePrompt = 'blurry, low quality, distorted, static image, text, watermark', firstImageName, lastImageName,
  width = 1280, height = 704, seconds = 5, seed = 42, filenamePrefix = 'v4/shot-flf2v',
  videoCfg = 1, audioCfg = 1, fps = 24, firstGuideStrength = 0.7, lastGuideStrength = 0.7,
}) {
  if (!String(prompt || '').trim()) throw new Error('A prompt is required for LTX-2.5.');
  if (!String(firstImageName || '').trim() || !String(lastImageName || '').trim()) throw new Error('First and last input image filenames are required for LTX-2.5 FLF2V.');
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > 15) throw new Error('LTX-2.5 clip duration must be between 1 and 15 seconds.');
  // FLF2V is a single full-resolution stage; LTX-2.5 output dimensions are multiples of 32.
  const outputWidth = Math.max(64, Math.round(width / 32) * 32);
  const outputHeight = Math.max(64, Math.round(height / 32) * 32);
  const frames = ltxFramesForSeconds(seconds, fps);
  const clampStrength = (value, fallback) => Math.min(10, Math.max(0, Number.isFinite(Number(value)) ? Number(value) : fallback));
  const template = await loadWorkflowTemplate('ltx-2.5-flf2v');
  return {
    graph: substituteWorkflow(template, {
      prompt: String(prompt), negative_prompt: String(negativePrompt),
      first_image_name: String(firstImageName), last_image_name: String(lastImageName),
      width: outputWidth, height: outputHeight, frames, fps, seed: Math.trunc(seed),
      video_cfg: videoCfg, audio_cfg: audioCfg, filename_prefix: filenamePrefix,
      first_guide_strength: clampStrength(firstGuideStrength, 0.7), last_guide_strength: clampStrength(lastGuideStrength, 0.7),
    }),
    outputWidth,
    outputHeight,
    frames,
    outputNodeId: '25',
  };
}

export async function renderAceStepScore({
  tags, lyrics = '', seconds = 20, seed = 42, bpm = 100, timesignature = '4', language = 'en',
  keyscale = 'C major', filenamePrefix = 'v4/score-ace-step',
}) {
  if (!String(tags || '').trim()) throw new Error('Music tags are required for ACE-Step 1.5.');
  if (!Number.isFinite(seconds) || seconds < 5 || seconds > 300) throw new Error('ACE-Step 1.5 score length must be between 5 and 300 seconds.');
  const signature = String(timesignature);
  if (!['2', '3', '4', '6'].includes(signature)) throw new Error(`ACE-Step 1.5 timesignature must be one of 2, 3, 4, 6 (got ${signature}).`);
  const bpmValue = Math.min(300, Math.max(10, Math.round(Number(bpm) || 100)));
  const template = await loadWorkflowTemplate('ace-step-1.5');
  return {
    graph: substituteWorkflow(template, {
      tags: String(tags), lyrics: String(lyrics || ''), seconds: Math.round(Number(seconds) * 100) / 100,
      seed: Math.trunc(seed), bpm: bpmValue, timesignature: signature, language: String(language || 'en'),
      keyscale: String(keyscale || 'C major'), filename_prefix: filenamePrefix,
    }),
    outputNodeId: '10',
    seconds: Math.round(Number(seconds) * 100) / 100,
    bpm: bpmValue,
  };
}

const DFR_TEMPORAL_NODES = ['7', '41', '42', '43', '44', '45', '46', '47', '48', '49', '50', '51', '52', '53', '54', '55'];

/**
 * LTX-2.5 DFR (Diffusion Fidelity Rendering): half-res stage 1 with generated detailing keyframes,
 * spatial x2 stage 2 with the pixel-spatial upscaler IC-LoRA + half-res latent guide, and an optional
 * temporal x2 stage 3 (48 fps) with keyframes pinned as guides and audio frozen.
 */
export async function renderLtx25Dfr({
  prompt, negativePrompt = 'blurry, low quality, distorted, static image, text, watermark',
  imageName, width = 1280, height = 704, seconds = 5, seed = 42, filenamePrefix = 'v4/shot-dfr',
  cfg = 1, fps = 24, imageStrength = 1, temporalUpscale = false,
  videoVae = 'ltx-2.5-video-vae-bf16.safetensors',
  loraName = 'ltx-2.5-22b-ic-lora-pixel-spatial-upscaler-x2-1.0.safetensors', loraStrength = 1,
}) {
  if (!String(prompt || '').trim()) throw new Error('A prompt is required for LTX-2.5 DFR.');
  if (!String(imageName || '').trim()) throw new Error('An input image filename is required for LTX-2.5 DFR.');
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > 15) throw new Error('LTX-2.5 clip duration must be between 1 and 15 seconds.');
  for (const [name, value] of [['width', width], ['height', height]]) {
    if (!Number.isInteger(value) || value < 256 || value > 2048 || value % 64 !== 0) throw new Error(`LTX-2.5 DFR ${name} must be a multiple of 64 between 256 and 2048.`);
  }
  const frames = ltxFramesForSeconds(seconds, fps);
  const template = await loadWorkflowTemplate('ltx-2.5-dfr');
  const graph = substituteWorkflow(template, {
    prompt: String(prompt), negative_prompt: String(negativePrompt), image_name: String(imageName),
    width, height, latent_width: width / 2, latent_height: height / 2, frames, fps, fps2: fps * 2,
    seed: Math.trunc(seed), cfg, image_strength: Math.min(1, Math.max(0, Number(imageStrength))),
    output_fps: temporalUpscale ? fps * 2 : fps, filename_prefix: filenamePrefix,
    video_vae: videoVae, lora_name: loraName, lora_strength: loraStrength,
  });
  if (!temporalUpscale) {
    for (const id of DFR_TEMPORAL_NODES) delete graph[id];
    graph['90'].inputs.samples = ['40', 2];
  }
  return {
    graph, outputWidth: width, outputHeight: height, frames,
    outputFrames: temporalUpscale ? frames * 2 - 1 : frames,
    fps: temporalUpscale ? fps * 2 : fps, outputNodeId: '93', temporalUpscale,
  };
}

export function workflowLinks(graph) {
  const links = [];
  for (const [id, node] of Object.entries(graph || {})) {
    for (const [name, value] of Object.entries(node?.inputs || {})) {
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && Number.isInteger(value[1])) {
        links.push({ from: value[0], slot: value[1], to: id, input: name });
      }
    }
  }
  return links;
}
