import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'ltx-continuity-recovery-'));
const servicesRoot = path.join(root, '.local-services');
const port = await findFreePort();
const api = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let server;
let logs = '';
let timedOut = false;
let projectId;
let interruptedPromptId;

function listening(targetPort) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: targetPort });
    socket.setTimeout(500);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
  });
}

function launch() {
  server = spawn(process.execPath, ['server/index.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      CONTENT_ENGINE_DATA_DIR: dataDir,
      CONTENT_ENGINE_API_PORT: String(port),
      CONTENT_ENGINE_PYTHON: path.join(root, '.runtime', 'python', 'python.exe'),
      CONTENT_ENGINE_LOCAL_SERVICES_ROOT: servicesRoot,
      CONTENT_ENGINE_COMFY_BASE_URL: 'http://127.0.0.1:8188',
      CONTENT_ENGINE_COMFY_DEVICE: 'directml',
      CONTENT_ENGINE_COMFY_CHECKPOINT: 'DreamShaper8_LCM.safetensors',
      CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW: path.join(root, 'workflows', 'ltx-video-api.json'),
      CONTENT_ENGINE_COMFY_POLL_INTERVAL: '0.1',
      CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
      CONTENT_MACHINE_LLM_API_KEY: '', CONTENT_MACHINE_IMAGE_API_KEY: '',
      CONTENT_ENGINE_VIDEO_API_KEY: '', CONTENT_ENGINE_AUDIO_API_KEY: '', RUNWAYML_API_SECRET: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (chunk) => { logs = `${logs}${chunk}`.slice(-40000); });
  server.stderr.on('data', (chunk) => { logs = `${logs}${chunk}`.slice(-40000); });
}

function killServer() {
  if (!server || server.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else server.kill('SIGKILL');
}

async function request(route, method = 'GET', body) {
  const response = await fetch(`${api}${route}`, {
    method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${method} ${route}: ${JSON.stringify(data)}`);
  return data;
}

async function waitForApi() {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`Server exited: ${logs}`);
    try { return await request('/api/content-engine/status'); } catch { await delay(250); }
  }
  throw new Error(`API startup timed out: ${logs}`);
}

async function waitForPortsToClose() {
  for (let attempt = 0; attempt < 100 && (await listening(port) || await listening(8188)); attempt += 1) await delay(100);
  if (await listening(port) || await listening(8188)) throw new Error('Interrupted test services did not stop.');
}

async function stopManaged() {
  try { await request('/api/content-engine/local-comfy/stop', 'POST', {}); } catch { /* Already stopped. */ }
}

const watchdog = setTimeout(() => { timedOut = true; killServer(); }, 280000);

try {
  launch();
  await waitForApi();
  const created = await request('/api/content-projects', 'POST', {
    prompt: 'A single small red sailboat with one white sail moves through rolling turquoise waves at golden hour. Water-level tracking cameras follow the same boat. Natural realistic motion, cinematic live-action footage, no text.',
    contentType: 'short-film', aspectRatio: '16:9', duration: 2, quality: 'draft', reviewMode: false,
    useAiImages: false, imageProvider: 'comfy', videoMode: 'ai-video', videoProvider: 'comfy',
    continuityBible: 'Exactly the same red sailboat with one white sail in both shots. Consistent golden-hour lighting and turquoise water.',
    providerFallback: false,
  });
  projectId = created.id;
  const projectRoot = path.join(dataDir, 'content_engine', 'projects', projectId);
  const clips = path.join(projectRoot, 'clips');
  const firstProvider = path.join(clips, 'shot-01.provider.json');
  const secondTask = path.join(clips, 'shot-02.task.json');
  let interrupted = false;
  for (let attempt = 0; attempt < 1800; attempt += 1) {
    if (existsSync(firstProvider) && existsSync(secondTask)) { interrupted = true; break; }
    const production = await request(`/api/content-projects/${projectId}`);
    if (['failed', 'cancelled'].includes(production.status)) throw new Error(`Production failed before interruption: ${JSON.stringify(production)}`);
    if (production.status === 'completed') throw new Error('Generation completed before the recovery interruption could be applied.');
    await delay(100);
  }
  if (!interrupted) throw new Error('The second native shot did not reach its prompt checkpoint.');
  interruptedPromptId = JSON.parse(await readFile(secondTask, 'utf8')).promptId;
  console.log(`Interrupting shot 2 at ComfyUI prompt ${interruptedPromptId}.`);
  killServer();
  await waitForPortsToClose();

  launch();
  await waitForApi();
  let production;
  for (let attempt = 0; attempt < 2400; attempt += 1) {
    production = await request(`/api/content-projects/${projectId}`);
    if (production.status === 'completed') break;
    if (['failed', 'cancelled'].includes(production.status)) throw new Error(`Recovered production failed: ${JSON.stringify(production)}\n${logs}`);
    await delay(100);
  }
  if (production?.status !== 'completed') throw new Error(`Recovered production did not finish: ${JSON.stringify(production)}`);
  const recoveredPromptId = JSON.parse(await readFile(secondTask, 'utf8')).promptId;
  if (!recoveredPromptId || recoveredPromptId === interruptedPromptId) throw new Error(`Stale prompt was not resubmitted: ${interruptedPromptId} → ${recoveredPromptId}`);
  const shots = production.media.aiVideoShots;
  if (shots?.length !== 2 || production.media.videoGenerationMode !== 'ComfyUI AI video' || production.media.aiVideoWarnings?.length) throw new Error(`Unexpected production metadata: ${JSON.stringify(production.media)}`);
  if (shots[0].referenceGuided || shots[0].referenceSource !== 'text-only' || !shots[1].referenceGuided || shots[1].referenceSource !== 'previous-shot-final-frame' || !shots[1].subjectAnchorGuided || shots[1].subjectAnchorSource !== 'first-shot-first-frame' || shots[1].subjectAnchorStrength !== 0.20) throw new Error(`Continuity metadata is wrong: ${JSON.stringify(shots)}`);
  const continuityReference = path.join(projectRoot, 'frames', 'continuity-02.png');
  const subjectAnchor = path.join(projectRoot, 'frames', 'subject-anchor.png');
  if (!existsSync(continuityReference) || (await stat(continuityReference)).size < 100 || !existsSync(subjectAnchor) || (await stat(subjectAnchor)).size < 100) throw new Error('The previous-shot continuity frame or persistent subject anchor was not created.');

  const native = shots.map((shot) => path.join(projectRoot, 'clips', 'clean', shot.nativeVideoName));
  const master = path.join(projectRoot, 'master.mp4');
  const diagnosticMaster = path.join(root, 'diagnostics', 'ltx-continuity-recovery-master.mp4');
  const contact = path.join(root, 'diagnostics', 'ltx-continuity-recovery-contact.jpg');
  await copyFile(master, diagnosticMaster);
  await copyFile(continuityReference, path.join(root, 'diagnostics', 'ltx-continuity-reference.png'));
  const inspection = spawnSync(path.join(servicesRoot, 'comfyui-directml-venv', 'Scripts', 'python.exe'), ['-c', `
import av,json,sys
import numpy as np
from PIL import Image,ImageDraw
metrics=[]
rows=[]
for target in sys.argv[1:3]:
    frames=[]
    with av.open(target) as container:
        stream=container.streams.video[0]
        fps=float(stream.average_rate)
        for frame in container.decode(video=0): frames.append(frame.to_ndarray(format="rgb24"))
    diffs=[float(np.abs(frames[i].astype(np.float32)-frames[i-1].astype(np.float32)).mean()) for i in range(1,len(frames))]
    assert len(frames)==25 and frames[0].shape[:2]==(288,512) and fps==24
    assert min(diffs)>0.05
    metrics.append({"width":512,"height":288,"frames":len(frames),"fps":fps,"minimumAdjacentDifference":min(diffs),"meanAdjacentDifference":float(np.mean(diffs))})
    rows.append([frames[0],frames[len(frames)//2],frames[-1]])
with av.open(sys.argv[3]) as container:
    stream=container.streams.video[0]
    master={"width":stream.width,"height":stream.height,"fps":float(stream.average_rate),"frames":sum(1 for _ in container.decode(video=0))}
assert master["frames"]>=46
sheet=Image.new("RGB",(1536,620),(12,16,20)); draw=ImageDraw.Draw(sheet)
for row,frames in enumerate(rows):
    for column,frame in enumerate(frames):
        image=Image.fromarray(frame); x=column*512; y=row*310
        sheet.paste(image,(x,y)); draw.text((x+10,y+292),f"Shot {row+1} · frame {[1,13,25][column]}",fill=(235,235,235))
sheet.save(sys.argv[4],quality=93)
print(json.dumps({"nativeShots":metrics,"master":master}))
`, ...native, master, contact], { cwd: root, encoding: 'utf8' });
  if (inspection.status !== 0) throw new Error(inspection.stderr);
  const videoMetrics = JSON.parse(inspection.stdout.trim().split('\n').pop());
  const report = {
    status: 'passed', projectId, dataDir,
    interruption: { shot: 2, stalePromptId: interruptedPromptId, recoveredPromptId, applicationAndComfyRestarted: true, stalePromptResubmitted: true },
    continuity: shots.map(({ shot, referenceGuided, referenceSource, generationWidth, generationHeight, generationFrames, diffusionSteps }) => ({ shot, referenceGuided, referenceSource, generationWidth, generationHeight, generationFrames, diffusionSteps })),
    videoGenerationMode: production.media.videoGenerationMode, warnings: production.media.aiVideoWarnings,
    videoMetrics, master: diagnosticMaster, contactSheet: contact,
    masterBytes: (await stat(master)).size,
  };
  await writeFile(path.join(root, 'diagnostics', 'ltx-continuity-recovery-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  await writeFile(path.join(root, 'diagnostics', 'ltx-continuity-recovery-error.txt'), `${error.stack || error}\n${logs}`);
  throw error;
} finally {
  clearTimeout(watchdog);
  await stopManaged();
  killServer();
  await delay(1000);
  await writeFile(path.join(root, 'diagnostics', 'ltx-continuity-recovery-app.log'), logs);
  if (!timedOut && (await listening(8188) || await listening(port))) throw new Error('A continuity-recovery validation service is still running.');
}
