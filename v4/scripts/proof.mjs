#!/usr/bin/env node
// Phase 1/2 proof for the RX 9070 XT (Windows 11 + ROCm 7.2.1).
// Usage:
//   node v4\scripts\proof.mjs --check
//   node v4\scripts\proof.mjs --install-runtime --install-models --accept-license
//   node v4\scripts\proof.mjs --sequence        (keyframe -> I2V shot -> continuous FLF2V shot)
// Environment: HF_TOKEN for the gated LTX-2.5 download (after accepting its licence on HuggingFace).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngineRuntime } from '../server/engine-runtime.mjs';
import { createEngineSupervisor } from '../server/engine-supervisor.mjs';
import { createModelStore, loadV4Manifest } from '../server/model-store.mjs';
import { createPythonDownloader } from '../server/python-download.mjs';
import { runSequence } from '../server/scene.mjs';
import { renderLtx25T2v, renderZImageTurbo } from '../server/workflows.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const option = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const log = (message) => console.log(`[v4-proof] ${message}`);

function usage() {
  console.log(`Content Engine v4 Phase 1 proof

Usage (run from the extracted content-engine folder):
  node v4\\scripts\\proof.mjs --check
  node v4\\scripts\\proof.mjs --install-runtime --install-models --accept-license

Options:
  --check            Print environment diagnostics and exit (nothing is installed).
  --install-runtime  Install missing ROCm engine runtime steps (completed steps are reused).
  --force-runtime    Reinstall the ROCm wheels, requirements and engine from scratch.
  --install-models   Download/verify missing model packs.
  --accept-license   Accept the LTX-2.5 Community Licence for this run.
  --sequence         Phase 2.1 proof: 2-shot continuous sequence (keyframe -> I2V shot, then
                     previous final frame -> FLF2V shot) instead of the single T2V shot.
  --data-dir <dir>   Where engine/models live. Default: %LOCALAPPDATA%\\ContentEngineV4
                     (must not contain spaces — ROCm's offload-arch fails on such paths).
  --python <exe>     Python 3.12 interpreter to copy into the isolated engine runtime.
  --seconds <n>      LTX-2.5 clip length (default 5).
  --seed <n>         Seed (default 42).
  --keyframe-prompt / --shot-prompt / --width / --height / --keyframe-width / --keyframe-height

Environment:
  HF_TOKEN           HuggingFace read token (required for the gated LTX-2.5 repo).`);
}

