import { spawn, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const python = path.join(root, '.runtime', 'python', 'python.exe');
const comfyPython = path.join(root, '.local-services', 'comfyui-directml-venv', 'Scripts', 'python.exe');
const piperPython = path.join(root, '.local-services', 'piper', 'Scripts', 'python.exe');
const comfyRoot = path.join(root, '.local-services', 'ComfyUI-DirectML');
const piperRoot = path.join(root, '.local-services', 'piper');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'live-directml-'));
const apiPort = await findFreePort();
const api = `http://127.0.0.1:${apiPort}`;
const comfyUrl = 'http://127.0.0.1:8188';
const piperUrl = 'http://127.0.0.1:5000';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const children = [];
const logs = { comfy: '', piper: '', app: '' };
let app;

function launch(name, command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  child.stdout.on('data', (chunk) => { logs[name] = `${logs[name]}${chunk}`.slice(-50000); });
  child.stderr.on('data', (chunk) => { logs[name] = `${logs[name]}${chunk}`.slice(-50000); });
  children.push(child);
  return child;
}

function stop(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGTERM');
}

async function waitForEndpoint(url, child, attempts = 600) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Service exited with ${child.exitCode}.\n${logs.comfy}\n${logs.piper}`);
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch { /* Service is starting. */ }
    await delay(500);
  }
  throw new Error(`Service did not become ready: ${url}\n${logs.comfy}\n${logs.piper}`);
}

async function waitForProject(id, attempts = 600) {
  let project;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const response = await fetch(`${api}/api/content-projects/${id}`);
    project = await response.json();
    if (project.status !== 'running') return project;
    await delay(1000);
  }
  throw new Error(`Production did not finish: ${JSON.stringify(project)}`);
}

const imageWorkflow = {
  1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'DreamShaper8_LCM.safetensors' } },
  2: { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}', clip: ['1', 1] } },
  4: { class_type: 'CLIPTextEncode', inputs: { text: '{{negative_prompt}}', clip: ['1', 1] } },
  5: { class_type: 'EmptyLatentImage', inputs: { width: 768, height: 512, batch_size: 1 } },
  3: { class_type: 'KSampler', inputs: { seed: '{{seed}}', steps: 6, cfg: 1.5, sampler_name: 'lcm', scheduler: 'normal', denoise: 1, model: ['1', 0], positive: ['2', 0], negative: ['4', 0], latent_image: ['5', 0] } },
  6: { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['1', 2] } },
  7: { class_type: 'SaveImage', inputs: { filename_prefix: '{{filename_prefix}}', images: ['6', 0] } },
};

try {
  await mkdir(path.join(dataDir, 'comfy-output'), { recursive: true });
  const comfy = launch('comfy', comfyPython, ['main.py', '--directml', '--use-split-cross-attention', '--listen', '127.0.0.1', '--port', '8188', '--extra-model-paths-config', path.join(root, '.local-services', 'comfy-directml-models.yaml'), '--output-directory', path.join(dataDir, 'comfy-output')], { cwd: comfyRoot });
  const piper = launch('piper', piperPython, ['-m', 'piper.http_server', '-m', 'en_US-lessac-medium', '--host', '127.0.0.1', '--port', '5000', '--data-dir', '.'], { cwd: piperRoot });
  await Promise.all([
    waitForEndpoint(`${comfyUrl}/system_stats`, comfy),
    waitForEndpoint(`${piperUrl}/voices`, piper),
  ]);

  const cleanComfyLog = logs.comfy.replace(/\u001b\[[0-9;]*m/g, '');
  if (!cleanComfyLog.includes('Device: privateuseone')) throw new Error(`ComfyUI did not confirm its DirectML device.\n${cleanComfyLog}`);

  app = launch('app', process.execPath, ['server/index.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      CONTENT_ENGINE_DATA_DIR: dataDir,
      CONTENT_ENGINE_API_PORT: String(apiPort),
      CONTENT_ENGINE_PYTHON: python,
      CONTENT_MACHINE_LLM_API_KEY: '',
      CONTENT_MACHINE_IMAGE_API_KEY: '',
      CONTENT_ENGINE_VIDEO_API_KEY: '',
      RUNWAYML_API_SECRET: '',
      CONTENT_ENGINE_AUDIO_API_KEY: '',
      CONTENT_ENGINE_COMFY_BASE_URL: '',
      CONTENT_ENGINE_COMFY_CHECKPOINT: '',
      CONTENT_ENGINE_COMFY_IMAGE_WORKFLOW: '',
      CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW: '',
      CONTENT_ENGINE_COMFY_POLL_INTERVAL: '0.5',
      CONTENT_ENGINE_COMFY_TIMEOUT: '900',
      CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
    },
  });
  await waitForEndpoint(`${api}/api/content-engine/status`, app);

  const providerResponse = await fetch(`${api}/api/content-engine/providers`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      settings: {
        CONTENT_ENGINE_COMFY_BASE_URL: comfyUrl,
        CONTENT_ENGINE_COMFY_CHECKPOINT: 'DreamShaper8_LCM.safetensors',
        CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: piperUrl,
        CONTENT_ENGINE_LOCAL_VOICE_NAME: 'en_US-lessac-medium',
      },
      workflows: { image: imageWorkflow },
    }),
  });
  const providers = await providerResponse.json();
  if (!providerResponse.ok || !providers.configured.comfyImage || !providers.configured.localVoice) throw new Error(JSON.stringify(providers));

  const startedAt = Date.now();
  const createResponse = await fetch(`${api}/api/content-projects`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: 'A lone astronaut discovers a glowing crystal forest beneath Europa’s ice, cinematic wide shot, volumetric blue light, realistic photographic detail',
      contentType: 'short-film', aspectRatio: '16:9', duration: 1, quality: 'draft', reviewMode: false,
      useAiImages: true, imageProvider: 'comfy', videoMode: 'local', providerFallback: false,
    }),
  });
  const created = await createResponse.json();
  if (!createResponse.ok) throw new Error(JSON.stringify(created));
  const generated = await waitForProject(created.id);
  if (generated.status !== 'completed') throw new Error(`${JSON.stringify(generated)}\n${logs.app}\n${logs.comfy}`);
  if (generated.media.aiKeyframes !== 1 || generated.media.aiKeyframeProvider !== 'comfy') throw new Error(`Real keyframe was not recorded: ${JSON.stringify(generated.media)}`);

  const remixResponse = await fetch(`${api}/api/content-projects/${created.id}/audio/mix`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ audio: { narrationMode: 'local', localVoice: 'en_US-lessac-medium', localVoiceRate: 1, localVoiceVariation: 0.35, localVoicePitch: 1, musicVolume: 0.72, narrationVolume: 1, effectsVolume: 0.65, ducking: true, loudness: 'web' } }),
  });
  const remix = await remixResponse.json();
  if (!remixResponse.ok) throw new Error(JSON.stringify(remix));
  const narrated = await waitForProject(created.id);
  if (narrated.status !== 'completed') throw new Error(`${JSON.stringify(narrated)}\n${logs.app}\n${logs.piper}`);
  if (narrated.media.audio.narrationProvider !== 'Local neural voice · en_US-lessac-medium') throw new Error(`Real narration was not recorded: ${JSON.stringify(narrated.media.audio)}`);

  const imageSeconds = Number(logs.comfy.replace(/\u001b\[[0-9;]*m/g, '').match(/Prompt executed in ([\d.]+) seconds/)?.[1]);
  if (!Number.isFinite(imageSeconds)) throw new Error(`ComfyUI did not record image execution time.\n${logs.comfy}`);

  const projectRoot = path.join(dataDir, 'content_engine', 'projects', created.id);
  const report = {
    liveServices: true,
    mockedServices: false,
    compute: 'DirectML (privateuseone)',
    checkpoint: 'DreamShaper8_LCM.safetensors',
    checkpointLicenseReportedByRepository: 'creativeml-openrail-m',
    voice: 'en_US-lessac-medium',
    imageWorkflow: { width: 768, height: 512, steps: 6, sampler: 'lcm', cfg: 1.5 },
    projectId: created.id,
    projectRoot,
    master: path.join(projectRoot, 'master.mp4'),
    poster: path.join(projectRoot, 'poster.jpg'),
    generatedKeyframe: path.join(projectRoot, 'frames', 'ai-01.png'),
    mixedAudio: path.join(projectRoot, 'mixed-audio.wav'),
    captions: path.join(projectRoot, 'captions.srt'),
    durationSeconds: narrated.media.durationSeconds,
    masterBytes: (await stat(path.join(projectRoot, 'master.mp4'))).size,
    keyframeBytes: (await stat(path.join(projectRoot, 'frames', 'ai-01.png'))).size,
    narrationProvider: narrated.media.audio.narrationProvider,
    imageSeconds,
    elapsedSeconds: Math.round((Date.now() - startedAt) / 1000),
    technicalValidationOnly: true,
  };
  await copyFile(report.master, path.join(root, 'diagnostics', 'live-directml-master.mp4'));
  await copyFile(report.generatedKeyframe, path.join(root, 'diagnostics', 'live-directml-keyframe.png'));
  await copyFile(report.mixedAudio, path.join(root, 'diagnostics', 'live-directml-mixed-audio.wav'));
  await writeFile(path.join(root, 'diagnostics', 'live-directml-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  await writeFile(path.join(root, 'diagnostics', 'live-directml-error.txt'), `${error.stack || error}\n\nCOMFY\n${logs.comfy}\n\nPIPER\n${logs.piper}\n\nAPP\n${logs.app}`);
  throw error;
} finally {
  for (const child of [...children].reverse()) stop(child);
  await delay(500);
  await writeFile(path.join(root, 'diagnostics', 'live-directml-comfy.log'), logs.comfy);
  await writeFile(path.join(root, 'diagnostics', 'live-directml-piper.log'), logs.piper);
  await writeFile(path.join(root, 'diagnostics', 'live-directml-app.log'), logs.app);
}
