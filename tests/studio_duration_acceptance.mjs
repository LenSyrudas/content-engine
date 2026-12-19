import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const python = path.join(root, '.runtime', 'python', 'python.exe');
const diagnostics = path.join(root, 'diagnostics');
const dataDir = await mkdtemp(path.join(diagnostics, 'studio-duration-'));
const port = 7195;
const api = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const started = Date.now();
let logs = '';
const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: root,
  env: {
    ...process.env,
    CONTENT_ENGINE_DATA_DIR: dataDir,
    CONTENT_ENGINE_API_PORT: String(port),
    CONTENT_ENGINE_PYTHON: python,
    CONTENT_MACHINE_LLM_BASE_URL: '',
    CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
    CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
});
server.stdout.on('data', (chunk) => { logs = `${logs}${chunk}`.slice(-60000); });
server.stderr.on('data', (chunk) => { logs = `${logs}${chunk}`.slice(-60000); });

function listening(targetPort) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: targetPort });
    socket.setTimeout(400);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
  });
}

const watchdog = setTimeout(() => {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else server.kill('SIGTERM');
}, 30 * 60 * 1000);

try {
  let ready = false;
  for (let attempt = 0; attempt < 160; attempt += 1) {
    try { ready = (await fetch(`${api}/api/content-engine/status`)).ok; } catch { /* Starting. */ }
    if (ready) break;
    await delay(250);
  }
  if (!ready) throw new Error(`Acceptance server did not start: ${logs}`);

  const productions = [];
  for (const [duration, expectedShots] of [[30, 6], [300, 40]]) {
    const productionStarted = Date.now();
    const response = await fetch(`${api}/api/content-projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'An original cinematic expedition crosses glaciers, clouds, deserts, forests, and oceans toward a dawn observatory, with evolving landscapes and an uplifting orchestral score',
        contentType: 'short-film', aspectRatio: '16:9', duration, quality: 'draft', reviewMode: false,
        videoMode: 'local', useAiImages: false,
      }),
    });
    let project = await response.json();
    if (!response.ok) throw new Error(JSON.stringify(project));
    for (let attempt = 0; attempt < 7200 && project.status === 'running'; attempt += 1) {
      await delay(500);
      project = await (await fetch(`${api}/api/content-projects/${project.id}`)).json();
    }
    if (project.status !== 'completed') throw new Error(`${duration}-second production failed: ${JSON.stringify(project)}\n${logs}`);
    if (project.package.shots.length !== expectedShots || project.package.agents.length !== 5 || project.package.agents.some((agent) => agent.status !== 'completed')) {
      throw new Error(`Incorrect ${duration}-second five-agent plan.`);
    }
    if (Math.abs(project.media.durationSeconds - duration) > 0.2) throw new Error(`Incorrect ${duration}-second master duration.`);
    if (project.media.finishing?.look !== 'neutral' || project.media.finishing?.colorPrimaries !== 'BT.709') throw new Error(`Incorrect finishing metadata: ${JSON.stringify(project.media.finishing)}`);
    const audio = project.media.audio;
    if (audio?.sampleRate !== 48000 || audio?.sampleFormat !== 'PCM 24-bit' || !Number.isFinite(audio?.measuredIntegratedLUFS) || !Number.isFinite(audio?.measuredTruePeakDBTP)) {
      throw new Error(`Missing measured professional audio metadata: ${JSON.stringify(audio)}`);
    }

    const projectRoot = path.join(dataDir, 'content_engine', 'projects', project.id);
    const probeScript = String.raw`
import json, re, subprocess, sys, wave
from pathlib import Path
from content_engine.ffmpeg import FFmpeg
ffmpeg = FFmpeg(Path.cwd()).binary
result = {"masters": [], "streams": {}}
for name in ("master.mp4", "clean-master.mp4"):
    target = Path(sys.argv[1]) / name
    probe = subprocess.run([ffmpeg, "-hide_banner", "-i", str(target)], capture_output=True, text=True)
    raw = probe.stderr
    duration = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", raw)
    dimensions = re.search(r"Stream .*Video:.*?\b(\d{2,5})x(\d{2,5})\b", raw)
    seconds = int(duration.group(1)) * 3600 + int(duration.group(2)) * 60 + float(duration.group(3))
    result["masters"].append({
        "name": name, "durationSeconds": seconds,
        "width": int(dimensions.group(1)), "height": int(dimensions.group(2)),
        "fps24": bool(re.search(r"\b24(?:\.0+)? fps\b", raw)),
        "hasAudio": bool(re.search(r"Stream .*Audio:", raw)),
        "audio48kHz": bool(re.search(r"Stream .*Audio:.*48000 Hz", raw)),
        "bt709": any("Video:" in line and "bt709" in line.lower() and "unknown" not in line.lower() for line in raw.splitlines()),
    })
    result["streams"][name] = [line.strip() for line in raw.splitlines() if "Stream " in line]
for name in ("original-score.wav", "mixed-audio.wav"):
    with wave.open(str(Path(sys.argv[1]) / name), "rb") as wav:
        result[name] = {"sampleRate": wav.getframerate(), "channels": wav.getnchannels(), "sampleWidthBytes": wav.getsampwidth(), "frames": wav.getnframes()}
print(json.dumps(result))
`;
    const probe = spawnSync(python, ['-c', probeScript, projectRoot], { cwd: root, encoding: 'utf8', timeout: 120000 });
    if (probe.status !== 0) throw new Error(probe.stderr || probe.stdout);
    const media = JSON.parse(probe.stdout);
    for (const master of media.masters) {
      if (master.width !== 1280 || master.height !== 720 || Math.abs(master.durationSeconds - duration) > 0.2 || !master.hasAudio || !master.audio48kHz || !master.fps24 || !master.bt709) {
        throw new Error(`Invalid ${duration}-second master: ${JSON.stringify(master)}`);
      }
    }
    if (media['original-score.wav'].sampleRate !== 48000 || media['original-score.wav'].channels !== 2 || media['original-score.wav'].frames !== duration * 48000) {
      throw new Error(`Invalid ${duration}-second original score: ${JSON.stringify(media['original-score.wav'])}`);
    }
    const mixed = media['mixed-audio.wav'];
    if (mixed.sampleRate !== 48000 || mixed.channels !== 2 || mixed.sampleWidthBytes !== 3 || Math.abs(mixed.frames - duration * 48000) > 48000) {
      throw new Error(`Invalid ${duration}-second 24-bit mix: ${JSON.stringify(mixed)}`);
    }
    productions.push({
      requestedSeconds: duration, expectedShots, projectId: project.id,
      agents: project.package.agents.length, shots: project.package.shots.length,
      finishing: project.media.finishing, audio,
      masters: media.masters, streams: media.streams,
      score: media['original-score.wav'], mixedAudio: mixed,
      brandedBytes: (await stat(path.join(projectRoot, 'master.mp4'))).size,
      cleanBytes: (await stat(path.join(projectRoot, 'clean-master.mp4'))).size,
      elapsedSeconds: Math.round((Date.now() - productionStarted) / 1000),
    });
    await writeFile(path.join(diagnostics, 'studio-duration-acceptance-result.json'), JSON.stringify({ status: 'running', completed: productions }, null, 2));
  }
  const report = {
    status: 'passed',
    acceptanceScope: 'Local motion-design generation and mastering reliability; not native LTX 13B long-form generation.',
    productions, elapsedSeconds: Math.round((Date.now() - started) / 1000), bundledPython: true,
  };
  await writeFile(path.join(diagnostics, 'studio-duration-acceptance-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  await writeFile(path.join(diagnostics, 'studio-duration-acceptance-error.txt'), `${error.stack || error}\n\n${logs}`);
  throw error;
} finally {
  clearTimeout(watchdog);
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else server.kill('SIGTERM');
  await delay(500);
  await rm(dataDir, { recursive: true, force: true });
  if (await listening(port)) throw new Error(`Acceptance port ${port} is still running.`);
}
