import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'regeneration-correctness-'));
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

async function getProject(id) {
  return (await fetch(`${api}/api/content-projects/${id}`)).json();
}

async function waitFor(id, expected = 'completed') {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    const project = await getProject(id);
    if (project.status === expected) return project;
    if (project.status === 'failed') throw new Error(JSON.stringify(project));
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${expected}: ${logs}`);
}

async function regenerate(id, packageValue, shotNumbers) {
  const response = await fetch(`${api}/api/content-projects/${id}/regenerate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ package: packageValue, shotNumbers }),
  });
  const project = await response.json();
  return { response, project };
}

try {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { if ((await fetch(`${api}/api/content-engine/status`)).ok) break; } catch { /* Starting. */ }
    await delay(200);
  }
  const created = await fetch(`${api}/api/content-projects`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'linked lantern', contentType: 'short-film', aspectRatio: '16:9', duration: 2, quality: 'draft', reviewMode: false }),
  });
  let project = await created.json();
  if (!created.ok) throw new Error(JSON.stringify(project));
  const id = project.id;
  project = await waitFor(id);
  const projectRoot = path.join(dataDir, 'content_engine', 'projects', id);
  const secondClip = path.join(projectRoot, 'clips', 'shot-02.mp4');
  const firstClip = path.join(projectRoot, 'clips', 'shot-01.mp4');
  const initialSecond = await stat(secondClip);

  const omitted = structuredClone(project.package);
  omitted.shots[0].visual_prompt = 'an edited picture that must not be saved while selecting only another shot';
  omitted.shots[1].voiceover = 'a valid independent narration edit';
  const rejected = await regenerate(id, omitted, [2]);
  if (rejected.response.status !== 400 || !rejected.project.error.includes('Picture-affecting edits')) {
    throw new Error(`Dirty-unselected regeneration was not rejected clearly: ${JSON.stringify(rejected.project)}`);
  }
  project = await getProject(id);
  if (project.package.shots[0].visual_prompt === omitted.shots[0].visual_prompt || project.status !== 'completed') {
    throw new Error('The rejected candidate partially changed the rendered package.');
  }
  const afterRejected = await stat(secondClip);
  if (afterRejected.mtimeMs !== initialSecond.mtimeMs) throw new Error('The rejected request still regenerated a clip.');

  const linked = structuredClone(project.package);
  linked.shots[0].visual_prompt = 'an intentionally regenerated opening lantern with dependent motion';
  const expanded = await regenerate(id, linked, [1]);
  if (!expanded.response.ok) throw new Error(JSON.stringify(expanded.project));
  project = await waitFor(id);
  if (JSON.stringify(project.operation?.shotNumbers) !== '[1,2]') {
    throw new Error(`Previous-frame dependency expansion failed: ${JSON.stringify(project.operation)}`);
  }
  const afterLinked = await stat(secondClip);
  if (afterLinked.mtimeMs <= afterRejected.mtimeMs) throw new Error('The dependent second shot was not regenerated.');
  const beforeVoiceOnly = await stat(firstClip);

  const voiceOnly = structuredClone(project.package);
  const replacement = 'Replacement narration is allowed to change without falsely dirtying the opening picture';
  voiceOnly.shots[0].voiceover = replacement;
  const narrated = await regenerate(id, voiceOnly, [2]);
  if (!narrated.response.ok) throw new Error(JSON.stringify(narrated.project));
  project = await waitFor(id);
  const afterVoiceOnly = await stat(firstClip);
  if (afterVoiceOnly.mtimeMs !== beforeVoiceOnly.mtimeMs) throw new Error('A different selected shot caused the voiceover-edited picture to regenerate.');
  const captions = await readFile(path.join(projectRoot, 'captions.srt'), 'utf8');
  if (!captions.includes(replacement)) throw new Error('The rebuilt captions did not retain the independent voiceover edit.');

  console.log(JSON.stringify({
    dirtyUnselectedRejected: true,
    continuityExpandedShots: [1, 2],
    voiceOnlySelectionSafe: true,
  }, null, 2));
} finally {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  await delay(300);
  await rm(dataDir, { recursive: true, force: true });
}
