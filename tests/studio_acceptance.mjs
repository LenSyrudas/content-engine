import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const diagnostics = path.join(root, 'diagnostics');
const dataDir = path.join(diagnostics, 'studio-acceptance-60s-data');
const statePath = path.join(diagnostics, 'studio-acceptance-60s-state.json');
const resultPath = path.join(diagnostics, 'studio-acceptance-60s-result.json');
const stage = process.env.CONTENT_ENGINE_ACCEPTANCE_STAGE || 'plan';
if (!['plan', 'render', 'mix'].includes(stage)) throw new Error('Acceptance stage must be plan, render, or mix.');
const port = await findFreePort();
const api = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
await mkdir(dataDir, { recursive: true });

function listening(targetPort) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: targetPort });
    socket.setTimeout(500);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
  });
}

const preserveExternalOllama = await listening(11434);
for (const targetPort of [port, 5050, 8188, ...(!preserveExternalOllama ? [11434] : [])]) {
  if (await listening(targetPort)) throw new Error(`Acceptance requires port ${targetPort} to be free; no existing service was stopped.`);
}

let state = { projectId: null, firstStartedAt: new Date().toISOString(), shots: [], totalBatches: 0 };
try { state = JSON.parse(await readFile(statePath, 'utf8')); } catch { /* First acceptance stage. */ }
state.totalBatches = (state.totalBatches || 0) + 1;
await writeFile(statePath, JSON.stringify(state, null, 2));

const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: root,
  env: {
    ...process.env,
    CONTENT_ENGINE_DATA_DIR: dataDir,
    CONTENT_ENGINE_API_PORT: String(port),
    CONTENT_ENGINE_PYTHON: path.join(root, '.runtime', 'python', 'python.exe'),
    CONTENT_ENGINE_LOCAL_SERVICES_ROOT: path.join(root, '.local-services'),
    CONTENT_ENGINE_INSTALLER_CACHE: path.join(root, '.local-services', 'downloads'),
    CONTENT_ENGINE_COMFY_DEVICE: 'directml',
    CONTENT_ENGINE_COMFY_BASE_URL: 'http://127.0.0.1:8188',
    CONTENT_ENGINE_COMFY_CHECKPOINT: 'DreamShaper8_LCM.safetensors',
    CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW: path.join(root, 'workflows', 'ltx-video-api.json'),
    CONTENT_ENGINE_COMFY_POLL_INTERVAL: '0.25',
    CONTENT_MACHINE_LLM_API_KEY: '', CONTENT_MACHINE_IMAGE_API_KEY: '', CONTENT_ENGINE_VIDEO_API_KEY: '', RUNWAYML_API_SECRET: '', CONTENT_ENGINE_AUDIO_API_KEY: '',
    CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
    CONTENT_MACHINE_LLM_TIMEOUT: '240', CONTENT_ENGINE_AUDIO_TIMEOUT: '240',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (chunk) => { logs += chunk; });
server.stderr.on('data', (chunk) => { logs += chunk; });

async function request(route, options = {}) {
  const response = await fetch(`${api}${route}`, options);
  const data = await response.json();
  if (!response.ok) throw new Error(`${route}: ${JSON.stringify(data)}`);
  return data;
}

async function project() {
  if (!state.projectId) return null;
  return request(`/api/content-projects/${state.projectId}`);
}

async function providerRecords() {
  if (!state.projectId) return [];
  const clips = path.join(dataDir, 'content_engine', 'projects', state.projectId, 'clips');
  try {
    const files = (await readdir(clips)).filter((name) => /^shot-\d+\.provider\.json$/.test(name)).sort();
    return Promise.all(files.map(async (name) => JSON.parse(await readFile(path.join(clips, name), 'utf8'))));
  } catch { return []; }
}

async function stopManaged() {
  for (const kind of ['kokoro', 'ollama', 'comfy']) {
    try { await request(`/api/content-engine/local-${kind}/stop`, { method: 'POST' }); } catch { /* The app may already be stopped. */ }
  }
}

async function waitForProduction(label, deadlineMs) {
  const started = Date.now();
  let lastProgress = '';
  while (Date.now() - started < deadlineMs) {
    const production = await project();
    const progress = JSON.stringify(production.progress);
    if (progress !== lastProgress) { console.log(`${label}: ${progress}`); lastProgress = progress; }
    if (production.status !== 'running') return production;
    await delay(500);
  }
  throw new Error(`${label} exceeded ${Math.round(deadlineMs / 1000)} seconds.`);
}

