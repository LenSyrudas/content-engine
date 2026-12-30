import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { detectOfflineDir, offlineSummary, readOfflineBundle } from './offline.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MANIFEST_PATH = path.resolve(MODULE_DIR, '..', 'models.json');

export async function loadV4Manifest(manifestPath = DEFAULT_MANIFEST_PATH) {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  validateV4Manifest(manifest);
  return manifest;
}

export function validateV4Manifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || manifest.schema !== 1) throw new Error('Unsupported v4 models manifest schema.');
  if (!manifest.runtime || !manifest.packs || typeof manifest.packs !== 'object') throw new Error('v4 models manifest is missing runtime or packs.');
  const runtimes = manifest.runtimes ? Object.entries(manifest.runtimes) : [['rocm', manifest.runtime]];
  for (const [backend, runtime] of runtimes) {
    if (!runtime || typeof runtime !== 'object') throw new Error(`Invalid runtime profile ${backend}.`);
    for (const key of ['id', 'envDir', 'gpu', 'driver', 'verificationCommand']) {
      if (!runtime[key] || (Array.isArray(runtime[key]) && runtime[key].length === 0)) throw new Error(`Runtime profile ${backend} is missing ${key}.`);
    }
    if (!Array.isArray(runtime.wheels) || runtime.wheels.length === 0) throw new Error(`Runtime profile ${backend} has no wheels.`);
    for (const wheel of runtime.wheels) {
      if (!wheel || typeof wheel.url !== 'string' || !/^https:\/\//.test(wheel.url)) throw new Error(`Runtime profile ${backend} has an invalid wheel URL.`);
    }
    if (!runtime.engine || typeof runtime.engine.version !== 'string' || typeof runtime.engine.url !== 'string') throw new Error(`Runtime profile ${backend} is missing engine info.`);
  }
  const seen = new Set();
  for (const [id, pack] of Object.entries(manifest.packs)) {
    if (!pack || typeof pack !== 'object') throw new Error(`Invalid pack ${id}.`);
    if (!Array.isArray(pack.files) || pack.files.length === 0) throw new Error(`Pack ${id} has no files.`);
    for (const file of pack.files) {
      if (typeof file.path !== 'string' || !file.path.trim()) throw new Error(`Pack ${id} has a file without a path.`);
      const normalized = file.path.replaceAll('\\', '/');
      if (path.isAbsolute(file.path) || normalized.split('/').includes('..')) throw new Error(`Pack ${id} file path escapes the model store: ${file.path}`);
      if (seen.has(normalized)) throw new Error(`Duplicate model file path across packs: ${file.path}`);
      seen.add(normalized);
      if (!Number.isSafeInteger(file.bytes) || file.bytes <= 0) throw new Error(`Pack ${id} file ${file.path} has an invalid byte size.`);
      if (typeof file.url !== 'string' || !/^https:\/\//.test(file.url)) throw new Error(`Pack ${id} file ${file.path} needs an https URL.`);
      if (file.sha256 !== null && !/^[a-f0-9]{64}$/i.test(String(file.sha256))) throw new Error(`Pack ${id} file ${file.path} has an invalid sha256.`);
    }
    for (const dependency of pack.dependsOn || []) {
      if (!manifest.packs[dependency]) throw new Error(`Pack ${id} depends on unknown pack ${dependency}.`);
    }
  }
  return manifest;
}

export function resolveHuggingFaceToken(explicitToken) {
  const raw = explicitToken ?? process.env.HF_TOKEN ?? process.env.HUGGING_FACE_HUB_TOKEN ?? '';
  return String(raw).trim() || null;
}

export async function sha256File(target) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(target)) hash.update(chunk);
  return hash.digest('hex');
}

function safeJoin(root, relativePath) {
  const resolved = path.resolve(root, relativePath);
  const rootWithSeparator = path.resolve(root) + path.sep;
  if (resolved !== path.resolve(root) && !resolved.startsWith(rootWithSeparator)) throw new Error(`Path escapes the model store: ${relativePath}`);
  return resolved;
}

