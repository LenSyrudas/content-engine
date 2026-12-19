import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'editorial-retiming-'));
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

async function update(id, productionPackage) {
  const response = await fetch(`${api}/api/content-projects/${id}/package`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ package: productionPackage }),
  });
  return { response, body: await response.json() };
}

try {
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { if ((await fetch(`${api}/api/content-engine/status`)).ok) { ready = true; break; } } catch { /* Starting. */ }
    await delay(200);
  }
  if (!ready) throw new Error(logs);
  const created = await fetch(`${api}/api/content-projects`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'A clockmaker builds a tiny sunrise', contentType: 'short-film', aspectRatio: '16:9', duration: 8, quality: 'draft', reviewMode: true }),
  });
  let project = await created.json();
  if (!created.ok) throw new Error(JSON.stringify(project));
  for (let attempt = 0; attempt < 180 && project.status === 'running'; attempt += 1) {
    await delay(500);
    project = await (await fetch(`${api}/api/content-projects/${project.id}`)).json();
  }
  if (project.status !== 'awaiting-approval') throw new Error(JSON.stringify(project));
  const original = structuredClone(project.package);
  const retimed = structuredClone(original);
  retimed.shots = Array.from({ length: 8 }, (_, index) => ({
    ...original.shots[Math.floor(index * original.shots.length / 8)], number: index + 1, duration: 1,
    voiceover: index % 2 ? '' : original.shots[Math.floor(index * original.shots.length / 8)].voiceover,
  }));

  const wrongCount = structuredClone(retimed);
  wrongCount.shots.pop();
  const rejectedCount = await update(project.id, wrongCount);
  if (rejectedCount.response.status !== 400 || !rejectedCount.body.error.includes('exactly 8 seconds')) throw new Error(`Incorrect shot-total validation: ${JSON.stringify(rejectedCount.body)}`);

  const wrongFrames = structuredClone(retimed);
  wrongFrames.shots[0].duration = 1 + 1 / 30;
  wrongFrames.shots[1].duration = 1 - 1 / 30;
  const rejectedFrames = await update(project.id, wrongFrames);
  if (rejectedFrames.response.status !== 400 || !rejectedFrames.body.error.includes('whole 24 fps frames')) throw new Error(`Incorrect frame validation: ${JSON.stringify(rejectedFrames.body)}`);

  const accepted = await update(project.id, retimed);
  if (!accepted.response.ok) throw new Error(JSON.stringify(accepted.body));
  project = accepted.body;
  if (project.package.shots.length !== 8 || project.package.shots.some((shot, index) => shot.number !== index + 1 || shot.duration !== 1 || !Array.isArray(shot.palette))) {
    throw new Error('The validated editorial retime was not preserved.');
  }
  if (project.package.shots.reduce((sum, shot) => sum + shot.duration, 0) !== 8 || project.package.shots[1].voiceover !== '') throw new Error('Narration spacing or runtime changed unexpectedly.');

  const afterFailure = await update(project.id, wrongCount);
  if (afterFailure.response.status !== 400) throw new Error('A rejected edit changed the saved package.');
  let saved = await (await fetch(`${api}/api/content-projects/${project.id}`)).json();
  if (saved.package.shots.length !== 8) throw new Error('Rejected retime corrupted the accepted plan.');

  const approved = await fetch(`${api}/api/content-projects/${project.id}/approve`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ package: saved.package }),
  });
  if (!approved.ok) throw new Error(await approved.text());
  saved = await approved.json();
  for (let attempt = 0; attempt < 240 && saved.status === 'running'; attempt += 1) {
    await delay(500);
    saved = await (await fetch(`${api}/api/content-projects/${project.id}`)).json();
  }
  if (saved.status !== 'completed' || saved.media.durationSeconds !== 8) throw new Error(`Retimed render failed: ${JSON.stringify(saved)}\n${logs}`);
  const rejectedAfterRender = await update(project.id, wrongCount);
  if (rejectedAfterRender.response.status !== 400 || !rejectedAfterRender.body.error.includes('before the first render')) throw new Error(`Post-render structure lock failed: ${JSON.stringify(rejectedAfterRender.body)}`);
  const finalProject = await (await fetch(`${api}/api/content-projects/${project.id}`)).json();
  if (finalProject.package.shots.length !== 8) throw new Error('Rejected post-render edit changed the production.');
  console.log(JSON.stringify({ preRenderRetime: true, originalShots: original.shots.length, retimedShots: finalProject.package.shots.length, exactSeconds: 8, wholeFrameValidation: true, rejectedEditPreservedPlan: true, renderedRetime: true, postRenderStructureLocked: true }, null, 2));
} finally {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  await delay(300);
  await rm(dataDir, { recursive: true, force: true });
}
