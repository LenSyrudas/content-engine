import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// A stalled multi-GB download (an idled or half-open TCP connection) must error out and retry
// with resume rather than hanging forever with no progress and no way to recover.
const STALL_TIMEOUT_MS = Number(process.env.CONTENT_ENGINE_DOWNLOAD_STALL_TIMEOUT_MS || 60000);
const DOWNLOAD_ATTEMPTS = 4;
const RETRY_BASE_DELAY_MS = 2000;

export async function pathExists(target) {
  try { await stat(target); return true; } catch { return false; }
}

export async function fileSha256(target, assertActive = () => {}) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(target)) {
    assertActive();
    hash.update(chunk);
  }
  return hash.digest('hex').toLowerCase();
}

export async function verifiedFile(target, item, assertActive) {
  try {
    const info = await stat(target);
    if (Number.isSafeInteger(item.bytes) && item.bytes > 0 && info.size !== item.bytes) return false;
    if (typeof item.sha256 === 'string' && /^[A-F0-9]{64}$/i.test(item.sha256)) {
      return await fileSha256(target, assertActive) === item.sha256.toLowerCase();
    }
    // No pin published for this item (e.g. get-pip.py, a documented always-latest bootstrap
    // script) - presence of the cached file is the only meaningful check we can do.
    return info.size > 0;
  } catch (error) {
    if (error.message === 'Installation cancelled.') throw error;
    return false;
  }
}

