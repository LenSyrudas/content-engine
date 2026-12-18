import { spawn, spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const python = path.join(root, '.runtime', 'python', 'python.exe');
const dataDir = process.env.CONTENT_ENGINE_LIVE_DATA_DIR ? path.resolve(process.env.CONTENT_ENGINE_LIVE_DATA_DIR) : path.join(root, 'diagnostics', 'free-local-live-workspace');
const servicesRoot = path.join(root, '.local-services');
const diagnostics = path.join(root, 'diagnostics');
// Fixed app port 7443 is part of the documented managed-port contract (release/verify_2_9_0.py
// managed_ports, release verification evidence): this suite stays its sole owner; studio_acceptance.mjs
// now takes an OS-assigned port instead. Run it alone.
const apiPort = 7443;
const api = `http://127.0.0.1:${apiPort}`;
const stage = process.env.CONTENT_ENGINE_LIVE_STAGE || 'all';
const productionStages = ['all', 'production', 'plan', 'render'];
const planOnly = stage === 'plan';
const renderOnly = stage === 'render';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
await mkdir(dataDir, { recursive: true });

async function listening(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(500);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
  });
}

const preserveExternalOllama = await listening(11434);
const requiredFreePorts = [5050, apiPort, ...(productionStages.includes(stage) ? [8188] : []), ...(!preserveExternalOllama && ['all', 'ollama', ...productionStages].includes(stage) ? [11434] : [])];
for (const port of requiredFreePorts) {
  if (await listening(port)) throw new Error(`Live validation requires port ${port} to be free. No existing service was stopped.`);
}

const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: root,
  env: {
    ...process.env,
    CONTENT_ENGINE_DATA_DIR: dataDir,
    CONTENT_ENGINE_API_PORT: String(apiPort),
    CONTENT_ENGINE_PYTHON: python,
    CONTENT_ENGINE_LOCAL_SERVICES_ROOT: servicesRoot,
    CONTENT_ENGINE_INSTALLER_CACHE: path.join(servicesRoot, 'downloads'),
    CONTENT_ENGINE_COMFY_DEVICE: 'directml',
    CONTENT_ENGINE_COMFY_BASE_URL: 'http://127.0.0.1:8188',
    CONTENT_ENGINE_COMFY_CHECKPOINT: 'DreamShaper8_LCM.safetensors',
    CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW: path.join(root, 'workflows', 'ltx-video-api.json'),
    CONTENT_ENGINE_COMFY_POLL_INTERVAL: '1',
    CONTENT_MACHINE_LLM_API_KEY: '', CONTENT_MACHINE_IMAGE_API_KEY: '', CONTENT_ENGINE_VIDEO_API_KEY: '', RUNWAYML_API_SECRET: '', CONTENT_ENGINE_AUDIO_API_KEY: '',
    CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
    CONTENT_MACHINE_LLM_TIMEOUT: '240', CONTENT_ENGINE_AUDIO_TIMEOUT: '240',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (chunk) => { logs += chunk; process.stdout.write(chunk); });
server.stderr.on('data', (chunk) => { logs += chunk; process.stderr.write(chunk); });

async function request(route, options = {}) {
  const response = await fetch(`${api}${route}`, options);
  const data = await response.json();
  if (!response.ok) throw new Error(`${route}: ${JSON.stringify(data)}`);
  return data;
}

async function install(kind) {
  console.log(`Starting real ${kind} installation…`);
  const started = await request(`/api/content-engine/local-${kind}/install`, { method: 'POST' });
  if (started.status === 'error') throw new Error(JSON.stringify(started));
  let installation = started;
  let lastMessage = '';
  for (let attempt = 0; installation.active || attempt === 0; attempt += 1) {
    if (installation.message !== lastMessage) {
      console.log(`${kind}: ${installation.percent}% ${installation.stage} — ${installation.message}`);
      lastMessage = installation.message;
    }
    if (!installation.active) break;
    await delay(2000);
    installation = await request(`/api/content-engine/local-${kind}/install`);
    if (attempt % 30 === 29) console.log(`${kind}: still working at ${installation.percent}% — ${installation.stage}`);
  }
  await writeFile(path.join(diagnostics, `free-local-${kind}-installer.json`), JSON.stringify(installation, null, 2));
  if (installation.status !== 'ready') throw new Error(`${kind} installation failed: ${JSON.stringify(installation)}`);
  console.log(`${kind}: READY — ${installation.message}`);
  return installation;
}

async function stopManaged() {
  for (const kind of ['kokoro', 'ollama', 'comfy']) {
    try { await request(`/api/content-engine/local-${kind}/stop`, { method: 'POST' }); } catch { /* The app may already be stopped. */ }
  }
}

