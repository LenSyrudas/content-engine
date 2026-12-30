#!/usr/bin/env node
// Phase 2 film proof for the RX 9070 XT (Windows 11 + ROCm 7.2.1).
// Usage:
//   node v4\scripts\film.mjs --check
//   node v4\scripts\film.mjs --install-runtime --install-models --accept-license
//   node v4\scripts\film.mjs --brief "A lighthouse keeper opens the lantern room door at dusk." --seconds 20
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngineRuntime } from '../server/engine-runtime.mjs';
import { createEngineSupervisor } from '../server/engine-supervisor.mjs';
import { runFilm } from '../server/film.mjs';
import { createModelStore, loadV4Manifest } from '../server/model-store.mjs';
import { createProjectStore } from '../server/project.mjs';
import { createPythonDownloader } from '../server/python-download.mjs';
import { planFilmDeterministic } from '../server/story.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const option = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const log = (message) => console.log(`[v4-film] ${message}`);

function usage() {
  console.log(`Content Engine v4 Phase 2 film proof

Usage (run from the extracted content-engine folder):
  node v4\\scripts\\film.mjs --check
  node v4\\scripts\\film.mjs --install-runtime --install-models --accept-license
  node v4\\scripts\\film.mjs --brief "A lighthouse keeper opens the lantern room door at dusk."

Options:
  --check              Print environment diagnostics and exit.
  --install-runtime    Install missing ROCm engine runtime steps (also picks up new requirements).
  --force-runtime      Reinstall the ROCm runtime from scratch.
  --install-models     Download/verify missing packs (Z-Image, LTX-2.5, ACE-Step 1.5, Kokoro).
  --accept-license     Accept the LTX-2.5 Community Licence for this run.
  --brief <text>       Story brief for the deterministic shot planner.
  --title <text>       Film title (default: derived from the brief).
  --seconds <n>        Target total duration (default 20).
  --shot-seconds <n>   Seconds per shot (default 5).
  --shots <n>          Exact number of shots (default: round(seconds / shot-seconds)).
  --aspect <ratio>     16:9 (default), 9:16, 1:1, 4:5 or 2.39:1.
  --seed <n>           Base seed (default 42).
  --loudness <target>  web (-14 LUFS, default), film (-16) or broadcast (-23).
  --no-music / --no-narration
  --data-dir <dir>     Default: %LOCALAPPDATA%\\ContentEngineV4 (must not contain spaces).
  --python <exe>       Python 3.12 interpreter to copy into the isolated engine runtime.

Environment: HF_TOKEN for the gated LTX-2.5 download.`);
}