/**
 * App-owned model store for Content Engine v4.
 * All model files live under `<dataRoot>/v4/models/<relative path>`; licence acceptances live in
 * `<dataRoot>/v4/state.json`. Nothing here depends on ComfyUI, external services or user paths.
 */
export function createModelStore({ dataRoot, manifest, fetchImpl = (...args) => fetch(...args), fallbackDownloader = null, offlineDir = undefined }) {
  if (!dataRoot) throw new Error('createModelStore requires dataRoot.');
  if (!manifest) throw new Error('createModelStore requires a validated v4 manifest.');
  const v4Root = path.join(dataRoot, 'v4');
  const modelRoot = path.join(v4Root, 'models');
  const statePath = path.join(v4Root, 'state.json');

  // Offline bundle: undefined = auto-detect (env / next to portable exe / %LOCALAPPDATA%), null = disabled.
  function resolveOffline() {
    if (offlineDir === null) return null;
    const dir = typeof offlineDir === 'string' ? offlineDir : detectOfflineDir();
    return readOfflineBundle(dir);
  }

  function offlineInfo() {
    const bundle = resolveOffline();
    return bundle ? offlineSummary(bundle) : { available: false };
  }

  function pack(packId) {
    const entry = manifest.packs[packId];
    if (!entry) throw new Error(`Unknown v4 model pack: ${packId}`);
    return entry;
  }

  async function readState() {
    try {
      const parsed = JSON.parse(await readFile(statePath, 'utf8'));
      return { licenses: parsed?.licenses && typeof parsed.licenses === 'object' ? parsed.licenses : {} };
    } catch {
      return { licenses: {} };
    }
  }

  async function writeState(state) {
    await mkdir(v4Root, { recursive: true });
    const temporary = `${statePath}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(state, null, 2));
    await rename(temporary, statePath);
  }

  async function isLicenseAccepted(packId) {
    const entry = pack(packId);
    if (!entry.license?.requireAcceptance) return true;
    const state = await readState();
    const accepted = state.licenses?.[packId];
    return Boolean(accepted && accepted.licenseId === entry.license.id);
  }

  async function acceptLicense(packId) {
    const entry = pack(packId);
    if (!entry.license) throw new Error(`Pack ${packId} has no licence to accept.`);
    const state = await readState();
    state.licenses[packId] = { licenseId: entry.license.id, acceptedAt: new Date().toISOString() };
    await writeState(state);
    return state.licenses[packId];
  }

  function fileTarget(file) {
    return safeJoin(modelRoot, file.path);
  }

  function markerPath(target) {
    return `${target}.verified`;
  }

  async function markerMatches(target, file, info) {
    if (!file.sha256) return false;
    try {
      const marker = JSON.parse(await readFile(markerPath(target), 'utf8'));
      return marker.sha256 === file.sha256 && marker.size === info.size && marker.mtimeMs === info.mtimeMs;
    } catch {
      return false;
    }
  }

  async function writeMarker(target, file, info) {
    if (!file.sha256) return;
    await writeFile(markerPath(target), JSON.stringify({ sha256: file.sha256, size: info.size, mtimeMs: info.mtimeMs, verifiedAt: new Date().toISOString() }));
  }

  // Fast status check: exact byte size, plus a full SHA-256 only when no matching verified marker
  // exists (large models are hashed once, not on every status poll).
  async function fileInstalled(file) {
    const target = fileTarget(file);
    try {
      const info = await stat(target);
      if (!info.isFile() || info.size !== file.bytes) return false;
      if (!file.sha256) return true;
      if (await markerMatches(target, file, info)) return true;
      const digest = await sha256File(target);
      if (digest !== file.sha256.toLowerCase()) return false;
      await writeMarker(target, file, info);
      return true;
    } catch {
      return false;
    }
  }

  async function packInstalled(packId) {
    const entry = pack(packId);
    for (const file of entry.files) if (!(await fileInstalled(file))) return false;
    return true;
  }

  function packSummaryFrom(packId, entry, installedFlags, licenseAccepted) {
    const files = entry.files.map((file, index) => ({
      path: file.path,
      bytes: file.bytes,
      sha256: file.sha256,
      verification: file.sha256 ? 'sha256' : 'size-only',
      installed: installedFlags[index],
    }));
    const totalBytes = entry.files.reduce((sum, file) => sum + file.bytes, 0);
    const installedBytes = entry.files.reduce((sum, file, index) => sum + (installedFlags[index] ? file.bytes : 0), 0);
    return {
      id: packId,
      label: entry.label,
      role: entry.role,
      required: Boolean(entry.required),
      dependsOn: entry.dependsOn || [],
      gated: Boolean(entry.gated),
      license: entry.license || null,
      licenseAccepted,
      files,
      totalBytes,
      installedBytes,
      installed: installedFlags.every(Boolean),
    };
  }

  async function packState(packId) {
    const entry = pack(packId);
    const installedFlags = [];
    for (const file of entry.files) installedFlags.push(await fileInstalled(file));
    return packSummaryFrom(packId, entry, installedFlags, await isLicenseAccepted(packId));
  }

  async function listPacks() {
    const result = [];
    for (const packId of Object.keys(manifest.packs)) result.push(await packState(packId));
    return result;
  }

  function describeGatedError(file, status) {
    const error = new Error(`Download of ${file.path} was refused (HTTP ${status}). The repository is gated or requires authentication: accept the model licence on HuggingFace, then install with a HuggingFace access token (HF_TOKEN / HUGGING_FACE_HUB_TOKEN) or place the file in the offline cache.`);
    error.code = 'GATED_REPOSITORY';
    error.httpStatus = status;
    return error;
  }

  async function downloadFile(file, { token, signal, onProgress, fetchImpl: request = fetchImpl }) {
    const target = fileTarget(file);
    if (await fileInstalled(file)) {
      onProgress?.(file.bytes);
      return { skipped: true };
    }
    await mkdir(path.dirname(target), { recursive: true });
    const part = `${target}.part`;
    let existing = 0;
    try {
      const partInfo = await stat(part);
      existing = partInfo.isFile() ? partInfo.size : 0;
    } catch { existing = 0; }
    if (existing > file.bytes) {
      await rm(part, { force: true });
      existing = 0;
    }

    const requestWithRange = async (offset) => {
      const headers = { 'User-Agent': 'ContentEngine-v4-ModelStore/1.0' };
      if (token) headers.Authorization = `Bearer ${token}`;
      if (offset > 0) headers.Range = `bytes=${offset}-`;
      const response = await request(file.url, { headers, signal, redirect: 'follow' });
      return { response, offset };
    };

    let initial;
    try {
      initial = await requestWithRange(existing);
    } catch (networkError) {
      if (!fallbackDownloader) throw networkError;
      // Node's fetch does not use the Windows proxy/certificate store; fall back to Python urllib.
      try {
        await fallbackDownloader({ url: file.url, part, existing, token, signal, onProgress: (totalReceived) => onProgress?.(Math.min(file.bytes, totalReceived)) });
      } catch (fallbackError) {
        if (fallbackError.code === 'GATED_REPOSITORY') throw describeGatedError(file, fallbackError.httpStatus || 401);
        throw fallbackError;
      }
      const writtenByFallback = await stat(part);
      if (writtenByFallback.size !== file.bytes) throw new Error(`Size mismatch for ${file.path}: expected ${file.bytes} bytes, downloaded ${writtenByFallback.size} bytes.`);
      if (file.sha256) {
        const digest = await sha256File(part);
        if (digest !== file.sha256.toLowerCase()) {
          await rm(part, { force: true });
          throw new Error(`Checksum mismatch for ${file.path}: expected ${file.sha256}, received ${digest}. The partial download was discarded.`);
        }
      }
      await rm(target, { force: true });
      await rename(part, target);
      const info = await stat(target);
      await writeMarker(target, file, info);
      return { skipped: false };
    }

    let { response, offset } = initial;
    if (response.status === 401 || response.status === 403) throw describeGatedError(file, response.status);
    if (response.status === 416 && existing > 0) {
      // The partial file cannot be resumed. Discard it and start once from the beginning.
      await rm(part, { force: true });
      existing = 0;
      offset = 0;
      ({ response } = await requestWithRange(0));
      if (response.status === 401 || response.status === 403) throw describeGatedError(file, response.status);
    }
    let append = false;
    if (response.status === 206 && offset > 0) {
      const match = /^bytes (\d+)-/.exec(response.headers.get('content-range') || '');
      if (!match || Number(match[1]) !== offset) {
        await response.body?.cancel?.().catch?.(() => {});
        await rm(part, { force: true });
        existing = 0;
        offset = 0;
        ({ response } = await requestWithRange(0));
        if (response.status === 401 || response.status === 403) throw describeGatedError(file, response.status);
      } else {
        append = true;
      }
    }
    if (!(response.status === 200 || response.status === 206)) throw new Error(`Download failed (HTTP ${response.status}) for ${file.url}`);
    if (!append && existing > 0) existing = 0;
    if (response.status === 200) append = false; // A full body starts at byte zero.

    let received = append ? existing : 0;
    onProgress?.(received);
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        onProgress?.(received);
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), counter, createWriteStream(part, { flags: append ? 'a' : 'w' }));
    const written = await stat(part);
    if (written.size !== file.bytes) {
      // Keep the partial file so a later attempt can resume; surface the exact mismatch.
      throw new Error(`Size mismatch for ${file.path}: expected ${file.bytes} bytes, downloaded ${written.size} bytes.`);
    }
    if (file.sha256) {
      const digest = await sha256File(part);
      if (digest !== file.sha256.toLowerCase()) {
        await rm(part, { force: true });
        throw new Error(`Checksum mismatch for ${file.path}: expected ${file.sha256}, received ${digest}. The partial download was discarded.`);
      }
    }
    await rm(target, { force: true });
    await rename(part, target);
    const info = await stat(target);
    await writeMarker(target, file, info);
    return { skipped: false };
  }

  async function installPackFromOffline(packId, entry, bundle, options = {}) {
    const totalBytes = entry.files.reduce((sum, file) => sum + file.bytes, 0);
    const offlineModels = safeJoin(bundle.dir, 'models');
    let completedBytes = 0;
    options.onProgress?.({ packId, stage: 'starting', file: null, completedBytes: 0, totalBytes, percent: 0 });
    for (const file of entry.files) {
      if (await fileInstalled(file)) {
        completedBytes += file.bytes;
        options.onProgress?.({ packId, stage: 'verifying', file: file.path, fileBytes: file.bytes, fileReceivedBytes: file.bytes, completedBytes, totalBytes, percent: totalBytes ? Math.min(100, (completedBytes / totalBytes) * 100) : 100 });
        continue;
      }
      const source = safeJoin(offlineModels, file.path);
      const info = await stat(source).catch(() => null);
      if (!info?.isFile()) throw new Error(`The offline bundle is missing ${file.path}. Re-export the bundle with this pack, or install it online.`);
      if (info.size !== file.bytes) throw new Error(`Offline bundle file ${file.path} has ${info.size} bytes, expected ${file.bytes}. Re-export the bundle.`);
      const target = fileTarget(file);
      const part = `${target}.part`;
      await mkdir(path.dirname(target), { recursive: true });
      await rm(part, { force: true });
      options.onProgress?.({ packId, stage: 'copying', file: file.path, fileBytes: file.bytes, fileReceivedBytes: 0, completedBytes, totalBytes, percent: totalBytes ? Math.min(100, (completedBytes / totalBytes) * 100) : 100 });
      let copied = 0;
      let lastReport = 0;
      const counter = new Transform({
        transform(chunk, _encoding, callback) {
          copied += chunk.length;
          const now = Date.now();
          if (now - lastReport > 400) {
            lastReport = now;
            options.onProgress?.({ packId, stage: 'copying', file: file.path, fileBytes: file.bytes, fileReceivedBytes: Math.min(file.bytes, copied), completedBytes, totalBytes, percent: totalBytes ? Math.min(100, ((completedBytes + Math.min(file.bytes, copied)) / totalBytes) * 100) : 100 });
          }
          callback(null, chunk);
        },
      });
      await pipeline(createReadStream(source), counter, createWriteStream(part));
      if (file.sha256) {
        const digest = await sha256File(part);
        if (digest !== file.sha256.toLowerCase()) {
          await rm(part, { force: true });
          throw new Error(`Checksum mismatch for offline bundle file ${file.path}: expected ${file.sha256}, received ${digest}.`);
        }
      }
      await rm(target, { force: true });
      await rename(part, target);
      const targetInfo = await stat(target);
      await writeMarker(target, file, targetInfo);
      completedBytes += file.bytes;
      options.onProgress?.({ packId, stage: 'copying', file: file.path, fileBytes: file.bytes, fileReceivedBytes: file.bytes, completedBytes, totalBytes, percent: totalBytes ? Math.min(100, (completedBytes / totalBytes) * 100) : 100 });
    }
    options.onProgress?.({ packId, stage: 'done', file: null, completedBytes: totalBytes, totalBytes, percent: 100 });
    return packState(packId);
  }

  async function installPack(packId, options = {}) {
    const entry = pack(packId);
    if (entry.license?.requireAcceptance && !(await isLicenseAccepted(packId))) {
      throw new Error(`Licence acceptance required before downloading ${entry.label} (${entry.license.id}). Accept it first (acceptLicense('${packId}')).`);
    }
    for (const dependency of entry.dependsOn || []) {
      if (!(await packInstalled(dependency))) throw new Error(`${entry.label} depends on ${dependency}; install that model pack first.`);
    }
    const offline = resolveOffline();
    if (offline?.packs?.[packId]) return installPackFromOffline(packId, entry, offline, options);
    const token = resolveHuggingFaceToken(options.token);
    const totalBytes = entry.files.reduce((sum, file) => sum + file.bytes, 0);
    let completedBytes = 0;
    options.onProgress?.({ packId, stage: 'starting', file: null, completedBytes: 0, totalBytes, percent: 0 });
    for (const file of entry.files) {
      await downloadFile(file, {
        token,
        signal: options.signal,
        fetchImpl: options.fetchImpl || fetchImpl,
        onProgress: (received) => {
          const clamped = Math.min(file.bytes, received);
          options.onProgress?.({
            packId, stage: 'downloading', file: file.path, fileBytes: file.bytes, fileReceivedBytes: clamped,
            completedBytes: completedBytes + clamped, totalBytes,
            percent: totalBytes ? Math.min(100, ((completedBytes + clamped) / totalBytes) * 100) : 100,
          });
        },
      });
      completedBytes += file.bytes;
    }
    options.onProgress?.({ packId, stage: 'done', file: null, completedBytes: totalBytes, totalBytes, percent: 100 });
    return packState(packId);
  }

  async function verifyPack(packId, { fullHash = true } = {}) {
    const entry = pack(packId);
    const results = [];
    for (const file of entry.files) {
      const target = fileTarget(file);
      let ok = false;
      let reason = null;
      try {
        const info = await stat(target);
        if (!info.isFile()) { reason = 'not-a-file'; }
        else if (info.size !== file.bytes) { reason = `size:${info.size}!=${file.bytes}`; }
        else if (file.sha256 && fullHash) {
          const digest = await sha256File(target);
          if (digest === file.sha256.toLowerCase()) {
            await writeMarker(target, file, info);
            ok = true;
          } else reason = 'sha256-mismatch';
        } else if (file.sha256) {
          ok = await fileInstalled(file);
          if (!ok) reason = 'sha256-mismatch';
        } else ok = true;
      } catch {
        reason = 'missing';
      }
      results.push({ path: file.path, ok, reason, verification: file.sha256 ? 'sha256' : 'size-only' });
    }
    return { packId, ok: results.every((item) => item.ok), files: results };
  }

  async function removePack(packId) {
    const entry = pack(packId);
    for (const file of entry.files) {
      const target = fileTarget(file);
      await rm(target, { force: true });
      await rm(`${target}.part`, { force: true });
      await rm(markerPath(target), { force: true });
    }
    return packState(packId);
  }

  return {
    manifest,
    v4Root,
    modelRoot,
    statePath,
    offlineInfo,
    acceptLicense,
    isLicenseAccepted,
    listPacks,
    packState,
    packInstalled,
    installPack,
    verifyPack,
    removePack,
    fileTarget,
  };
}
