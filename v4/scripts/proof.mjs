#!/usr/bin/env node
// Phase 1 proof for the RX 9070 XT (ROCm): Linux-style CLI is not supported; run on Windows.
// Usage:
//   node v4/scripts/proof.mjs --install-runtime --install-models --accept-license
// Environment: HF_TOKEN for the gated LTX-2.5 download (after accepting its licence on HuggingFace).
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngineRuntime } from '../server/engine-runtime.mjs';
import { createEngineSupervisor } from '../server/engine-supervisor.mjs';
import { createModelStore, loadV4Manifest } from '../server/model-store.mjs';
import { renderLtx25T2v, renderZImageTurbo } from '../server/workflows.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const option = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};

const dataRoot = path.resolve(option('data-dir', process.env.CONTENT_ENGINE_V4_DATA_DIR || path.join(process.env.APPDATA || homedir(), 'Content Engine', 'workspace')));
const bundledPython = path.join(ROOT, '.runtime', 'python', 'python.exe');
const python = option('python', process.env.CONTENT_ENGINE_PYTHON || (existsSync(bundledPython) ? bundledPython : 'python'));
const installRuntime = flag('install-runtime');
const installModels = flag('install-models');
const acceptLicense = flag('accept-license');
const keyframePrompt = option('keyframe-prompt', 'Photorealistic cinematic film still of a lighthouse on a stormy coast at dusk, rain, dramatic natural light, 35mm, detailed skin and texture');
const shotPrompt = option('shot-prompt', 'Cinematic live-action shot, the lighthouse beam sweeps through heavy rain as waves crash against the rocks, handheld camera slowly pushes in, storm wind and distant thunder');
const seconds = Number(option('seconds', '5'));
const seed = Number(option('seed', '42'));

const manifest = await loadV4Manifest(path.join(ROOT, 'v4', 'models.json'));
const store = createModelStore({ dataRoot, manifest });
const runtime = createEngineRuntime({ dataRoot, manifest, python, requirementsPath: path.join(ROOT, 'v4', 'engine', 'requirements.txt') });
const supervisor = createEngineSupervisor({ dataRoot, runtime });

function log(message) { console.log(`[v4-proof] ${message}`); }

try {
  log(`data root: ${dataRoot}`);
  log(`manifest target: ${manifest.runtime.gpu} · Python ${manifest.runtime.python} · ROCm ${manifest.runtime.id}`);
  if (process.platform !== 'win32') throw new Error('The v4 ROCm runtime target is Windows 11 x64.');

  let runtimeState = await runtime.state();
  if (!runtimeState.installed || installRuntime) {
    log('Installing ROCm 7.2.1 PyTorch + pinned engine (several GB, one time)…');
    let lastStage = '';
    runtimeState = await runtime.install({
      force: installRuntime,
      onProgress: (event) => {
        if (event.stage !== lastStage || event.percent === 100) {
          lastStage = event.stage;
          log(`  ${event.percent}% ${event.stage}: ${event.message}`);
        }
      },
    });
  }
  if (!runtimeState.installed) throw new Error('The ROCm engine runtime is not installed. Re-run with --install-runtime.');
  if (!runtimeState.verified) {
    log(`Runtime verification failed: ${runtimeState.verification?.error || 'unknown error'}`);
    throw new Error('ROCm PyTorch could not use the GPU. Check the AMD driver (26.2.2+) and the RX 9070 XT installation.');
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
      await store.installPack(packId, {
        onProgress: (event) => {
          if (event.percent - lastPercent >= 5 || event.stage === 'done') {
            lastPercent = event.percent;
            log(`  ${Math.round(event.percent)}% ${event.file || event.stage}`);
          }
        },
      });
      const verified = await store.verifyPack(packId, { fullHash: false });
      if (!verified.ok) throw new Error(`Pack ${packId} failed verification: ${JSON.stringify(verified.files.filter((file) => !file.ok))}`);
    }
  }

  log('Starting hidden engine…');
  const engine = await supervisor.start();
  log(`Engine ready on ${engine.endpoint}`);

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
} catch (error) {
  console.error(`[v4-proof] FAILED: ${error.message}`);
  process.exitCode = 1;
} finally {
  await supervisor.stop().catch(() => {});
}
