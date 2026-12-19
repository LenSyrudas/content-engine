import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const python = path.join(root, '.runtime', 'python', 'python.exe');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'custom-duration-'));
const port = await findFreePort();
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
  for (const duration of [0, -1, 1.5, '1.5']) {
    const response = await fetch(`${api}/api/content-projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Invalid duration validation', duration, quality: 'draft', reviewMode: false }),
    });
    if (response.status !== 400) throw new Error(`Duration ${duration} should have been rejected: ${await response.text()}`);
  }

  const productions = [];
  for (const [duration, expectedShots] of [[1, 1], [75, 10]]) {
    const response = await fetch(`${api}/api/content-projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'A cinematic expedition through glaciers, clouds, forests, and oceans toward a dawn observatory', contentType: 'short-film', aspectRatio: '16:9', duration, quality: 'draft', reviewMode: false }),
    });
    let project = await response.json();
    if (!response.ok) throw new Error(JSON.stringify(project));
    for (let attempt = 0; attempt < 900 && project.status === 'running'; attempt += 1) {
      await delay(500);
      project = await (await fetch(`${api}/api/content-projects/${project.id}`)).json();
    }
    if (project.status !== 'completed') throw new Error(`${JSON.stringify(project)}\n${logs}`);
    if (project.package.shots.length !== expectedShots || project.package.agents.length !== 5) throw new Error(`Incorrect ${duration}-second plan.`);
    if (Math.abs(project.media.durationSeconds - duration) > 0.2) throw new Error(`Incorrect ${duration}-second master duration.`);
    const projectRoot = path.join(dataDir, 'content_engine', 'projects', project.id);
    const probeScript = 'import json,sys,wave; from pathlib import Path; from content_engine.ffmpeg import FFmpeg; f=FFmpeg(Path.cwd()); w=wave.open(sys.argv[3],"rb"); print(json.dumps({"masters":[vars(f.probe(Path(sys.argv[1]))),vars(f.probe(Path(sys.argv[2])))],"scoreRate":w.getframerate(),"scoreFrames":w.getnframes(),"scoreChannels":w.getnchannels()})); w.close()';
    const probe = spawnSync(python, ['-c', probeScript, path.join(projectRoot, 'master.mp4'), path.join(projectRoot, 'clean-master.mp4'), path.join(projectRoot, 'original-score.wav')], { cwd: root, encoding: 'utf8' });
    if (probe.status !== 0) throw new Error(probe.stderr);
    const media = JSON.parse(probe.stdout);
    for (const master of media.masters) {
      if (master.width !== 1280 || master.height !== 720 || Math.abs(master.duration_seconds - duration) > 0.2 || !master.has_audio) throw new Error(`Invalid ${duration}-second master: ${JSON.stringify(master)}`);
    }
    if (media.scoreRate !== 48000 || media.scoreChannels !== 2 || media.scoreFrames !== duration * 48000) throw new Error(`Invalid streamed score: ${JSON.stringify(media)}`);
    productions.push({
      requestedSeconds: duration,
      shots: project.package.shots.length,
      agents: project.package.agents.length,
      masters: media.masters,
      score: { sampleRate: media.scoreRate, frames: media.scoreFrames, channels: media.scoreChannels },
      brandedBytes: (await stat(path.join(projectRoot, 'master.mp4'))).size,
      cleanBytes: (await stat(path.join(projectRoot, 'clean-master.mp4'))).size,
    });
  }
  const report = { invalidDurationsRejected: [0, -1, 1.5, '1.5'], productions, elapsedSeconds: Math.round((Date.now() - started) / 1000), bundledPython: true };
  await writeFile(path.join(root, 'diagnostics', 'custom-duration-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  await delay(300);
  await rm(dataDir, { recursive: true, force: true });
}