function probePython(command, args) {
  const result = spawnSync(command, [...args, '-c', 'import sys, platform; print(sys.executable); print(platform.machine()); print(sys.version_info[0]); print(sys.version_info[1])'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  if (result.status !== 0 || !result.stdout) return { ok: false };
  const lines = result.stdout.trim().split(/\r?\n/).map((line) => line.trim());
  return { ok: true, path: lines[0], machine: lines[1], major: Number(lines[2]), minor: Number(lines[3]) };
}

function findPython(explicit) {
  const candidates = [];
  if (explicit) candidates.push({ label: `--python ${explicit}`, command: explicit, args: [] });
  if (process.env.CONTENT_ENGINE_PYTHON) candidates.push({ label: 'CONTENT_ENGINE_PYTHON', command: process.env.CONTENT_ENGINE_PYTHON, args: [] });
  const bundled = path.join(ROOT, '.runtime', 'python', 'python.exe');
  if (existsSync(bundled)) candidates.push({ label: 'bundled .runtime\\python', command: bundled, args: [] });
  candidates.push({ label: 'python on PATH', command: 'python', args: [] });
  candidates.push({ label: 'py -3.12 launcher', command: 'py', args: ['-3.12'] });
  for (const candidate of candidates) {
    const probe = probePython(candidate.command, candidate.args);
    if (probe.ok && probe.major === 3 && probe.minor === 12 && probe.machine === 'AMD64') return { path: probe.path, source: candidate.label };
  }
  return { path: null };
}

const explicitDataDir = option('data-dir', null);
const defaultDataRoot = path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'ContentEngineV4');
const legacyV4 = path.join(process.env.APPDATA || path.join(homedir(), 'AppData', 'Roaming'), 'Content Engine', 'workspace', 'v4');
const dataRoot = path.resolve(explicitDataDir || process.env.CONTENT_ENGINE_V4_DATA_DIR || defaultDataRoot);
if (flag('help') || argv.length === 0) { usage(); process.exit(0); }
if (!explicitDataDir && !process.env.CONTENT_ENGINE_V4_DATA_DIR && !flag('check') && !existsSync(path.join(dataRoot, 'v4')) && existsSync(legacyV4)) {
  try {
    mkdirSync(dataRoot, { recursive: true });
    renameSync(legacyV4, path.join(dataRoot, 'v4'));
  } catch (error) {
    log(`Could not migrate "${legacyV4}" to "${path.join(dataRoot, 'v4')}": ${error.message}`);
  }
}
const nodeMajor = Number(process.versions.node.split('.')[0]);
const python = findPython(option('python'));
const diagnostics = [`Node: ${process.version}`, `Python 3.12: ${python.path ? `${python.path} via ${python.source}` : 'NOT FOUND'}`, `data dir: ${dataRoot}`, `HF_TOKEN set: ${process.env.HF_TOKEN || process.env.HUGGING_FACE_HUB_TOKEN ? 'yes' : 'no'}`];
if (flag('check')) {
  for (const line of diagnostics) log(line);
  process.exit(nodeMajor >= 18 && python.path ? 0 : 1);
}

try {
  for (const line of diagnostics) log(line);
  if (nodeMajor < 18) throw new Error(`Node.js 18+ is required (found ${process.version}).`);
  if (!python.path) throw new Error('Python 3.12 (64-bit) was not found. Install Python 3.12 x64 or pass --python "C:\\Path\\To\\Python312\\python.exe".');
  if (process.platform !== 'win32') throw new Error('The v4 ROCm runtime target is Windows 11 x64.');
  if (/\s/.test(dataRoot)) throw new Error(`The data dir "${dataRoot}" contains a space. Use a space-free path such as --data-dir "C:\\ContentEngineV4".`);
  const manifest = await loadV4Manifest(path.join(ROOT, 'v4', 'models.json'));
  const store = createModelStore({ dataRoot, manifest, fallbackDownloader: createPythonDownloader({ python: python.path }) });
  const runtime = createEngineRuntime({ dataRoot, manifest, python: python.path, requirementsPath: path.join(ROOT, 'v4', 'engine', 'requirements.txt') });
  const supervisor = createEngineSupervisor({ dataRoot, runtime });
  try {
    let runtimeState = await runtime.state();
    if (!runtimeState.installed || flag('install-runtime')) {
      log('Preparing the GPU engine runtime (AMD ROCm or NVIDIA CUDA; new requirements are installed incrementally)…');
      let lastStage = '';
      runtimeState = await runtime.install({
        force: flag('force-runtime'),
        onProgress: (event) => {
          if (event.stage !== lastStage || event.percent === 100) { lastStage = event.stage; log(`  ${event.percent}% ${event.stage}: ${event.message}`); }
        },
      });
    }
    if (!runtimeState.installed) throw new Error('The v4 engine runtime is not installed. Re-run with --install-runtime.');
    if (!runtimeState.verified) throw new Error(`Runtime verification failed (${runtimeState.label || runtimeState.backend || 'GPU'}): ${runtimeState.verification?.error || 'unknown error'}`);

    for (const packId of ['z-image-turbo', 'ltx-2.5', 'ace-step-1.5', 'kokoro-82m']) {
      const pack = await store.packState(packId);
      if (pack.license?.requireAcceptance && !pack.licenseAccepted) {
        if (!flag('accept-license')) throw new Error(`Licence acceptance required for ${pack.label} (${pack.license.id}). Re-run with --accept-license after reading ${pack.license.url}.`);
        await store.acceptLicense(packId);
        log(`Accepted licence: ${pack.license.id}`);
      }
      if (pack.installed) continue;
      if (!flag('install-models')) {
        if (packId === 'ltx-2.5' || packId === 'z-image-turbo') throw new Error(`Model pack ${packId} is not installed. Re-run with --install-models.`);
        log(`Optional pack ${packId} is not installed; the film will continue without it.`);
        continue;
      }
      log(`Installing ${pack.label} (${(pack.totalBytes / 1024 ** 3).toFixed(1)} GB)…`);
      let lastPercent = -10;
      try {
        await store.installPack(packId, {
          onProgress: (event) => {
            if (event.percent - lastPercent >= 5 || event.stage === 'done') { lastPercent = event.percent; log(`  ${Math.round(event.percent)}% ${event.file || event.stage}`); }
          },
        });
      } catch (error) {
        if (error.code === 'GATED_REPOSITORY') throw new Error(`${error.message} Set HF_TOKEN first: $env:HF_TOKEN="hf_...".`);
        throw error;
      }
    }

    const brief = option('brief', 'A lighthouse stands on a stormy coast at dusk. The keeper climbs the stairs. At the lantern room he whispers "The light must not die." Thunder rolls over the waves.');
    const planned = planFilmDeterministic({
      brief,
      title: option('title', undefined),
      aspectRatio: option('aspect', '16:9'),
      targetSeconds: Number(option('seconds', '20')),
      secondsPerShot: Number(option('shot-seconds', '5')),
      shotCount: option('shots', null) === null ? null : Number(option('shots')),
      seed: Number(option('seed', '42')),
      takes: Number(option('takes', '1')),
    });
    log(`Planned "${planned.title}": ${planned.shots.length} shots, ${planned.shots.reduce((sum, shot) => sum + shot.seconds, 0)}s, ${planned.aspectRatio}, modes ${planned.shots.map((shot) => shot.mode).join(' → ')}`);
    const projects = createProjectStore({ dataRoot });
    const startedAll = Date.now();
    let lastStage = '';
    let lastPrinted = 0;
    const project = await runFilm({
      supervisor, store, dataRoot, projectStore: projects, spec: planned,
      options: {
        loudness: option('loudness', 'web'),
        music: !flag('no-music'), narration: !flag('no-narration'),
      },
      onStage: (event) => {
        if (!event.message) return;
        const now = Date.now();
        if (event.stage !== lastStage || now - lastPrinted > 5000) { lastStage = event.stage; lastPrinted = now; log(`[${event.stage}] ${event.message}`); }
      },
    });
    log(`Project: ${project.id}`);
    for (const shot of planned.shots) {
      const result = project.shots[shot.id];
      log(`  ${shot.id} (${shot.mode}, ${shot.seconds}s) ${result?.width}x${result?.height} ${result?.frames} frames in ${((result?.ms || 0) / 1000).toFixed(1)}s → ${result?.videoPath}`);
    }
    if (project.music) log(`  score: ${project.music.path} (${project.music.seconds}s, "${project.music.tags}")`);
    if (project.narration) log(`  narration: ${project.narration.segments.length} line(s) → ${project.narration.trackPath}`);
    if (project.mix) log(`  mix: ${project.mix.measuredIntegratedLUFS ?? 'n/a'} LUFS (target ${project.mix.loudnessTargetLUFS}), true peak ${project.mix.measuredTruePeakDBTP ?? 'n/a'} dBTP`);
    for (const file of project.delivery?.files || []) log(`  deliverable: ${path.join(projects.paths(project.id).deliveryDir, file.name)} (${(file.bytes / 1024 / 1024).toFixed(1)} MB, ${file.videoCodec})`);
    log(`Total ${((Date.now() - startedAll) / 1000).toFixed(1)}s`);
    log('PHASE 2 FILM PROOF PASSED');
  } finally {
    await supervisor.stop().catch(() => {});
  }
} catch (error) {
  console.error(`[v4-film] FAILED: ${error.message}`);
  process.exitCode = 1;
}
