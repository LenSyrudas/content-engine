import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'review-api-'));
const port = await findFreePort();
const api = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: root,
  env: { ...process.env, CONTENT_ENGINE_DATA_DIR: dataDir, CONTENT_ENGINE_API_PORT: String(port), CONTENT_MACHINE_LLM_BASE_URL: '', CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (chunk) => { logs += chunk; });
server.stderr.on('data', (chunk) => { logs += chunk; });

async function waitFor(id, expected) {
  for (let attempt = 0; attempt < 180; attempt += 1) {
    const project = await (await fetch(`${api}/api/content-projects/${id}`)).json();
    if (project.status === expected) return project;
    if (project.status === 'failed') throw new Error(JSON.stringify(project));
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${expected}: ${logs}`);
}

try {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try { if ((await fetch(`${api}/api/content-engine/status`)).ok) break; } catch { /* Starting. */ }
    await delay(200);
  }
  const created = await fetch(`${api}/api/content-projects`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'A clockmaker builds a tiny sunrise', contentType: 'short-film', aspectRatio: '16:9', duration: 8, quality: 'draft' }),
  });
  let project = await created.json();
  if (!created.ok) throw new Error(JSON.stringify(project));
  project = await waitFor(project.id, 'awaiting-approval');
  if (project.videoUrl) throw new Error('Rendering began before approval.');
  project.package.shots[0].headline = 'Director approved headline';
  // This test deliberately covers INDEPENDENT selective regeneration. Linked-shot
  // dependency expansion has its own dedicated acceptance in regeneration_correctness.mjs.
  for (const shot of project.package.shots.slice(1)) shot.continuity_mode = 'text-only';
  const approved = await fetch(`${api}/api/content-projects/${project.id}/approve`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ package: project.package }),
  });
  if (!approved.ok) throw new Error(await approved.text());
  project = await waitFor(project.id, 'completed');
  if (project.package.shots[0].headline !== 'Director approved headline') throw new Error('Shot edit was not preserved.');
  const unchangedClip = path.join(dataDir, 'content_engine', 'projects', project.id, 'clips', 'shot-02.mp4');
  const clipBeforeAudio = await stat(unchangedClip);
  const score = await readFile(path.join(dataDir, 'content_engine', 'projects', project.id, 'original-score.wav'));
  const uploaded = await fetch(`${api}/api/content-projects/${project.id}/audio/music`, { method: 'PUT', headers: { 'Content-Type': 'audio/wav', 'X-File-Name': 'licensed-score.wav', 'X-Rights-Confirmed': 'true', 'X-Asset-License': 'Studio test license', 'X-Asset-Provenance': 'Generated test score' }, body: score });
  project = await uploaded.json();
  if (!uploaded.ok) throw new Error(JSON.stringify(project));
  const mixed = await fetch(`${api}/api/content-projects/${project.id}/audio/mix`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ audio: { ...project.package.audio, narrationMode: 'none', musicVolume: 0.5 } }) });
  if (!mixed.ok) throw new Error(await mixed.text());
  project = await waitFor(project.id, 'completed');
  const clipAfterAudio = await stat(unchangedClip);
  if (clipBeforeAudio.mtimeMs !== clipAfterAudio.mtimeMs || !project.media.audio || project.media.audio.musicSource !== 'Uploaded licensed asset') throw new Error('Audio-only remastering changed video or lost the upload.');
  const before = await stat(unchangedClip);
  project.package.shots[0].visual_prompt = 'A new close-up of the sunrise mechanism';
  const regenerated = await fetch(`${api}/api/content-projects/${project.id}/regenerate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ package: project.package, shotNumbers: [1] }),
  });
  if (!regenerated.ok) throw new Error(await regenerated.text());
  project = await waitFor(project.id, 'completed');
  const after = await stat(unchangedClip);
  if (before.mtimeMs !== after.mtimeMs || before.size !== after.size) throw new Error('An unselected shot was regenerated.');
  const versions = await (await fetch(`${api}/api/content-projects/${project.id}/versions`)).json();
  if (!versions.length) throw new Error('No version snapshot was created.');
  const restored = await fetch(`${api}/api/content-projects/${project.id}/versions/${versions[0].id}/restore`, { method: 'POST' });
  project = await restored.json();
  if (!restored.ok || project.package.shots[0].visual_prompt === 'A new close-up of the sunrise mechanism') throw new Error('Version restore failed.');
  console.log(JSON.stringify({ approval: true, selectiveRegeneration: true, versions: versions.length, restored: true }, null, 2));
} finally {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  await delay(300);
  await rm(dataDir, { recursive: true, force: true });
}