export async function downloadVerified(item, cacheRoot, { controller, assertActive, onProgress }) {
  await mkdir(cacheRoot, { recursive: true });
  const target = path.join(cacheRoot, item.name);
  if (await verifiedFile(target, item, assertActive)) {
    onProgress?.({ phase: 'verified', item, received: item.bytes, completed: item.bytes });
    return target;
  }
  const partial = `${target}.part`;
  const stalledError = (name) => new Error(
    `Download for ${name} stalled: no data received for ${Math.round(STALL_TIMEOUT_MS / 1000)} seconds. ` +
    'The network connection appears to have gone quiet. Re-running setup will resume from where it stopped.',
  );
  let received = 0;
  try { received = (await stat(partial)).size; } catch { /* Start a new download. */ }
  const sizePinned = Number.isSafeInteger(item.bytes) && item.bytes > 0;
  if (sizePinned && received > item.bytes) received = 0;
  for (let attempt = 1; ; attempt += 1) {
    try {
      assertActive();
      if (attempt > 1) {
        // Recompute how much the previous (possibly interrupted) attempt actually wrote
        // so the Range resume below sends an accurate starting offset.
        try { received = (await stat(partial)).size; } catch { received = 0; }
        if (sizePinned && received > item.bytes) received = 0;
        onProgress?.({ phase: received ? 'resuming' : 'downloading', item, received, completed: 0 });
      }
      const headers = { 'User-Agent': 'ContentEngine-ManagedLocalServices/1.0' };
      if (received) headers.Range = `bytes=${received}-`;
      let response = await fetch(item.url, { headers, signal: controller.signal, redirect: 'follow' });
      if (received && response.status === 200) {
        await response.body?.cancel();
        received = 0;
        response = await fetch(item.url, { headers: { 'User-Agent': headers['User-Agent'] }, signal: controller.signal, redirect: 'follow' });
      }
      if (!response.ok || !response.body) {
        const status = response.status;
        await response.body?.cancel?.();
        throw new Error(`Download failed (${status}): ${item.url}`);
      }
      if (received) {
        if (response.status !== 206) throw new Error(`The download host did not honor the resume request for ${item.name}.`);
        const rangeMatch = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/i);
        if (!rangeMatch || Number(rangeMatch[1]) !== received) throw new Error(`The download host returned an invalid resume range for ${item.name}.`);
      } else {
        // Only enforce an exact content-length match when an exact size is actually pinned.
        // Unpinned items (e.g. get-pip.py, a documented always-latest bootstrap script) skip
        // this check since their size is expected to change upstream without notice.
        const length = Number(response.headers.get('content-length'));
        if (length && Number.isSafeInteger(item.bytes) && item.bytes > 0 && length !== item.bytes) {
          throw new Error(`The download host returned an unexpected size for ${item.name}.`);
        }
        if (!received && Number.isSafeInteger(item.bytes) && item.bytes > 0) received = 0;
      }
      const source = Readable.fromWeb(response.body);
      let stallTimer = null;
      const armStallTimer = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => source.destroy(stalledError(item.name)), STALL_TIMEOUT_MS);
      };
      const clearStallTimer = () => { clearTimeout(stallTimer); stallTimer = null; };
      armStallTimer();
      source.on('data', (chunk) => {
        received += chunk.length;
        if (sizePinned && received > item.bytes) {
          clearStallTimer();
          source.destroy(new Error(`The download exceeded the expected size for ${item.name}.`));
          return;
        }
        armStallTimer();
        onProgress?.({ phase: 'downloading', item, received, completed: 0 });
      });
      source.on('end', clearStallTimer);
      source.on('error', clearStallTimer);
      try {
        await pipeline(source, createWriteStream(partial, { flags: received ? 'a' : 'w' }));
      } finally {
        clearStallTimer();
      }
      assertActive();
      // Only enforce exact size when an exact size is actually pinned (see verifiedFile()).
      if (Number.isSafeInteger(item.bytes) && item.bytes > 0 && received !== item.bytes) {
        throw new Error(`Incomplete download for ${item.name}: ${received} of ${item.bytes} bytes. Run setup again to resume.`);
      }
      const verification = Number.isSafeInteger(item.bytes) && item.bytes > 0
        ? (typeof item.sha256 === 'string' && /^[A-F0-9]{64}$/i.test(item.sha256) ? 'sha256' : 'size-only')
        : 'unverified';
      onProgress?.({ phase: 'verifying', item, received, completed: 0, verification });
      if (typeof item.sha256 === 'string' && /^[A-F0-9]{64}$/i.test(item.sha256)) {
        const actual = await fileSha256(partial, assertActive);
        if (actual !== item.sha256.toLowerCase()) throw new Error(`Checksum mismatch for ${item.name}. Expected ${item.sha256}, received ${actual}. The unverified file was not installed.`);
      } else if (received <= 0) {
        throw new Error(`Download for ${item.name} produced no readable content.`);
      }
      await rename(partial, target);
      onProgress?.({ phase: 'verified', item, received, completed: item.bytes > 0 ? item.bytes : received, verification });
      return target;
    } catch (error) {
      if (error?.message === 'Installation cancelled.') throw error;
      if (controller.signal.aborted) throw error;
      const retryable = attempt < DOWNLOAD_ATTEMPTS;
      if (!retryable) throw error;
      const delay = RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
      onProgress?.({ phase: 'retrying', item, received, completed: 0, attempt, error: error.message });
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

export function createProcessRunner({ isCancelled, capture, setProcess }) {
  return async function run(command, args, options = {}) {
    if (isCancelled()) throw new Error('Installation cancelled.');
    await new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: options.cwd,
        env: { ...process.env, PYTHONUTF8: '1', ...options.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      setProcess(child);
      child.stdout.on('data', capture);
      child.stderr.on('data', capture);
      child.on('error', (error) => { setProcess(null); reject(error); });
      child.on('close', (code) => {
        setProcess(null);
        if (isCancelled()) reject(new Error('Installation cancelled.'));
        else if (code !== 0) reject(new Error(`${path.basename(command)} exited with code ${code}.`));
        else resolve();
      });
    });
  };
}

export function stopProcessTree(child) {
  if (!child || child.exitCode !== null) return null;
  if (process.platform === 'win32') return spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
  return child.kill('SIGTERM');
}