let completed = false;
try {
  let providers;
  for (let attempt = 0; attempt < 160; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`Server exited: ${logs}`);
    try { providers = await request('/api/content-engine/providers'); break; } catch { await delay(250); }
  }
  if (!providers) throw new Error(`API did not start: ${logs}`);
  if (!providers.localOllama.modelInstalled || !providers.localKokoro.installation.available || !providers.localComfy.installations.directml.available || !providers.configured.comfyVideo) {
    throw new Error(`A required local provider is missing: ${JSON.stringify(providers)}`);
  }

  if (stage === 'plan') {
    let planned = await project();
    if (!planned) {
      const created = await request('/api/content-projects', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'A solitary red sailboat makes a hopeful journey through turquoise ocean waves at golden dawn. Keep the same boat visible and well framed, with fine white spray, water-level tracking cameras, natural cinematic motion, and a concise hopeful narration arc. No typography or logos in generated imagery.',
          contentType: 'short-film', aspectRatio: '16:9', duration: 60, quality: 'cinema', reviewMode: true,
          useAiImages: false, imageProvider: 'comfy', videoMode: 'ai-video', videoProvider: 'comfy',
          continuityBible: 'The same red sailboat remains the hero subject in every shot. Consistent golden-dawn lighting, turquoise water, realistic live-action motion, and coherent camera direction. No text, logos, or watermarks in the generated pictures.',
          providerFallback: false, referenceStrength: 0.85, subjectAnchorStrength: 0.2, subjectAnchorAsset: '', seamBlending: false,
        }),
      });
      state.projectId = created.id;
      await writeFile(statePath, JSON.stringify(state, null, 2));
      planned = await waitForProduction('Five-agent cinema planning', 250000);
    }
    if (planned.status !== 'awaiting-approval' || planned.package.agents.length !== 5 || planned.package.agents.some((agent) => agent.source !== 'Connected AI')) {
      throw new Error(`Connected five-agent planning failed: ${JSON.stringify(planned)}`);
    }

    // Editorial retiming preserves the connected agents' creative handoff while
    // keeping every native cinema shot inside a bounded, resumable render batch.
    const productionPackage = planned.package;
    const sourceShots = productionPackage.shots;
    const seenNarration = new Set();
    productionPackage.shots = Array.from({ length: 12 }, (_, index) => {
      const sourceIndex = Math.min(sourceShots.length - 1, Math.floor(index * sourceShots.length / 12));
      const source = sourceShots[sourceIndex];
      const firstNarrationUse = !seenNarration.has(sourceIndex);
      seenNarration.add(sourceIndex);
      return { ...source, number: index + 1, duration: 5, voiceover: firstNarrationUse ? source.voiceover : '' };
    });
    productionPackage.sound.cues = productionPackage.shots.map((shot, index) => ({ shot: index + 1, at_seconds: index * 5, sound: productionPackage.sound.cues[Math.min(productionPackage.sound.cues.length - 1, Math.floor(index * productionPackage.sound.cues.length / 12))]?.sound || 'Tonal swell' }));
    productionPackage.review.producer_note = `${productionPackage.review.producer_note} Editorial acceptance retime: twelve 5-second native cinema shots, preserving the connected-agent story and visual direction.`;
    const updated = await request(`/api/content-projects/${state.projectId}/package`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ package: productionPackage }),
    });
    if (updated.package.shots.length !== 12 || updated.package.shots.reduce((sum, shot) => sum + shot.duration, 0) !== 60) throw new Error('The editorial retime did not preserve exactly 60 seconds.');
    state.plannedShots = 12;
    state.agents = planned.package.agents.map(({ name, source, elapsedSeconds }) => ({ name, source, elapsedSeconds }));
    await writeFile(statePath, JSON.stringify(state, null, 2));
    console.log(`Acceptance plan ready: ${state.projectId}; five connected agents; twelve 5-second cinema shots.`);
  }

  if (stage === 'render') {
    if (!state.projectId) throw new Error('Run the plan stage first.');
    let production = await project();
    if (production.status === 'awaiting-approval') {
      await request(`/api/content-projects/${state.projectId}/approve`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ package: production.package }),
      });
    } else if (['failed', 'cancelled'].includes(production.status)) {
      await request(`/api/content-projects/${state.projectId}/retry`, { method: 'POST' });
    } else if (!['running', 'completed'].includes(production.status)) {
      throw new Error(`Project cannot render from its current state: ${JSON.stringify(production)}`);
    }

    const initialCount = (await providerRecords()).length;
    console.log(`Cinema render: ${initialCount} of 12 native shots already checkpointed.`);
    const batchStarted = Date.now();
    const deadline = batchStarted + 280000;
    let advanced = false;
    let lastProgress = '';
    while (Date.now() < deadline) {
      production = await project();
      const current = production.progress || {};
      const progress = JSON.stringify({ stage: current.stage, message: current.message, currentShot: current.currentShot, providerState: current.providerState });
      if (progress !== lastProgress) { console.log(`Cinema render: ${progress}`); lastProgress = progress; }
      if (production.status === 'completed') { completed = true; break; }
      if (['failed', 'cancelled'].includes(production.status)) throw new Error(`Cinema render failed: ${JSON.stringify(production)}`);
      const records = await providerRecords();
      if (records.length > initialCount) {
        const shot = records.at(-1);
        advanced = true;
        state.shots = [...state.shots.filter((item) => item.shot !== shot.shot), { ...shot, batchSeconds: Math.round((Date.now() - batchStarted) / 1000) }].sort((a, b) => a.shot - b.shot);
        await writeFile(statePath, JSON.stringify(state, null, 2));
        console.log(`Native cinema shot ${shot.shot} checkpointed. ${records.length} of 12 complete.`);
        break;
      }
      await delay(500);
    }
    if (!completed && !advanced) {
      const runtime = await request('/api/content-engine/providers');
      throw new Error(`No native shot completed within this batch. ${runtime.localComfy.logTail}`);
    }
    if (completed) {
      if (production.media.videoGenerationMode !== 'ComfyUI AI video' || production.media.aiVideoShots.length !== 12 || production.media.aiVideoWarnings.length || production.media.durationSeconds !== 60) {
        throw new Error(`Unexpected cinema production metadata: ${JSON.stringify(production.media)}`);
      }
      if (production.media.aiVideoShots.some((shot) => shot.generationWidth !== 768 || shot.generationHeight !== 512 || shot.generationFrames !== 121 || shot.diffusionSteps !== 20)) {
        throw new Error(`Cinema generation settings were not preserved: ${JSON.stringify(production.media.aiVideoShots)}`);
      }
      console.log('All twelve native cinema shots and the 60-second 1080p master are complete. Run the mix stage.');
    }
  }

  if (stage === 'mix') {
    const before = await project();
    if (before?.status !== 'completed' || before.media.aiVideoShots?.length !== 12) throw new Error('Complete the cinema render before narration and inspection.');
    await request(`/api/content-projects/${state.projectId}/audio/mix`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audio: { narrationMode: 'ai', voice: 'marin', musicVolume: 0.55, narrationVolume: 1, effectsVolume: 0.5, ducking: true, loudness: 'web' } }),
    });
    const production = await waitForProduction('Kokoro narration and final mastering', 250000);
    if (production.status !== 'completed' || production.media.audio.narrationProvider !== 'kokoro-82m') throw new Error(`Kokoro mastering failed: ${JSON.stringify(production)}`);
    const projectRoot = path.join(dataDir, 'content_engine', 'projects', state.projectId);
    const master = path.join(projectRoot, 'master.mp4');
    const diagnosticMaster = path.join(diagnostics, 'studio-acceptance-60s-master.mp4');
    const contact = path.join(diagnostics, 'studio-acceptance-60s-contact.jpg');
    await copyFile(master, diagnosticMaster);
    await copyFile(path.join(projectRoot, 'clean-master.mp4'), path.join(diagnostics, 'studio-acceptance-60s-clean-master.mp4'));
    await copyFile(path.join(projectRoot, 'mixed-audio.wav'), path.join(diagnostics, 'studio-acceptance-60s-mixed-audio.wav'));
    await copyFile(path.join(projectRoot, 'narration', 'narration-track.wav'), path.join(diagnostics, 'studio-acceptance-60s-narration.wav'));
    await copyFile(path.join(projectRoot, 'continuity-report.json'), path.join(diagnostics, 'studio-acceptance-60s-continuity.json'));

    const native = production.media.aiVideoShots.map((shot) => path.join(projectRoot, 'clips', 'clean', shot.nativeVideoName));
    const inspection = spawnSync(path.join(root, '.local-services', 'comfyui-directml-venv', 'Scripts', 'python.exe'), ['-c', `
import av,json,sys
import numpy as np
from PIL import Image,ImageDraw
metrics=[]
selected=[]
for target in sys.argv[1:13]:
    previous=None
    differences=[]
    count=0
    fps=0
    width=height=0
    with av.open(target) as container:
        stream=container.streams.video[0]
        fps=float(stream.average_rate)
        for frame in container.decode(video=0):
            current=frame.to_ndarray(format="rgb24")
            if count==60: selected.append(current.copy())
            width,height=current.shape[1],current.shape[0]
            if previous is not None: differences.append(float(np.abs(current.astype(np.float32)-previous.astype(np.float32)).mean()))
            previous=current
            count+=1
    assert count==121 and (width,height)==(768,512) and fps==24, (target,count,width,height,fps)
    assert min(differences)>0.05, (target,min(differences))
    metrics.append({"width":width,"height":height,"frames":count,"fps":fps,"minimumAdjacentDifference":min(differences),"meanAdjacentDifference":float(np.mean(differences))})
with av.open(sys.argv[13]) as container:
    stream=container.streams.video[0]
    master={"width":stream.width,"height":stream.height,"fps":float(stream.average_rate),"frames":sum(1 for _ in container.decode(video=0)),"audioStreams":len(container.streams.audio)}
assert master["width"]==1920 and master["height"]==1080 and master["frames"]==1440 and master["fps"]==24 and master["audioStreams"]>=1, master
sheet=Image.new("RGB",(1536,864),(12,16,20)); draw=ImageDraw.Draw(sheet)
for i,frame in enumerate(selected):
    image=Image.fromarray(frame).resize((384,256)); x=(i%4)*384; y=(i//4)*288
    sheet.paste(image,(x,y)); draw.text((x+10,y+264),f"Shot {i+1} · native frame 61",fill=(235,235,235))
sheet.save(sys.argv[14],quality=93)
print(json.dumps({"nativeShots":metrics,"master":master}))
`, ...native, master, contact], { cwd: root, encoding: 'utf8', timeout: 120000 });
    if (inspection.status !== 0) throw new Error(`Media inspection failed: ${inspection.stderr}`);
    const videoMetrics = JSON.parse(inspection.stdout.trim().split('\n').pop());
    const ffmpeg = path.join(root, '.deps', 'imageio_ffmpeg', 'binaries', 'ffmpeg-win-x86_64-v7.1.exe');
    const audioInspection = spawnSync(ffmpeg, ['-hide_banner', '-i', master, '-af', 'volumedetect', '-f', 'null', 'NUL'], { cwd: root, encoding: 'utf8', timeout: 120000 });
    const audioText = audioInspection.stderr || '';
    const meanVolume = Number(audioText.match(/mean_volume:\s*(-?[\d.]+) dB/)?.[1]);
    const maxVolume = Number(audioText.match(/max_volume:\s*(-?[\d.]+) dB/)?.[1]);
    if (!Number.isFinite(meanVolume) || !Number.isFinite(maxVolume)) throw new Error(`Audio levels could not be measured: ${audioText.slice(-1500)}`);

    const report = {
      status: 'technical-acceptance-passed', projectId: state.projectId,
      durationSeconds: production.media.durationSeconds, shots: production.media.aiVideoShots.length,
      quality: 'cinema', model: 'LTX Video 2B 0.9.5', diffusionSteps: 20,
      generationDimensions: [768, 512], masterDimensions: [1920, 1080], nativeFramesPerShot: 121,
      agents: state.agents, narrationProvider: production.media.audio.narrationProvider,
      narrationVoice: production.media.audio.narrationVoice, aiVoiceDisclosure: production.media.audio.aiVoiceDisclosure,
      referenceStrength: 0.85, subjectAnchorStrength: 0.2, seamBlending: production.media.seamBlending,
      continuity: production.media.continuity, continuityWarnings: production.media.continuityWarnings,
      videoMetrics, audio: { meanVolumeDb: meanVolume, maxVolumeDb: maxVolume },
      batchTimings: state.shots.map(({ shot, batchSeconds }) => ({ shot, batchSeconds })),
      totalBatchSeconds: state.shots.reduce((sum, shot) => sum + (shot.batchSeconds || 0), 0),
      totalBatches: state.totalBatches,
      master: diagnosticMaster, cleanMaster: path.join(diagnostics, 'studio-acceptance-60s-clean-master.mp4'),
      contactSheet: contact, mixedAudio: path.join(diagnostics, 'studio-acceptance-60s-mixed-audio.wav'),
      narration: path.join(diagnostics, 'studio-acceptance-60s-narration.wav'),
      masterBytes: (await stat(master)).size,
      qualityNote: 'Technical acceptance verifies generation, duration, motion, audio, and delivery. Human creative review is still required before calling the pictures cinema quality.',
    };
    await writeFile(resultPath, JSON.stringify(report, null, 2));
    completed = true;
    console.log(JSON.stringify(report, null, 2));
  }
} catch (error) {
  await writeFile(path.join(diagnostics, `studio-acceptance-60s-${stage}-error.txt`), `${error.stack || error}\n${logs}`);
  throw error;
} finally {
  await stopManaged();
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else server.kill('SIGTERM');
  await delay(1000);
  await writeFile(path.join(diagnostics, `studio-acceptance-60s-${stage}-batch-${Date.now()}.log`), logs);
  const remaining = [];
  for (const targetPort of [port, 5050, 8188]) if (await listening(targetPort)) remaining.push(targetPort);
  if (remaining.length) throw new Error(`Acceptance services remain on ports: ${remaining.join(', ')}`);
  if (preserveExternalOllama && !await listening(11434)) throw new Error('The pre-existing external Ollama service was stopped.');
  if (!completed && stage === 'render') console.log('Batch closed cleanly. Repeat the render stage to resume from native-shot checkpoints.');
}
