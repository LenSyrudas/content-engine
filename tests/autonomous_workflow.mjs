import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'autonomous-api-'));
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

async function post(body) {
  const response = await fetch(`${api}/api/content-projects`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { response, value: await response.json() };
}

try {
  let ready = false;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (server.exitCode !== null) throw new Error(logs);
    try {
      const response = await fetch(`${api}/api/content-engine/status`);
      if (response.ok) { ready = true; break; }
    } catch { /* Wait for the listener. */ }
    await delay(200);
  }
  if (!ready) throw new Error(`Content API did not start: ${logs}`);

  const ordinary = await post({ prompt: '', duration: 1, quality: 'draft', reviewMode: false });
  if (ordinary.response.status !== 400) throw new Error(`Blank ordinary brief was accepted: ${JSON.stringify(ordinary.value)}`);
  const invalid = await post({ prompt: '', autonomous: 'true', duration: 1, quality: 'draft' });
  if (invalid.response.status !== 400) throw new Error(`Non-boolean autonomous mode was accepted: ${JSON.stringify(invalid.value)}`);

  const created = await post({
    prompt: 'This supplied prompt must not bypass autonomous ideation', autonomous: true,
    creativeDirection: 'Hopeful science fiction with ocean imagery', reviewMode: true,
    contentType: 'commercial', aspectRatio: '16:9', duration: 1, style: 'noir',
    audience: 'This audience can be replaced autonomously', quality: 'draft',
    useAiImages: false, videoMode: 'local', videoProvider: 'comfy', videoModel: 'auto',
    continuityBible: 'Keep the same original protagonist', referenceStrength: 0.65,
    subjectAnchorStrength: 0.25, seamBlending: false,
  });
  if (!created.response.ok) throw new Error(JSON.stringify(created.value));
  let project = created.value;
  for (let attempt = 0; attempt < 240 && project.status === 'running'; attempt += 1) {
    await delay(500);
    project = await (await fetch(`${api}/api/content-projects/${project.id}`)).json();
  }
  if (project.status !== 'completed') throw new Error(JSON.stringify(project));
  if (project.package.agents.length !== 5 || project.package.shots.length !== 1) throw new Error('Autonomous production did not complete the five-agent handoff.');
  if (!project.spec.autonomous || project.spec.prompt.length < 40 || project.spec.prompt.includes('must not bypass')) throw new Error('An original autonomous prompt was not generated.');
  if (project.spec.duration !== 1 || project.spec.aspectRatio !== '16:9' || project.spec.quality !== 'draft' || project.spec.videoMode !== 'local' || project.spec.videoProvider !== 'comfy' || project.spec.videoModel !== 'auto' || project.spec.referenceStrength !== 0.65 || project.spec.subjectAnchorStrength !== 0.25 || project.spec.continuityBible !== 'Keep the same original protagonist') throw new Error(`Autonomy changed protected resource settings: ${JSON.stringify(project.spec)}`);
  if (!project.spec.creativeDirection.includes('ocean imagery') || project.package.autonomy?.source !== 'Local intelligence' || project.package.autonomy?.concept?.prompt !== project.spec.prompt) throw new Error('Autonomous provenance is incomplete.');
  if (project.studioApproval !== null) throw new Error('Autonomous production incorrectly recorded human release approval.');
  const briefResponse = await fetch(`${api}/api/content-projects/${project.id}/autonomous-brief`);
  const brief = await briefResponse.json();
  if (!briefResponse.ok || brief.concept.prompt !== project.spec.prompt || brief.releaseMode !== 'Automatic rendering; human release approval remains separate') throw new Error('Frozen creative brief is unavailable.');
  const provenance = await (await fetch(`${api}/api/content-projects/${project.id}/provenance`)).json();
  if (provenance.autonomousIdeation?.concept?.prompt !== project.spec.prompt || provenance.humanApproval !== null) throw new Error('Autonomous provenance was not exported.');
  const manifest = await (await fetch(`${api}/api/content-projects/${project.id}/manifest`)).json();
  if (manifest.assets.autonomousBrief !== 'autonomous-brief.json') throw new Error('Content Machine manifest does not include the autonomous brief.');
  const video = await fetch(`${api}${project.videoUrl}`);
  if (!video.ok || (await video.arrayBuffer()).byteLength < 1000) throw new Error('Autonomous master video is invalid.');
  const report = { production: project.id, title: project.package.title, source: project.package.autonomy.source, agents: 5, shots: 1, durationSeconds: project.media.durationSeconds, protectedSettings: true, frozenBrief: true, humanApproval: project.studioApproval };
  await writeFile(path.join(root, 'diagnostics', 'autonomous-workflow-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  await delay(300);
  await rm(dataDir, { recursive: true, force: true });
}
