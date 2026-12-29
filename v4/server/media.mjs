import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, '..', '..');
const SCRIPT_DIR = path.resolve(MODULE_DIR, '..', 'engine');

function extractScriptPath() {
  const engineRoot = process.env.CONTENT_ENGINE_ENGINE_ROOT;
  if (engineRoot) {
    const candidate = path.resolve(engineRoot, 'v4', 'engine', 'extract_last_frame.py');
    if (existsSync(candidate)) return candidate;
  }
  return path.join(SCRIPT_DIR, 'extract_last_frame.py');
}

function ffmpegFromBinaries(binaries) {
  if (!existsSync(binaries)) return null;
  try {
    const match = readdirSync(binaries).find((name) => /^ffmpeg.*(\.exe)?$/i.test(name) && !/\.dll$/i.test(name));
    return match ? path.join(binaries, match) : null;
  } catch {
    return null;
  }
}

export function findFfmpeg({ roots = [process.env.CONTENT_ENGINE_ENGINE_ROOT, REPO_ROOT].filter(Boolean), python = null } = {}) {
  const configured = process.env.CONTENT_ENGINE_FFMPEG;
  if (configured && existsSync(configured)) return configured;
  const candidates = [];
  // imageio-ffmpeg bundled in the v4 engine env (Lib/site-packages/imageio_ffmpeg/binaries).
  if (python) candidates.push(path.join(path.dirname(python), 'Lib', 'site-packages', 'imageio_ffmpeg', 'binaries'));
  for (const root of roots) {
    candidates.push(path.join(root, '.deps', 'imageio_ffmpeg', 'binaries'));
    candidates.push(path.join(root, 'Lib', 'site-packages', 'imageio_ffmpeg', 'binaries'));
  }
  for (const binaries of candidates) {
    const found = ffmpegFromBinaries(binaries);
    if (found) return found;
  }
  const finder = process.platform === 'win32' ? ['where', ['ffmpeg']] : ['which', ['ffmpeg']];
  const result = spawnSync(finder[0], finder[1], { encoding: 'utf8', windowsHide: true });
  if (result.status === 0) {
    const first = result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    if (first && existsSync(first)) return first;
  }
  return null;
}

function runProcess(command, args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-2000); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
    signal?.addEventListener('abort', () => { if (child.exitCode === null) child.kill(); }, { once: true });
  });
}

/**
 * Extracts the final decoded frame of a video as a PNG (used to anchor the next shot's first frame).
 * Prefers FFmpeg when present; otherwise uses the bundled engine Python (PyAV + Pillow), which is
 * always installed with the v4 runtime.
 */
export async function extractLastFrame(videoPath, outputPath, { ffmpeg = findFfmpeg(), python = null, signal } = {}) {
  if (!ffmpeg && !python) throw new Error('No frame extractor is available: FFmpeg was not found and no engine Python was provided.');
  await mkdir(path.dirname(outputPath), { recursive: true });
  if (ffmpeg) {
    // With -update 1 FFmpeg overwrites the single output image for each decoded frame after the
    // seek, so the file left on disk is the last frame of the clip.
    let lastError = '';
    for (const seek of ['-0.15', '-0.5', '-1.0']) {
      await rm(outputPath, { force: true });
      const args = ['-y', '-hide_banner', '-loglevel', 'error', '-sseof', seek, '-i', videoPath, '-update', '1', '-q:v', '2', outputPath];
      const result = await runProcess(ffmpeg, args, signal);
      if (result.code === 0 && existsSync(outputPath)) return outputPath;
      lastError = result.stderr.trim() || `exit ${result.code}`;
    }
    if (!python) throw new Error(`FFmpeg could not extract the last frame from ${videoPath}: ${lastError}`);
  }
  await rm(outputPath, { force: true });
  const result = await runProcess(python, [extractScriptPath(), videoPath, outputPath], signal);
  if (result.code === 0 && existsSync(outputPath)) return outputPath;
  throw new Error(`The engine Python could not extract the last frame from ${videoPath}: ${(result.stderr || `exit ${result.code}`).trim().slice(-600)}`);
}
