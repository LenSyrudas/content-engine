import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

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
    return (await stat(target)).size === item.bytes && await fileSha256(target, assertActive) === item.sha256.toLowerCase();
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
  let received = 0;
  try { received = (await stat(partial)).size; } catch { /* Start a new download. */ }
  if (received > item.bytes) received = 0;
  const headers = { 'User-Agent': 'ContentEngine-ManagedLocalServices/1.0' };
  if (received) headers.Range = `bytes=${received}-`;
  onProgress?.({ phase: received ? 'resuming' : 'downloading', item, received, completed: 0 });
  let response = await fetch(item.url, { headers, signal: controller.signal, redirect: 'follow' });
  if (received && response.status === 200) {
    await response.body?.cancel();
    received = 0;
    response = await fetch(item.url, { headers: { 'User-Agent': headers['User-Agent'] }, signal: controller.signal, redirect: 'follow' });
  }
  if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}): ${item.url}`);
  if (received) {
    if (response.status !== 206) throw new Error(`The download host did not honor the resume request for ${item.name}.`);
    const match = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/i);
    if (!match || Number(match[1]) !== received || Number(match[3]) !== item.bytes) throw new Error(`The download host returned an invalid resume range for ${item.name}.`);
  } else {
    const length = Number(response.headers.get('content-length'));
    if (length && length !== item.bytes) throw new Error(`The download host returned an unexpected size for ${item.name}.`);
  }
  const source = Readable.fromWeb(response.body);
  source.on('data', (chunk) => {
    received += chunk.length;
    if (received > item.bytes) {
      source.destroy(new Error(`The download exceeded the expected size for ${item.name}.`));
      return;
    }
    onProgress?.({ phase: 'downloading', item, received, completed: 0 });
  });
  await pipeline(source, createWriteStream(partial, { flags: received ? 'a' : 'w' }));
  assertActive();
  if (received !== item.bytes) throw new Error(`Incomplete download for ${item.name}: ${received} of ${item.bytes} bytes. Run setup again to resume.`);
  onProgress?.({ phase: 'verifying', item, received, completed: 0 });
  const actual = await fileSha256(partial, assertActive);
  if (actual !== item.sha256.toLowerCase()) throw new Error(`Checksum mismatch for ${item.name}. Expected ${item.sha256}, received ${actual}. The unverified file was not installed.`);
  await rename(partial, target);
  onProgress?.({ phase: 'verified', item, received, completed: item.bytes });
  return target;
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
