import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const python = path.join(root, '.runtime', 'python', 'python.exe');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'long-duration-'));
const port = 7187;
const api = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const started = Date.now();
const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: root,
  env: { ...process.env, CONTENT_ENGINE_DATA_DIR: dataDir, CONTENT_ENGINE_API_PORT: String(port), CONTENT_ENGINE_PYTHON: python, CONTENT_MACHINE_LLM_BASE_URL: '', CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (chunk) => { logs += chunk; });
server.stderr.on('data', (chunk) => { logs += chunk; });

try {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { if ((await fetch(`${api}/api/content-engine/status`)).ok) break; } catch { /* Starting. */ }
    await delay(200);
  }
  const response = await fetch(`${api}/api/content-projects`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'A cinematic expedition crosses glaciers, clouds, deserts, forests, and oceans toward a dawn observatory', contentType: 'short-film', aspectRatio: '16:9', duration: 60, quality: 'draft', reviewMode: false }),
  });
  let project = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(project));
  for (let attempt = 0; attempt < 600 && project.status === 'running'; attempt += 1) {
    await delay(500);
    project = await (await fetch(`${api}/api/content-projects/${project.id}`)).json();
  }
  if (project.status !== 'completed') throw new Error(JSON.stringify(project));
  if (project.package.shots.length !== 8 || Math.abs(project.media.durationSeconds - 60) > 0.2) throw new Error('Long production was truncated or has the wrong shot count.');
  const projectRoot = path.join(dataDir, 'content_engine', 'projects', project.id);
  const probe = spawnSync(python, ['-c', 'import json,sys; from pathlib import Path; from content_engine.ffmpeg import FFmpeg; f=FFmpeg(Path.cwd()); print(json.dumps([vars(f.probe(Path(sys.argv[1]))),vars(f.probe(Path(sys.argv[2])))]))', path.join(projectRoot, 'master.mp4'), path.join(projectRoot, 'clean-master.mp4')], { cwd: root, encoding: 'utf8' });
  if (probe.status !== 0) throw new Error(probe.stderr);
  const probes = JSON.parse(probe.stdout);
  for (const media of probes) {
    if (media.width !== 1280 || media.height !== 720 || Math.abs(media.duration_seconds - 60) > 0.2 || !media.has_audio) throw new Error(`Invalid long master: ${JSON.stringify(media)}`);
  }
  const master = await stat(path.join(projectRoot, 'master.mp4'));
  const clean = await stat(path.join(projectRoot, 'clean-master.mp4'));
  const report = { requestedSeconds: 60, shots: project.package.shots.length, masters: probes, brandedBytes: master.size, cleanBytes: clean.size, elapsedSeconds: Math.round((Date.now() - started) / 1000), bundledPython: true };
  await writeFile(path.join(root, 'diagnostics', 'long-duration-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  await delay(300);
  await rm(dataDir, { recursive: true, force: true });
}
