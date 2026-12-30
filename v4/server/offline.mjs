import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const OFFLINE_SCHEMA = 'content-engine/v4-offline-bundle';

/**
 * Locates an offline bundle (folder containing bundle.json + models/ + wheels/ + ComfyUI zip).
 * Checked in order:
 *   1. CONTENT_ENGINE_OFFLINE_DIR
 *   2. the portable exe folder (PORTABLE_EXECUTABLE_DIR) and its offline/ subfolder
 *   3. the installed app folder (dirname of process.execPath) and its offline/ subfolder
 *   4. <LOCALAPPDATA>/ContentEngineV4/offline
 */
export function detectOfflineDir({ env = process.env, extraCandidates = [] } = {}) {
  const candidates = [];
  if (env.CONTENT_ENGINE_OFFLINE_DIR) candidates.push(path.resolve(env.CONTENT_ENGINE_OFFLINE_DIR));
  if (env.PORTABLE_EXECUTABLE_DIR) {
    const root = path.resolve(env.PORTABLE_EXECUTABLE_DIR);
    candidates.push(root, path.join(root, 'offline'));
  }
  try {
    const exeDir = path.dirname(process.execPath);
    candidates.push(exeDir, path.join(exeDir, 'offline'));
  } catch { /* no execPath in this environment */ }
  for (const candidate of extraCandidates) {
    if (candidate) candidates.push(path.resolve(candidate), path.join(path.resolve(candidate), 'offline'));
  }
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  candidates.push(path.join(localAppData, 'ContentEngineV4', 'offline'));
  const seen = new Set();
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (existsSync(path.join(resolved, 'bundle.json'))) return resolved;
  }
  return null;
}

export function readOfflineBundle(dir) {
  if (!dir) return null;
  try {
    const bundle = JSON.parse(readFileSync(path.join(dir, 'bundle.json'), 'utf8'));
    if (bundle?.schema !== OFFLINE_SCHEMA) return null;
    return { ...bundle, dir: path.resolve(dir) };
  } catch {
    return null;
  }
}

export function offlineSummary(bundle) {
  if (!bundle) return { available: false };
  const packs = Object.keys(bundle.packs || {});
  const warnings = [];
  if (!existsSync(path.join(bundle.dir, 'wheels'))) warnings.push('Runtime wheelhouse (wheels/) is missing — runtime install will need internet.');
  else if (!bundle.wheels || bundle.wheels.length === 0) warnings.push('Runtime wheelhouse (wheels/) is empty.');
  if (!bundle.engineZip || !existsSync(path.join(bundle.dir, bundle.engineZip))) warnings.push('ComfyUI engine archive is missing — runtime install will need internet.');
  const backend = bundle.backend || (String(bundle.runtimeId || '').startsWith('cuda') ? 'cuda' : 'rocm');
  return {
    available: true,
    dir: bundle.dir,
    createdAt: bundle.createdAt || null,
    runtimeId: bundle.runtimeId || null,
    backend,
    engineVersion: bundle.engineVersion || null,
    packs,
    totalBytes: Number(bundle.totalBytes || 0),
    wheels: { available: Array.isArray(bundle.wheels) && bundle.wheels.length > 0, count: bundle.wheels?.length || 0, bytes: Number(bundle.wheelsBytes || 0) },
    engineZip: bundle.engineZip && existsSync(path.join(bundle.dir, bundle.engineZip)) ? bundle.engineZip : null,
    getPip: bundle.getPip && existsSync(path.join(bundle.dir, bundle.getPip)) ? bundle.getPip : null,
    warnings,
  };
}

/** Wheel filename for a manifest runtime wheel URL (percent-decoded, e.g. torch-2.9.1+rocm7.2.1-cp312-cp312-win_amd64.whl). */
export function decodeWheelFileName(url) {
  try {
    return decodeURIComponent(path.posix.basename(new URL(url).pathname));
  } catch {
    return path.basename(String(url));
  }
}