const report = { stage, realModels: true, zeroSubscriptionProviders: ['Ollama Qwen3 8B', 'ComfyUI DreamShaper', 'LTX Video 2B', 'Kokoro 82M'] };
try {
  for (let attempt = 0; attempt < 160; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`Server exited: ${logs}`);
    try { await request('/api/content-engine/providers'); break; } catch { await delay(250); }
  }
  if (['all', 'kokoro'].includes(stage)) report.kokoroInstallation = await install('kokoro');
  if (['all', 'ollama'].includes(stage)) report.ollamaInstallation = await install('ollama');

  if (productionStages.includes(stage)) {
    let providers = await request('/api/content-engine/providers');
    if (!providers.localOllama.modelInstalled || !providers.localKokoro.installation.available || !providers.localComfy.installations.directml.available || !providers.configured.comfyVideo) {
      throw new Error(`A required managed local provider is missing: ${JSON.stringify(providers)}`);
    }
    if (!providers.configured.llm || providers.settings.CONTENT_MACHINE_LLM_BASE_URL !== 'http://127.0.0.1:11434/v1') {
      const ollamaStart = await request('/api/content-engine/local-ollama/start', { method: 'POST' });
      providers = ollamaStart;
    }
    if (!providers.configured.audio || providers.settings.CONTENT_ENGINE_AUDIO_BASE_URL !== 'http://127.0.0.1:5050/v1') {
      const kokoroStart = await request('/api/content-engine/local-kokoro/start', { method: 'POST' });
      providers = kokoroStart;
    }
    if (providers.localKokoro.external) throw new Error('Live validation expected its own managed Kokoro provider, not an external service.');
    report.externalOllamaReused = preserveExternalOllama;
    report.externalOllamaModelVerified = providers.localOllama.modelInstalled;

    const startedAt = Date.now();
    let created;
    if (renderOnly) {
      const tracking = JSON.parse(await readFile(path.join(diagnostics, 'free-local-live-project.json'), 'utf8'));
      if (tracking.dataDir !== dataDir) throw new Error(`Render stage must use the planning data directory: ${tracking.dataDir}`);
      created = { id: tracking.id };
      const planned = await request(`/api/content-projects/${created.id}`);
      if (planned.status === 'awaiting-approval') {
        await request(`/api/content-projects/${created.id}/approve`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ package: planned.package }),
        });
      } else if (['failed', 'cancelled'].includes(planned.status)) {
        await request(`/api/content-projects/${created.id}/retry`, { method: 'POST' });
      } else if (!['running', 'completed'].includes(planned.status)) throw new Error(`The saved plan cannot be rendered: ${JSON.stringify(planned)}`);
    } else {
      created = await request('/api/content-projects', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'A solitary red sailboat glides through turquoise waves at golden dawn, fine white spray, a tracking water-level camera, one concise hopeful narration line, photorealistic cinematic motion, no typography or logos',
          contentType: 'short-film', aspectRatio: '16:9', duration: 1, quality: 'draft', reviewMode: planOnly,
          useAiImages: true, imageProvider: 'comfy', videoMode: 'ai-video', videoProvider: 'comfy', providerFallback: false,
          referenceStrength: 0.85, subjectAnchorStrength: 0.2, subjectAnchorAsset: '', seamBlending: false,
        }),
      });
    }
    let production;
    const runtimeSamples = [];
    const pollProduction = async (label, maxMs = Number(process.env.CONTENT_ENGINE_LIVE_POLL_MS || 240000)) => {
      const pollStarted = Date.now();
      let lastProgress = '';
      let lastComfyLog = '';
      while (Date.now() - pollStarted < maxMs) {
        production = await request(`/api/content-projects/${created.id}`);
        const progress = JSON.stringify(production.progress);
        if (progress !== lastProgress) { console.log(`${label}: ${progress}`); lastProgress = progress; }
        if (production.status !== 'running') return production;
        if (Date.now() - pollStarted > runtimeSamples.length * 10000) {
          const runtime = await request('/api/content-engine/providers');
          const sample = { atSeconds: Math.round((Date.now() - pollStarted) / 1000), status: production.status, progress: production.progress, localComfy: runtime.localComfy, localOllama: runtime.localOllama, localKokoro: runtime.localKokoro };
          runtimeSamples.push(sample);
          await writeFile(path.join(diagnostics, `free-local-live-${stage}-runtime.json`), JSON.stringify(runtimeSamples, null, 2));
          await writeFile(path.join(diagnostics, `free-local-live-${stage}-app.log`), logs);
          const comfyLog = runtime.localComfy.logTail || '';
          if (comfyLog && comfyLog !== lastComfyLog) { console.log(`ComfyUI: ${comfyLog}`); lastComfyLog = comfyLog; }
        }
        await delay(500);
      }
      throw new Error(`${label} exceeded ${Math.round(maxMs / 1000)} seconds; runtime diagnostics were preserved for a bounded resume.`);
    };
    await pollProduction('Production');
    if (production.package.agents.length !== 5 || production.package.agents.some((agent) => agent.source !== 'Connected AI')) throw new Error(`A five-agent handoff silently fell back: ${JSON.stringify(production.package.agents)}`);
    if (planOnly) {
      if (production.status !== 'awaiting-approval') throw new Error(`Real planning failed: ${JSON.stringify(production)}\n${logs}`);
      report.production = {
        id: created.id, status: production.status,
        agents: production.package.agents.map(({ name, source, elapsedSeconds }) => ({ name, source, elapsedSeconds })),
        elapsedSeconds: Math.round((Date.now() - startedAt) / 1000),
      };
      await writeFile(path.join(diagnostics, 'free-local-live-project.json'), JSON.stringify({ id: created.id, dataDir }, null, 2));
    } else {
      if (production.status !== 'completed') throw new Error(`Real production failed: ${JSON.stringify(production)}\n${logs}`);
      if (production.media.aiKeyframes !== 1 || production.media.aiKeyframeProvider !== 'comfy') throw new Error(`Real ComfyUI keyframe missing: ${JSON.stringify(production.media)}`);
      if (production.media.aiVideoShots?.length !== 1) throw new Error(`Real native LTX shot missing: ${JSON.stringify(production.media)}`);

      await request(`/api/content-projects/${created.id}/audio/mix`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audio: { narrationMode: 'ai', voice: 'marin', musicVolume: 0.55, narrationVolume: 1, effectsVolume: 0.5, ducking: true, loudness: 'web' } }),
      });
      await pollProduction('Kokoro mix', 240000);
      if (production.status !== 'completed' || production.media.audio.narrationProvider !== 'kokoro-82m') throw new Error(`Real Kokoro mix failed: ${JSON.stringify(production)}`);

      const projectRoot = path.join(dataDir, 'content_engine', 'projects', created.id);
      const artifacts = {
        master: path.join(projectRoot, 'master.mp4'),
        keyframe: path.join(projectRoot, 'frames', 'ai-01.png'),
        nativeClip: path.join(projectRoot, 'clips', 'clean', 'shot-01-native.mp4'),
        narration: path.join(projectRoot, 'narration', 'shot-01-source.wav'),
        mixedAudio: path.join(projectRoot, 'mixed-audio.wav'),
      };
      for (const [name, source] of Object.entries(artifacts)) {
        const info = await stat(source);
        if (info.size < 1000) throw new Error(`${name} is empty or missing: ${source}`);
        const extension = path.extname(source);
        await copyFile(source, path.join(diagnostics, `free-local-live-${name}${extension}`));
        report[`${name}Bytes`] = info.size;
      }
      const narration = await readFile(artifacts.narration);
      const master = await readFile(artifacts.master);
      if (narration.subarray(0, 4).toString() !== 'RIFF' || narration.subarray(8, 12).toString() !== 'WAVE') throw new Error('Kokoro output is not WAV.');
      if (master.subarray(4, 8).toString() !== 'ftyp') throw new Error('The mastered production is not MP4.');
      report.production = {
        id: created.id,
        status: production.status,
        agents: production.package.agents.map(({ name, source, elapsedSeconds }) => ({ name, source, elapsedSeconds })),
        aiKeyframes: production.media.aiKeyframes,
        aiKeyframeProvider: production.media.aiKeyframeProvider,
        aiVideoShots: production.media.aiVideoShots,
        videoGenerationMode: production.media.videoGenerationMode,
        narrationProvider: production.media.audio.narrationProvider,
        narrationVoice: production.media.audio.narrationVoice,
        aiVoiceDisclosure: production.media.audio.aiVoiceDisclosure,
        elapsedSeconds: Math.round((Date.now() - startedAt) / 1000),
      };
      report.artifacts = Object.fromEntries(Object.entries(artifacts).map(([name, source]) => [name, path.join(diagnostics, `free-local-live-${name}${path.extname(source)}`)]));
    }
  }

  await writeFile(path.join(diagnostics, `free-local-live-${stage}-result.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  await writeFile(path.join(diagnostics, `free-local-live-${stage}-error.txt`), `${error.stack || error}\n\n${logs}`);
  throw error;
} finally {
  await stopManaged();
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  await delay(1000);
  await writeFile(path.join(diagnostics, `free-local-live-${stage}-app.log`), logs);
  const remaining = [];
  const portsToClose = [5050, apiPort, ...(productionStages.includes(stage) ? [8188] : []), ...(!preserveExternalOllama && ['all', 'ollama', ...productionStages].includes(stage) ? [11434] : [])];
  for (const port of portsToClose) if (await listening(port)) remaining.push(port);
  if (remaining.length) throw new Error(`Validation services remain on ports: ${remaining.join(', ')}`);
  if (preserveExternalOllama && !await listening(11434)) throw new Error('The pre-existing external Ollama service was stopped during validation.');
}
