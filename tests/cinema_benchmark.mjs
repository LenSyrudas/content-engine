import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const benchmarkLabel = process.env.CONTENT_ENGINE_BENCHMARK_LABEL || 'baseline';
const benchmarkSuffix = benchmarkLabel === 'baseline' ? '' : `-${benchmarkLabel}`;
const referenceStrength = Number(process.env.CONTENT_ENGINE_BENCHMARK_REFERENCE_STRENGTH ?? 0.85);
const subjectAnchorStrength = Number(process.env.CONTENT_ENGINE_BENCHMARK_ANCHOR_STRENGTH ?? 0.20);
const seamBlending = process.env.CONTENT_ENGINE_BENCHMARK_SEAM_BLENDING === '1';
if (!/^[a-z0-9-]*$/.test(benchmarkLabel)) throw new Error('Benchmark label may contain lowercase letters, numbers, and hyphens only.');
if (!Number.isFinite(referenceStrength) || referenceStrength < 0 || referenceStrength > 1) throw new Error('Benchmark reference strength must be from 0 to 1.');
if (!Number.isFinite(subjectAnchorStrength) || subjectAnchorStrength < 0 || subjectAnchorStrength > 1) throw new Error('Benchmark subject anchor strength must be from 0 to 1.');
const dataDir = path.join(root, 'diagnostics', `cinema-benchmark${benchmarkSuffix}-data`);
const statePath = path.join(root, 'diagnostics', `cinema-benchmark${benchmarkSuffix}-state.json`);
const reportPath = path.join(root, 'diagnostics', `cinema-benchmark${benchmarkSuffix}-result.json`);
const port = await findFreePort();
const api = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const startedAt = Date.now();
let state = { projectId: null, firstStartedAt: new Date().toISOString(), shots: [] };
try { state = JSON.parse(await readFile(statePath, 'utf8')); } catch { /* First batch. */ }
await mkdir(dataDir, { recursive: true });
if (state.projectId) {
  const clips = path.join(dataDir, 'content_engine', 'projects', state.projectId, 'clips');
  try {
    for (const name of await readdir(clips)) {
      if (/^shot-\d+\.task\.json$/.test(name) && !existsSync(path.join(clips, name.replace('.task.json', '.provider.json')))) await rm(path.join(clips, name), { force: true });
    }
  } catch { /* No incomplete provider tasks on the first batch. */ }
}
let logs = '';
const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: root,
  env: {
    ...process.env,
    CONTENT_ENGINE_DATA_DIR: dataDir,
    CONTENT_ENGINE_API_PORT: String(port),
    CONTENT_ENGINE_PYTHON: path.join(root, '.runtime', 'python', 'python.exe'),
    CONTENT_ENGINE_LOCAL_SERVICES_ROOT: path.join(root, '.local-services'),
    CONTENT_ENGINE_COMFY_BASE_URL: 'http://127.0.0.1:8188',
    CONTENT_ENGINE_COMFY_DEVICE: 'directml',
    CONTENT_ENGINE_COMFY_CHECKPOINT: 'DreamShaper8_LCM.safetensors',
    CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW: path.join(root, 'workflows', 'ltx-video-api.json'),
    CONTENT_ENGINE_COMFY_POLL_INTERVAL: '0.25',
    CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
    CONTENT_MACHINE_LLM_API_KEY: '', CONTENT_MACHINE_IMAGE_API_KEY: '',
    CONTENT_ENGINE_VIDEO_API_KEY: '', CONTENT_ENGINE_AUDIO_API_KEY: '', RUNWAYML_API_SECRET: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', (chunk) => { logs += chunk; });
server.stderr.on('data', (chunk) => { logs += chunk; });

function stop() {
  if (server.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else server.kill('SIGTERM');
}

async function request(route, method = 'GET', body) {
  const response = await fetch(`${api}${route}`, {
    method, headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(data));
  return data;
}

async function providerRecords() {
  if (!state.projectId) return [];
  const clips = path.join(dataDir, 'content_engine', 'projects', state.projectId, 'clips');
  try {
    const files = (await readdir(clips)).filter((name) => /^shot-\d+\.provider\.json$/.test(name)).sort();
    return Promise.all(files.map(async (name) => JSON.parse(await readFile(path.join(clips, name), 'utf8'))));
  } catch { return []; }
}

let completed = false;
try {
  let ready = false;
  for (let attempt = 0; attempt < 160; attempt += 1) {
    try { await request('/api/content-engine/status'); ready = true; break; } catch { await delay(250); }
  }
  if (!ready) throw new Error(`API did not start: ${logs}`);
  if (!state.projectId) {
    const created = await request('/api/content-projects', 'POST', {
      prompt: 'A cinematic live-action red sailboat journey through turquoise ocean waves at golden hour. The boat remains visible and well framed throughout every shot. Water-level tracking cameras follow its movement, with white spray, natural realistic motion, detailed water, and no text.',
      contentType: 'short-film', aspectRatio: '16:9', duration: 15, quality: 'cinema', reviewMode: false,
      useAiImages: false, imageProvider: 'comfy', videoMode: 'ai-video', videoProvider: 'comfy',
      continuityBible: 'The same red sailboat stays visible and centered or clearly framed in every shot. Tracking cameras follow the boat and never leave it behind. Consistent golden-hour lighting, turquoise water, realistic live-action footage.',
      providerFallback: false, referenceStrength, subjectAnchorStrength, subjectAnchorAsset: '', seamBlending,
    });
    state.projectId = created.id;
    await writeFile(statePath, JSON.stringify(state, null, 2));
  }
  const recovered = await request(`/api/content-projects/${state.projectId}`);
  if (['failed', 'cancelled'].includes(recovered.status)) await request(`/api/content-projects/${state.projectId}/retry`, 'POST', {});
  const initialRecords = await providerRecords();
  const initialCount = initialRecords.length;
  console.log(`Cinema benchmark: ${initialCount} of 5 native shots already complete; project ${state.projectId}.`);
  const deadline = Date.now() + 270000;
  let production;
  let advanced = false;
  while (Date.now() < deadline) {
    production = await request(`/api/content-projects/${state.projectId}`);
    if (production.status === 'completed') { completed = true; break; }
    if (production.status === 'failed' || production.status === 'cancelled') throw new Error(JSON.stringify(production));
    const records = await providerRecords();
    if (records.length > initialCount) {
      const shot = records.at(-1);
      advanced = true;
      state.shots = [...state.shots.filter((item) => item.shot !== shot.shot), { ...shot, batchSeconds: Math.round((Date.now() - startedAt) / 1000) }].sort((a, b) => a.shot - b.shot);
      await writeFile(statePath, JSON.stringify(state, null, 2));
      console.log(`Cinema benchmark: native shot ${shot.shot} completed in this batch; stopping cleanly for the next resumable batch.`);
      break;
    }
    await delay(500);
  }
  if (!completed && !advanced) throw new Error(`Cinema batch timed out after ${initialCount} completed shots. ${logs.slice(-2000)}`);
  if (completed) {
    if (production.media.videoGenerationMode !== 'ComfyUI AI video' || production.media.aiVideoShots.length !== 5 || production.media.aiVideoWarnings.length || production.media.aiKeyframes) throw new Error(`Unexpected production metadata: ${JSON.stringify(production.media)}`);
    const [firstShot, ...continuedShots] = production.media.aiVideoShots;
    if (firstShot.referenceGuided || firstShot.referenceSource !== 'text-only' || continuedShots.some((shot) => !shot.referenceGuided || shot.referenceSource !== 'previous-shot-final-frame' || shot.referenceStrength !== referenceStrength || (subjectAnchorStrength > 0 && (!shot.subjectAnchorGuided || shot.subjectAnchorSource !== 'first-shot-first-frame' || shot.subjectAnchorStrength !== subjectAnchorStrength || shot.subjectAnchorMode !== 'separate-end-keyframe')))) throw new Error(`Cinema continuity metadata is incomplete: ${JSON.stringify(production.media.aiVideoShots)}`);
    if (production.media.seamBlending !== seamBlending || production.media.seamFrames !== (seamBlending ? 6 : 0) || production.media.continuityReportName !== 'continuity-report.json' || production.media.continuity?.subjectAnchorStrength !== subjectAnchorStrength || production.media.continuity?.seamBlending !== seamBlending) throw new Error(`Cinema seam or boundary screening was not applied: ${JSON.stringify(production.media)}`);
    const projectRoot = path.join(dataDir, 'content_engine', 'projects', state.projectId);
    const master = path.join(projectRoot, 'master.mp4');
    const diagnosticMaster = path.join(root, 'diagnostics', `ltx-cinema-15s${benchmarkSuffix}-master.mp4`);
    await copyFile(master, diagnosticMaster);
    const diagnosticContinuity = path.join(root, 'diagnostics', `ltx-cinema-15s${benchmarkSuffix}-continuity.json`);
    await copyFile(path.join(projectRoot, 'continuity-report.json'), diagnosticContinuity);
    const native = production.media.aiVideoShots.map((shot) => path.join(projectRoot, 'clips', 'clean', shot.nativeVideoName));
    const contact = path.join(root, 'diagnostics', `ltx-cinema-15s${benchmarkSuffix}-contact.jpg`);
    const inspection = spawnSync(path.join(root, '.local-services', 'comfyui-directml-venv', 'Scripts', 'python.exe'), ['-c', `
import av,json,sys
import numpy as np
from PIL import Image,ImageDraw
metrics=[]
selected=[]
for target in sys.argv[1:6]:
    frames=[]
    with av.open(target) as container:
        stream=container.streams.video[0]
        fps=float(stream.average_rate)
        for frame in container.decode(video=0): frames.append(frame.to_ndarray(format="rgb24"))
    diffs=[float(np.abs(frames[i].astype(np.float32)-frames[i-1].astype(np.float32)).mean()) for i in range(1,len(frames))]
    assert len(frames)==73 and frames[0].shape[:2]==(512,768) and fps==24
    assert min(diffs)>0.05
    metrics.append({"width":768,"height":512,"frames":len(frames),"fps":fps,"minimumAdjacentDifference":min(diffs),"meanAdjacentDifference":float(np.mean(diffs))})
    selected.append(frames[len(frames)//2])
with av.open(sys.argv[6]) as container:
    stream=container.streams.video[0]
    master={"width":stream.width,"height":stream.height,"fps":float(stream.average_rate),"frames":sum(1 for _ in container.decode(video=0))}
sheet=Image.new("RGB",(1152,572),(12,16,20)); draw=ImageDraw.Draw(sheet)
for i,frame in enumerate(selected):
    image=Image.fromarray(frame).resize((384,256)); x=(i%3)*384; y=(i//3)*286
    sheet.paste(image,(x,y)); draw.text((x+10,y+264),f"Shot {i+1} · native frame 37",fill=(235,235,235))
sheet.save(sys.argv[7],quality=93)
print(json.dumps({"nativeShots":metrics,"master":master}))
`, ...native, master, contact], { cwd: root, encoding: 'utf8' });
    if (inspection.status !== 0) throw new Error(inspection.stderr);
    const videoMetrics = JSON.parse(inspection.stdout.trim().split('\n').pop());
    const report = {
      status: 'passed', projectId: state.projectId, quality: 'cinema', model: 'LTX Video 2B 0.9.5',
      durationSeconds: production.media.durationSeconds, shots: production.media.aiVideoShots.length,
      diffusionSteps: 20, generationDimensions: [768, 512], nativeFramesPerShot: 73,
      referenceStrength, subjectAnchorStrength, seamBlending: production.media.seamBlending, seamFrames: production.media.seamFrames,
      boundaryQuality: production.media.continuity, continuityWarnings: production.media.continuityWarnings,
      batchTimings: state.shots.map(({ shot, batchSeconds }) => ({ shot, batchSeconds })),
      totalBatchSeconds: state.shots.reduce((sum, shot) => sum + shot.batchSeconds, 0),
      wallSeconds: Math.round((Date.now() - new Date(state.firstStartedAt).getTime()) / 1000),
      videoGenerationMode: production.media.videoGenerationMode, warnings: production.media.aiVideoWarnings,
      continuity: production.media.aiVideoShots.map(({ shot, referenceGuided, referenceSource, referenceStrength, subjectAnchorGuided, subjectAnchorSource, subjectAnchorRole, subjectAnchorStrength, subjectAnchorMode }) => ({ shot, referenceGuided, referenceSource, referenceStrength, subjectAnchorGuided, subjectAnchorSource, subjectAnchorRole, subjectAnchorStrength, subjectAnchorMode })),
      proceduralFallback: false, videoMetrics, master: diagnosticMaster, contactSheet: contact, continuityReport: diagnosticContinuity,
    };
    await writeFile(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  }
} catch (error) {
  await writeFile(path.join(root, 'diagnostics', 'cinema-benchmark-error.txt'), `${error.stack || error}\n${logs}`);
  throw error;
} finally {
  stop();
  await delay(1000);
  await writeFile(path.join(root, 'diagnostics', `cinema-benchmark-batch-${Date.now()}.log`), logs);
  if (!completed) console.log(`Batch finished in ${Math.round((Date.now() - startedAt) / 1000)} seconds. Run the same command to resume.`);
}
