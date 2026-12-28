import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { extractLastFrame, findFfmpeg } from '../server/media.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('extractLastFrame writes a PNG last frame from a real video using FFmpeg', async (t) => {
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) { t.skip('FFmpeg is not available'); return; }
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-media-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const video = path.join(temporary, 'clip.mp4');
  const created = spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=s=64x64:r=24:d=0.6', '-pix_fmt', 'yuv420p', video], { encoding: 'utf8', windowsHide: true });
  if (created.status !== 0) { t.skip(`FFmpeg test-pattern generation unavailable: ${created.stderr?.slice(0, 120)}`); return; }
  const output = path.join(temporary, 'last.png');
  const result = await extractLastFrame(video, output, { ffmpeg });
  assert.equal(result, output);
  const bytes = await readFile(output);
  assert.ok(bytes.length > 50, 'PNG should not be empty');
  assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'expected a PNG signature');
});