function probePython(command, args) {
  const result = spawnSync(command, [...args, '-c', 'import sys, platform; print(sys.executable); print(platform.machine()); print(sys.version_info[0]); print(sys.version_info[1]); print(platform.architecture()[0])'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  if (result.status !== 0 || !result.stdout) return { ok: false, reason: (result.error?.message || result.stderr || 'not runnable').trim().slice(0, 200) };
  const lines = result.stdout.trim().split(/\r?\n/).map((line) => line.trim());
  return { ok: true, path: lines[0], machine: lines[1], major: Number(lines[2]), minor: Number(lines[3]), bits: lines[4] };
}

function findPython(explicit) {
  const candidates = [];
  if (explicit) candidates.push({ label: `--python ${explicit}`, command: explicit, args: [] });
  if (process.env.CONTENT_ENGINE_PYTHON) candidates.push({ label: 'CONTENT_ENGINE_PYTHON', command: process.env.CONTENT_ENGINE_PYTHON, args: [] });
  const bundled = path.join(ROOT, '.runtime', 'python', 'python.exe');
  if (existsSync(bundled)) candidates.push({ label: 'bundled .runtime\\python', command: bundled, args: [] });
  candidates.push({ label: 'python on PATH', command: 'python', args: [] });
  candidates.push({ label: 'py -3.12 launcher', command: 'py', args: ['-3.12'] });
  const tried = [];
  for (const candidate of candidates) {
    const probe = probePython(candidate.command, candidate.args);
    if (!probe.ok) { tried.push(`${candidate.label}: ${probe.reason}`); continue; }
    if (probe.major !== 3 || probe.minor !== 12 || probe.machine !== 'AMD64') {
      tried.push(`${candidate.label}: found Python ${probe.major}.${probe.minor} ${probe.machine} at ${probe.path} (need 3.12 AMD64)`);
      continue;
    }
    return { path: probe.path, version: `${probe.major}.${probe.minor}`, source: candidate.label, tried };
  }
  return { path: null, tried };
}

const explicitDataDir = option('data-dir', null);
const defaultDataRoot = path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'ContentEngineV4');
const legacyV4 = path.join(process.env.APPDATA || path.join(homedir(), 'AppData', 'Roaming'), 'Content Engine', 'workspace', 'v4');
const dataRoot = path.resolve(explicitDataDir || process.env.CONTENT_ENGINE_V4_DATA_DIR || defaultDataRoot);
const installRuntime = flag('install-runtime');
const forceRuntime = flag('force-runtime');
const installModels = flag('install-models');
const acceptLicense = flag('accept-license');

if (flag('help') || argv.length === 0) { usage(); process.exit(0); }
// One-time migration: earlier alpha builds installed the runtime under a data root containing a
// space ("Content Engine"), which breaks ROCm's offload-arch.exe. Move the existing v4 folder to
// the space-free default so the installed wheels/engine are reused.
if (!explicitDataDir && !process.env.CONTENT_ENGINE_V4_DATA_DIR && !flag('check') && !existsSync(path.join(dataRoot, 'v4')) && existsSync(legacyV4)) {
  try {
    mkdirSync(dataRoot, { recursive: true });
    renameSync(legacyV4, path.join(dataRoot, 'v4'));
    console.log(`[v4-proof] Moved existing v4 engine runtime from "${legacyV4}" to the space-free path "${path.join(dataRoot, 'v4')}". Because pip entry-point launchers embed the old path, run once with --force-runtime if GPU verification reports offload-arch failure.`);
  } catch (error) {
    console.error(`[v4-proof] Could not move the existing v4 runtime from "${legacyV4}" to "${path.join(dataRoot, 'v4')}": ${error.message}. Move the folder manually (no running process should use it).`);
  }
}

const nodeMajor = Number(process.versions.node.split('.')[0]);
const python = findPython(option('python'));
const diagnostics = [
  `cwd: ${process.cwd()}`,
  `script folder: ${ROOT} (${existsSync(path.join(ROOT, 'v4', 'models.json')) ? 'v4 manifest found' : 'v4 manifest MISSING — extract the zip fully and run from the content-engine folder'})`,
  `Node: ${process.version} (${process.platform} ${process.arch})${nodeMajor >= 18 ? '' : ' — Node.js 18+ required (22 LTS recommended)'}`,
  `Python 3.12: ${python.path ? `${python.path} via ${python.source}` : 'NOT FOUND'}`,
  ...(python.path ? [] : ['  tried:', ...python.tried.map((line) => `    - ${line}`)]),
  `data dir: ${dataRoot}`,
  `HF_TOKEN set: ${process.env.HF_TOKEN || process.env.HUGGING_FACE_HUB_TOKEN ? 'yes' : 'no'}`,
];
if (flag('check')) {
  for (const line of diagnostics) log(line);
  process.exit(nodeMajor >= 18 && python.path ? 0 : 1);
}

try {
  for (const line of diagnostics) log(line);
  if (nodeMajor < 18) throw new Error(`Node.js 18+ is required (found ${process.version}). Install Node.js 22 LTS from nodejs.org.`);
  if (!python.path) throw new Error(`Python 3.12 (64-bit) was not found. Install Python 3.12 x64 from python.org (tick "Add python.exe to PATH") or pass --python "C:\\Path\\To\\Python312\\python.exe". Tried: ${python.tried.join(' | ')}`);
  if (process.platform !== 'win32') throw new Error('The v4 ROCm runtime target is Windows 11 x64.');
  if (/\s/.test(dataRoot)) throw new Error(`The data dir "${dataRoot}" contains a space. ROCm's offload-arch.exe on Windows fails on paths with spaces, so use a space-free path such as --data-dir "C:\\ContentEngineV4" (or omit --data-dir to use the default ${defaultDataRoot}).`);

  const manifest = await loadV4Manifest(path.join(ROOT, 'v4', 'models.json'));
  const store = createModelStore({ dataRoot, manifest, fallbackDownloader: createPythonDownloader({ python: python.path }) });
  const runtime = createEngineRuntime({ dataRoot, manifest, python: python.path, requirementsPath: path.join(ROOT, 'v4', 'engine', 'requirements.txt') });
  const supervisor = createEngineSupervisor({ dataRoot, runtime });
  const keyframePrompt = option('keyframe-prompt', 'Photorealistic cinematic film still of a lighthouse on a stormy coast at dusk, rain, dramatic natural light, 35mm, detailed skin and texture');
  const shotPrompt = option('shot-prompt', 'Cinematic live-action shot, the lighthouse beam sweeps through heavy rain as waves crash against the rocks, handheld camera slowly pushes in, storm wind and distant thunder');
  const seconds = Number(option('seconds', '5'));
  const seed = Number(option('seed', '42'));

  try {
    log(`manifest runtimes: ${Object.keys(manifest.runtimes || { rocm: manifest.runtime }).join(', ')} · Python ${manifest.runtime.python} · engine ${manifest.runtime.engine.version}`);
    let runtimeState = await runtime.state();
    if (!runtimeState.installed || installRuntime) {
      log('Installing PyTorch for the detected GPU (AMD ROCm or NVIDIA CUDA) + pinned engine (several GB, one time)…');
      let lastStage = '';
      runtimeState = await runtime.install({
        force: forceRuntime,
        onProgress: (event) => {
          if (event.stage !== lastStage || event.percent === 100) {
            lastStage = event.stage;
            log(`  ${event.percent}% ${event.stage}: ${event.message}`);
          }
        },
      });
    }
    if (!runtimeState.installed) throw new Error('The v4 engine runtime is not installed. Re-run with --install-runtime.');
    if (!runtimeState.verified) {
      log(`Runtime verification failed: ${runtimeState.verification?.error || 'unknown error'}`);
      throw new Error(`PyTorch could not use the GPU (${runtimeState.label || runtimeState.backend || 'GPU'}). Check ${runtimeState.driver || 'the GPU driver'} and the ${runtimeState.gpu || 'GPU'} installation.`);
    }
    log(`Runtime OK: ${runtimeState.verification?.output || 'verified'}`);

    for (const packId of ['z-image-turbo', 'ltx-2.5']) {
      const pack = await store.packState(packId);
      if (pack.license?.requireAcceptance && !pack.licenseAccepted) {
        if (!acceptLicense) throw new Error(`Licence acceptance required for ${pack.label} (${pack.license.id}). Re-run with --accept-license after reading ${pack.license.url}.`);
        await store.acceptLicense(packId);
        log(`Accepted licence: ${pack.license.id}`);
      }
      if (!pack.installed) {
        if (!installModels) throw new Error(`Model pack ${packId} is not installed. Re-run with --install-models.`);
        log(`Installing ${pack.label} (${(pack.totalBytes / 1024 ** 3).toFixed(1)} GB)…`);
        let lastPercent = -10;
        try {
          await store.installPack(packId, {
            onProgress: (event) => {
              if (event.percent - lastPercent >= 5 || event.stage === 'done') {
                lastPercent = event.percent;
                log(`  ${Math.round(event.percent)}% ${event.file || event.stage}`);
              }
            },
          });
        } catch (error) {
          if (error.code === 'GATED_REPOSITORY') throw new Error(`${error.message} Set HF_TOKEN in this terminal first: set HF_TOKEN=hf_... (or in PowerShell: $env:HF_TOKEN="hf_...").`);
          throw error;
        }
        const verified = await store.verifyPack(packId, { fullHash: false });
        if (!verified.ok) throw new Error(`Pack ${packId} failed verification: ${JSON.stringify(verified.files.filter((file) => !file.ok))}`);
      }
    }

    log('Starting hidden engine…');
    const engine = await supervisor.start();
    log(`Engine ready on ${engine.endpoint}`);

    if (flag('sequence')) {
      const sequenceStarted = Date.now();
      const width = Number(option('width', '1280'));
      const height = Number(option('height', '704'));
      log('Phase 2.1 sequence proof: shot 1 = keyframe → I2V; shot 2 = shot 1 final frame → FLF2V…');
      const result = await runSequence({
        supervisor, store, width, height,
        shots: [
          { id: 'shot-1', mode: 'i2v', keyframePrompt, prompt: shotPrompt, seconds, seed },
          {
            id: 'shot-2', mode: 'continuous', seed: seed + 1, seconds,
            lastFramePrompt: option('last-frame-prompt', 'Photorealistic cinematic film still on the same stormy coast at dusk, the lighthouse door open with warm light spilling out, same framing and lighting, rain'),
            prompt: option('continuation-prompt', 'Continuous live-action shot, the lighthouse keeper pushes the door open and steps out into the rain, camera slowly pushes in, storm wind and distant thunder'),
          },
        ],
        onStage: ({ stage, shotId, message }) => log(`[${stage}${shotId ? ` ${shotId}` : ''}] ${message}`),
      });
      for (const shot of result.shots) {
        log(`${shot.id} (${shot.mode}) done in ${(shot.ms / 1000).toFixed(1)}s (${shot.width}x${shot.height}, ${shot.frames} frames): ${JSON.stringify(shot.files)}`);
        log(`  video: ${shot.videoPath}`);
        log(`  last frame: ${shot.finalFramePath}`);
      }
      log(`Sequence total ${((Date.now() - sequenceStarted) / 1000).toFixed(1)}s · outputs in ${engine.outputDir}`);
      log('PHASE 2.1 SEQUENCE PROOF PASSED');
    } else {
      log('Z-Image-Turbo keyframe…');
      const keyframeStarted = Date.now();
      const keyframe = await renderZImageTurbo({
        prompt: keyframePrompt, width: Number(option('keyframe-width', '1024')), height: Number(option('keyframe-height', '576')), seed, filenamePrefix: 'v4/proof-keyframe',
      });
      const keyframeResult = await supervisor.runPrompt(keyframe.graph, { timeoutMs: 10 * 60 * 1000 });
      log(`Keyframe done in ${((Date.now() - keyframeStarted) / 1000).toFixed(1)}s: ${JSON.stringify(keyframeResult.record.outputs)}`);

      log(`LTX-2.5 T2V shot (${seconds}s with native audio)…`);
      const shotStarted = Date.now();
      const shot = await renderLtx25T2v({ prompt: shotPrompt, seconds, seed, filenamePrefix: 'v4/proof-shot', width: Number(option('width', '1280')), height: Number(option('height', '704')) });
      const shotResult = await supervisor.runPrompt(shot.graph, { timeoutMs: 30 * 60 * 1000 });
      log(`Shot done in ${((Date.now() - shotStarted) / 1000).toFixed(1)}s (${shot.outputWidth}x${shot.outputHeight}, ${shot.frames} frames, 24fps + audio): ${JSON.stringify(shotResult.record.outputs)}`);
      log(`Outputs are in: ${engine.outputDir}`);
      log('PHASE 1 PROOF PASSED');
    }
  } finally {
    await supervisor.stop().catch(() => {});
  }
} catch (error) {
  console.error(`[v4-proof] FAILED: ${error.message}`);
  process.exitCode = 1;
}
