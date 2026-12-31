#!/usr/bin/env node
// Builds a self-contained offline kit for Content Engine v4: verified model files, the ROCm/PyPI
// wheelhouse, the ComfyUI engine zip, get-pip.py and (optionally) a copy of the portable exe.
// Copy the output folder to a USB drive; on another PC launch the exe next to bundle.json.
//
// Usage (from an extracted Content Engine source folder on the machine that already has the models):
//   node v4\scripts\export-offline.mjs --out E:\ContentEngineOffline --packs all --exe release\ContentEngine-4.0.0-alpha.16.exe
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readdirSync, statSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { detectGpuBackend } from '../server/gpu.mjs';
import { loadV4Manifest } from '../server/model-store.mjs';
import { decodeWheelFileName, OFFLINE_SCHEMA } from '../server/offline.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const option = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const log = (message) => console.log(`[offline] ${message}`);
const warn = (message) => console.warn(`[offline] ${message}`);
const formatBytes = (bytes) => {
  const value = Number(bytes) || 0;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${Math.round(value / 1024 ** 2)} MB`;
  return `${Math.round(value / 1024)} KB`;
};

function usage() {
  console.log(`Content Engine v4 offline kit builder

Usage:
  node v4\\scripts\\export-offline.mjs --out <folder> [options]

Options:
  --out <folder>       Destination folder (contains bundle.json, models/, wheels/, comfyui zip).
  --packs <list>       "all" (default) or comma-separated pack ids: z-image-turbo, ltx-2.5,
                       ltx-2.5-refine, ace-step-1.5, kokoro-82m, writer-qwen3-8b.
  --exe <file>         Copy this portable ContentEngine exe into the output folder (ready-to-copy kit).
  --data-dir <folder>  Source v4 data dir (default: %LOCALAPPDATA%\\ContentEngineV4).
  --backend <name>     GPU wheelhouses to include: all (default: AMD rocm + NVIDIA cuda, so one kit
                       works on either PC), auto (this PC's GPU only), cuda, or rocm.
  --python <exe>       Python 3.12 interpreter used for pip download (default: installed engine env).
  --manifest <file>    Override v4/models.json (tests).
  --skip-wheels        Do not build the runtime wheelhouse / get-pip.py (models only kit).
  --skip-engine        Do not copy/download the ComfyUI engine zip.
  --verify             Re-hash model files (SHA-256 where the manifest provides it) when copying.
  --help`);
}

async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function copyWithProgress(source, target, onProgress = null) {
  await mkdir(path.dirname(target), { recursive: true });
  const part = `${target}.part`;
  let copied = 0;
  let lastReport = 0;
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      copied += chunk.length;
      const now = Date.now();
      if (now - lastReport > 1000) { lastReport = now; onProgress?.(copied); }
      callback(null, chunk);
    },
  });
  await pipeline(createReadStream(source), counter, createWriteStream(part));
  await rm(target, { force: true });
  await rename(part, target);
  return copied;
}

function findPython312(explicit, dataRoot, runtimeProfile, allProfiles = []) {
  const candidates = [];
  if (explicit) candidates.push({ command: explicit, args: [] });
  if (process.env.CONTENT_ENGINE_PYTHON) candidates.push({ command: process.env.CONTENT_ENGINE_PYTHON, args: [] });
  for (const profile of [runtimeProfile, ...allProfiles]) {
    if (!profile?.envDir) continue;
    const envPython = path.join(dataRoot, 'v4', 'engine', profile.envDir, 'python.exe');
    if (existsSync(envPython)) candidates.push({ command: envPython, args: [] });
  }
  candidates.push({ command: 'python', args: [] }, { command: 'py', args: ['-3.12'] });
  for (const candidate of candidates) {
    const probe = spawnSync(candidate.command, [...candidate.args, '-c', 'import sys, platform; print(sys.executable); print(sys.version_info[0]); print(sys.version_info[1]); print(platform.machine())'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    if (probe.status !== 0 || !probe.stdout) continue;
    const [exe, major, minor, machine] = probe.stdout.trim().split(/\r?\n/).map((line) => line.trim());
    if (Number(major) !== 3 || Number(minor) !== 12 || machine !== 'AMD64') continue;
    const pip = spawnSync(candidate.command, [...candidate.args, '-m', 'pip', '--version'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    if (pip.status === 0) return { command: candidate.command, args: candidate.args, exe };
  }
  return null;
}

async function pythonDownload(python, url, target) {
  await mkdir(path.dirname(target), { recursive: true });
  const script = 'import shutil, sys, urllib.request\nurl, dest = sys.argv[1], sys.argv[2]\nrequest = urllib.request.Request(url, headers={"User-Agent": "ContentEngine-v4-Offline/1.0"})\nwith urllib.request.urlopen(request, timeout=300) as response, open(dest + ".part", "wb") as handle:\n    shutil.copyfileobj(response, handle, 1024 * 1024)\nimport os\nos.replace(dest + ".part", dest)\n';
  const result = spawnSync(python.command, [...python.args, '-c', script, url, target], { stdio: 'inherit', windowsHide: true });
  if (result.status !== 0 || !existsSync(target)) throw new Error(`Could not download ${url}.`);
}

async function main() {
  if (flag('help') || argv.length === 0) { usage(); process.exit(0); }
  const manifestPath = path.resolve(option('manifest', path.join(ROOT, 'v4', 'models.json')));
  const manifest = await loadV4Manifest(manifestPath);
  const profiles = manifest.runtimes || { [manifest.runtime.backend || 'rocm']: manifest.runtime };
  const requestedBackend = String(option('backend', 'all')).toLowerCase();
  const detectedBackend = detectGpuBackend().backend;
  let backends;
  if (requestedBackend === 'all' || requestedBackend === 'both') backends = Object.keys(profiles);
  else if (requestedBackend === 'auto' || requestedBackend === '') backends = [profiles[detectedBackend] ? detectedBackend : (profiles.rocm ? 'rocm' : Object.keys(profiles)[0])];
  else backends = [requestedBackend];
  for (const name of backends) if (!profiles[name]) throw new Error(`Unknown or unsupported GPU backend "${name}". Available: ${Object.keys(profiles).join(', ')}`);
  const runtimeProfile = profiles[backends[0]];
  const dataRoot = path.resolve(option('data-dir', process.env.CONTENT_ENGINE_V4_DATA_DIR || path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'ContentEngineV4')));
  const outDir = path.resolve(option('out', path.join(process.cwd(), 'ContentEngineOffline')));
  const packsArg = option('packs', 'all');
  const packIds = packsArg === 'all' ? Object.keys(manifest.packs) : packsArg.split(',').map((item) => item.trim()).filter(Boolean);
  for (const packId of packIds) if (!manifest.packs[packId]) throw new Error(`Unknown model pack: ${packId}. Available: ${Object.keys(manifest.packs).join(', ')}`);

  const modelRoot = path.join(dataRoot, 'v4', 'models');
  const outModels = path.join(outDir, 'models');
  await mkdir(outModels, { recursive: true });

  // 1. Validate that every selected pack is fully installed before touching the output folder.
  for (const packId of packIds) {
    const entry = manifest.packs[packId];
    const bad = [];
    for (const file of entry.files) {
      const source = path.join(modelRoot, file.path);
      const info = await stat(source).catch(() => null);
      if (!info?.isFile() || info.size !== file.bytes) bad.push(file.path);
    }
    if (bad.length) throw new Error(`Pack "${packId}" is not fully installed in ${dataRoot} (${bad.length} missing/mismatched file(s), e.g. ${bad.slice(0, 3).join(', ')}). Install it first (Models page or film.mjs --install-models), then re-run export.`);
  }

  // 2. Copy model files (resumable: existing destination files with the right size are kept).
  const packs = {};
  let totalModelBytes = 0;
  for (const packId of packIds) {
    const entry = manifest.packs[packId];
    let packBytes = 0;
    let copiedBytes = 0;
    for (const file of entry.files) {
      const source = path.join(modelRoot, file.path);
      const target = path.join(outModels, file.path);
      const existing = await stat(target).catch(() => null);
      let reuse = Boolean(existing?.isFile() && existing.size === file.bytes);
      if (reuse && flag('verify') && file.sha256) reuse = (await sha256File(target)) === file.sha256.toLowerCase();
      if (!reuse) {
        log(`Copying ${file.path} (${formatBytes(file.bytes)})…`);
        await copyWithProgress(source, target, (copied) => {
          if (file.bytes >= 512 * 1024 * 1024) process.stdout.write(`\r[offline]   ${formatBytes(copied)} / ${formatBytes(file.bytes)}   `);
        });
        if (file.bytes >= 512 * 1024 * 1024) process.stdout.write('\n');
        if (flag('verify') && file.sha256) {
          const digest = await sha256File(target);
          if (digest !== file.sha256.toLowerCase()) throw new Error(`Checksum mismatch while copying ${file.path} (expected ${file.sha256}, got ${digest}).`);
        }
      }
      packBytes += file.bytes;
      copiedBytes += file.bytes;
    }
    packs[packId] = { label: entry.label, files: entry.files.map((file) => file.path), totalBytes: packBytes };
    totalModelBytes += packBytes;
    log(`Pack ${packId}: ${formatBytes(packBytes)} ready (${entry.files.length} files).`);
  }

  // 3. Runtime wheelhouses (one per GPU backend) + get-pip.py + ComfyUI engine zip.
  const wheelsByBackend = {};
  let totalWheelsBytes = 0;
  let engineZipName = null;
  let engineZipBytes = 0;
  let getPipName = null;
  const skipWheels = flag('skip-wheels');
  const skipEngine = flag('skip-engine');
  if (!skipWheels || !skipEngine) {
    log(`Runtime wheelhouses for this kit: ${backends.map((name) => `${name} (${profiles[name].id})`).join(', ')}`);
    const python = findPython312(option('python', null), runtimeProfile, Object.values(profiles));
    if (!python) throw new Error('Python 3.12 with pip was not found. Install the engine runtime on this machine first (Models page) or pass --python <python312.exe>, or use --skip-wheels --skip-engine for a models-only kit.');
    log(`Using Python for downloads: ${python.exe}`);
    if (!skipWheels) {
      const requirementsPath = path.join(path.dirname(manifestPath), 'engine', 'requirements.txt');
      if (!existsSync(requirementsPath)) throw new Error(`Requirements file not found: ${requirementsPath}`);
      for (const backend of backends) {
        const profile = profiles[backend];
        const wheelsDir = path.join(outDir, 'wheels', backend);
        await mkdir(wheelsDir, { recursive: true });
        const wheelUrls = profile.wheels.map((wheel) => wheel.url);
        log(`Downloading ${profile.label || backend} wheels + PyPI dependencies into wheels/${backend}/ (several GB, pip progress below)…`);
        const download = spawnSync(python.command, [
          ...python.args, '-m', 'pip', 'download', '--dest', wheelsDir, '--disable-pip-version-check',
          ...wheelUrls, '-r', requirementsPath,
          'pip', 'setuptools', 'wheel', 'hatchling', 'flit-core', 'poetry-core',
        ], { stdio: 'inherit', windowsHide: true });
        if (download.status !== 0) throw new Error(`pip download failed for ${backend}. Check the network connection and re-run export (already downloaded files are reused).`);
        // Normalise the expected runtime wheel filenames (e.g. torch-2.9.1+rocm7.2.1-cp312-cp312-win_amd64.whl).
        const present = readdirSync(wheelsDir);
        for (const wheel of profile.wheels) {
          const expected = decodeWheelFileName(wheel.url);
          if (present.includes(expected)) continue;
          const prefix = `${expected.split('-')[0]}-`;
          const matches = present.filter((name) => name.toLowerCase().startsWith(prefix.toLowerCase()) && /\.(whl|tar\.gz)$/i.test(name));
          if (matches.length === 1 && !present.includes(expected)) {
            await copyFile(path.join(wheelsDir, matches[0]), path.join(wheelsDir, expected));
            log(`Saved runtime wheel as ${expected}`);
          } else if (!present.includes(expected)) {
            throw new Error(`Expected runtime wheel ${expected} was not found in wheels/${backend}/. Found similar: ${matches.join(', ') || 'none'}`);
          }
        }
        const files = readdirSync(wheelsDir).sort();
        const bytes = files.reduce((sum, name) => sum + (statSync(path.join(wheelsDir, name), { throwIfNoEntry: false })?.size || 0), 0);
        wheelsByBackend[backend] = { runtimeId: profile.id, dir: `wheels/${backend}`, files, bytes };
        totalWheelsBytes += bytes;
        log(`Wheelhouse ${backend}: ${files.length} files, ${formatBytes(bytes)}.`);
      }
      const pipTarget = path.join(outDir, 'get-pip.py');
      if (!existsSync(pipTarget)) {
        log('Saving get-pip.py for offline pip bootstrap…');
        await pythonDownload(python, 'https://bootstrap.pypa.io/get-pip.py', pipTarget);
      }
      getPipName = 'get-pip.py';
    }
    if (!skipEngine) {
      const version = runtimeProfile.engine.version;
      const cached = path.join(dataRoot, 'v4', 'engine', 'downloads', `comfyui-${version}.zip`);
      const targetName = `comfyui-${version}.zip`;
      const target = path.join(outDir, targetName);
      if ((statSync(target, { throwIfNoEntry: false })?.size || 0) > 1000) {
        // already exported
      } else if (existsSync(cached)) {
        await copyFile(cached, target);
      } else {
        log(`Downloading ComfyUI ${version} source archive…`);
        await pythonDownload(python, runtimeProfile.engine.url, target);
      }
      engineZipName = targetName;
      engineZipBytes = statSync(target).size;
      log(`Engine archive: ${targetName} (${formatBytes(engineZipBytes)}).`);
    }
  }

  // 4. bundle.json + README.
  const singleBackend = backends.length === 1 ? backends[0] : null;
  const bundle = {
    schema: OFFLINE_SCHEMA, createdAt: new Date().toISOString(), generator: 'content-engine-v4 export-offline',
    runtimeId: singleBackend ? profiles[singleBackend].id : null, backend: singleBackend || 'all', runtimes: backends,
    engineVersion: runtimeProfile.engine.version,
    packs, totalBytes: totalModelBytes,
    wheelsByBackend, wheelsBytes: totalWheelsBytes, engineZip: engineZipName, engineZipBytes, getPip: getPipName,
  };
  await writeFile(path.join(outDir, 'bundle.json'), `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
  const readme = [
    'Content Engine v4 — Offline Kit', '================================', '',
    `Created: ${bundle.createdAt}`,
    `Runtime backends included: ${backends.map((name) => `${profiles[name].label || name} (${profiles[name].id})`).join(', ')}.`,
    "The app auto-detects the target PC's GPU (AMD ROCm 7.2.1 or NVIDIA CUDA 12.8) and uses the matching wheelhouse — one kit works on either.",
    `Model packs: ${Object.entries(packs).map(([id, entry]) => `${id} (${formatBytes(entry.totalBytes)})`).join(', ') || 'none'}`,
    `Models total: ${formatBytes(totalModelBytes)}`,
    `Runtime wheelhouses: ${backends.map((name) => `${name} ${wheelsByBackend[name]?.files.length || 0} files (${formatBytes(wheelsByBackend[name]?.bytes || 0)})`).join(', ') || 'not included'}`,
    `Engine archive: ${engineZipName || 'not included'}`,
    '', 'How to use on another Windows PC (no internet needed):',
    '  1. Copy this whole folder to the other PC (USB/external drive).',
    '  2. If the portable ContentEngine-<version>.exe is in this folder, run it. Otherwise put the exe in this folder next to bundle.json.',
    '  3. Open Models. The page shows "Offline bundle detected" with the detected GPU backend (AMD ROCm or NVIDIA CUDA).',
    "  4. Install the engine runtime (uses the local wheelhouse for this PC's GPU + the ComfyUI zip; needs the matching AMD/NVIDIA driver).",
    '  5. Accept the model licences (LTX-2.x) on their cards, then click "Install all from offline bundle".',
    '     Packs install by copying/verifying from models/ — no HuggingFace token, no internet.',
    '  6. Optional: set CONTENT_ENGINE_OFFLINE_DIR to this folder if the exe lives elsewhere.',
    '', 'Target disk: allow ~150 GB free (copied models + installed runtime env + projects).',
    'Licences: LTX-2.5 / DFR files are the gated Lightricks releases (LTX-2.x Community Licence);',
    'Z-Image-Turbo, Kokoro-82M are Apache-2.0; ACE-Step 1.5 is MIT. Personal offline copies only;',
    'do not redistribute gated weights.',
  ].join('\r\n');
  await writeFile(path.join(outDir, 'README-OFFLINE.txt'), `${readme}\r\n`, 'utf8');

  // 5. Copy the portable exe into the kit when requested.
  const exe = option('exe', null);
  if (exe) {
    const exePath = path.resolve(exe);
    if (!existsSync(exePath)) throw new Error(`Exe not found: ${exePath}`);
    const target = path.join(outDir, path.basename(exePath));
    if (path.resolve(target) !== exePath) {
      const existing = await stat(target).catch(() => null);
      const sourceInfo = await stat(exePath);
      if (!existing || existing.size !== sourceInfo.size) {
        log(`Copying ${path.basename(exePath)} into the kit…`);
        await copyFile(exePath, target);
      }
    }
    log(`Portable exe ready: ${target}`);
  }

  const grandTotal = totalModelBytes + totalWheelsBytes + engineZipBytes;
  log(`Done: ${outDir}`);
  log(`Kit size: ${formatBytes(grandTotal)} (models ${formatBytes(totalModelBytes)}, wheels ${formatBytes(totalWheelsBytes)}, engine ${formatBytes(engineZipBytes)})`);
  log('Copy the folder to another PC, run the exe inside it, then Models → Install engine runtime → accept licences → Install all from offline bundle.');
}

main().catch((error) => {
  console.error(`[offline] FAILED: ${error.message}`);
  process.exitCode = 1;
});
