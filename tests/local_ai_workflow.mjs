import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const python = path.join(root, '.runtime', 'python', 'python.exe');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'local-ai-'));
const imagePath = path.join(dataDir, 'generated-frame.png');
const videoPath = path.join(dataDir, 'generated-shot.mp4');
const voicePath = path.join(dataDir, 'generated-voice.wav');
const fixture = spawnSync(python, ['-c', `
import math, subprocess, sys, wave
from pathlib import Path
import numpy as np
from PIL import Image
from content_engine.ffmpeg import FFmpeg
Image.new('RGB', (640, 960), (35, 70, 95)).save(sys.argv[1])
ffmpeg = FFmpeg(Path.cwd()).binary
subprocess.run([ffmpeg, '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x23465f:s=640x360:r=24', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', sys.argv[2]], check=True)
rate = 22050
samples = (np.sin(np.arange(rate // 2) * 2 * math.pi * 330 / rate) * 8000).astype('<i2')
with wave.open(sys.argv[3], 'wb') as output:
    output.setnchannels(1)
    output.setsampwidth(2)
    output.setframerate(rate)
    output.writeframes(samples.tobytes())
`, imagePath, videoPath, voicePath], { cwd: root, encoding: 'utf8' });
if (fixture.status !== 0) throw new Error(fixture.stderr);

const mockPort = 7496;
const apiPort = 7495;
const mockUrl = `http://127.0.0.1:${mockPort}`;
const api = `http://127.0.0.1:${apiPort}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const promptRequests = [];
const voiceRequests = [];
const referenceUploads = [];
let promptCounter = 0;
let ltxNodeRegistered = false;

const provider = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  if (req.method === 'POST' && req.url === '/prompt') {
    const payload = JSON.parse(body.toString('utf8'));
    promptCounter += 1;
    const id = `comfy-${promptCounter}`;
    promptRequests.push({ id, workflow: payload.prompt });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ prompt_id: id }));
    return;
  }
  if (req.method === 'GET' && req.url === '/object_info/ContentEngineLTXVDecodeCPU') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const payload = ltxNodeRegistered
      ? { ContentEngineLTXVDecodeCPU: { name: 'ContentEngineLTXVDecodeCPU', input: { required: {} } } }
      : {};
    res.end(JSON.stringify(payload));
    return;
  }
  if (req.method === 'GET' && req.url.startsWith('/history/')) {
    const id = req.url.split('/').pop();
    const submitted = promptRequests.find((item) => item.id === id);
    const video = Object.values(submitted?.workflow || {}).some((node) => node.class_type === 'MockVideo');
    const output = video
      ? { 99: { videos: [{ filename: 'generated-shot.mp4', subfolder: '', type: 'output' }] } }
      : { 7: { images: [{ filename: 'generated-frame.png', subfolder: '', type: 'output' }] } };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ [id]: { status: { status_str: 'success', completed: true, messages: [] }, outputs: output } }));
    return;
  }
  if (req.method === 'GET' && req.url.startsWith('/view?')) {
    const filename = new URL(req.url, mockUrl).searchParams.get('filename');
    res.writeHead(200, { 'Content-Type': filename.endsWith('.mp4') ? 'video/mp4' : 'image/png' });
    res.end(await readFile(filename.endsWith('.mp4') ? videoPath : imagePath));
    return;
  }
  if (req.method === 'POST' && req.url === '/upload/image') {
    referenceUploads.push({ contentType: req.headers['content-type'], bytes: body.length, body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ name: 'uploaded-reference.png', subfolder: '', type: 'input' }));
    return;
  }
  if (req.method === 'POST' && req.url === '/synthesize') {
    voiceRequests.push(JSON.parse(body.toString('utf8')));
    res.writeHead(200, { 'Content-Type': 'audio/wav' });
    res.end(await readFile(voicePath));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: `${req.method} ${req.url}` }));
});
await new Promise((resolve) => provider.listen(mockPort, '127.0.0.1', resolve));

const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: root,
  env: {
    ...process.env,
    CONTENT_ENGINE_DATA_DIR: dataDir,
    CONTENT_ENGINE_API_PORT: String(apiPort),
    CONTENT_ENGINE_PYTHON: python,
    CONTENT_MACHINE_LLM_BASE_URL: '',
    CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
    CONTENT_ENGINE_COMFY_BASE_URL: '',
    CONTENT_ENGINE_COMFY_CHECKPOINT: '',
    CONTENT_ENGINE_COMFY_IMAGE_WORKFLOW: '',
    CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW: '',
    CONTENT_ENGINE_LOCAL_SERVICES_ROOT: '',
    CONTENT_ENGINE_COMFY_POLL_INTERVAL: '0.01',
    CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (chunk) => { logs += chunk; });
server.stderr.on('data', (chunk) => { logs += chunk; });

async function waitForProject(id) {
  let project;
  for (let attempt = 0; attempt < 300; attempt += 1) {
    project = await (await fetch(`${api}/api/content-projects/${id}`)).json();
    if (project.status !== 'running') return project;
    await delay(300);
  }
  throw new Error(`Production did not finish: ${JSON.stringify(project)}`);
}

async function createProduction(videoMode) {
  const response = await fetch(`${api}/api/content-projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: 'A luminous explorer crosses an alien crystal forest at dawn',
      contentType: 'short-film', aspectRatio: '16:9', duration: 1, quality: 'draft', reviewMode: false,
      useAiImages: true, imageProvider: 'comfy', videoMode, videoProvider: 'comfy',
      continuityBible: 'The same explorer and crystal forest in every generated shot.', providerFallback: false,
    }),
  });
  const created = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(created));
  const project = await waitForProject(created.id);
  if (project.status !== 'completed') throw new Error(`${JSON.stringify(project)}\n${logs}`);
  return project;
}

const videoWorkflow = {
  1: {
    class_type: 'MockVideo',
    inputs: {
      prompt: '{{prompt}}', negative_prompt: '{{negative_prompt}}',
      width: '{{width}}', height: '{{height}}', frames: '{{frames}}', fps: '{{fps}}', steps: '{{steps}}',
      seed: '{{seed}}', duration: '{{duration}}', filename_prefix: 'prefix-{{filename_prefix}}',
      reference_image: '{{reference_image}}',
    },
  },
  99: { class_type: 'SaveVideo', inputs: { video: ['1', 0] } },
};

try {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { if ((await fetch(`${api}/api/content-engine/status`)).ok) break; } catch { /* Starting. */ }
    await delay(200);
  }
  const saveResponse = await fetch(`${api}/api/content-engine/providers`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      settings: {
        CONTENT_ENGINE_COMFY_BASE_URL: mockUrl,
        CONTENT_ENGINE_COMFY_CHECKPOINT: 'mock-checkpoint.safetensors',
        CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: mockUrl,
        CONTENT_ENGINE_LOCAL_VOICE_NAME: 'en_US-test-local',
      },
      workflows: { video: videoWorkflow },
      secrets: { CONTENT_MACHINE_IMAGE_API_KEY: 'never-return-this-credential' },
    }),
  });
  const saved = await saveResponse.json();
  if (!saveResponse.ok || !saved.configured.comfyImage || !saved.configured.comfyVideo || !saved.configured.localVoice) throw new Error(JSON.stringify(saved));
  if (!saved.workflows.video || saved.workflows.image || !saved.engine.comfyImageConfigured || !saved.engine.comfyVideoConfigured || !saved.engine.localVoiceConfigured) throw new Error(`Local readiness is incorrect: ${JSON.stringify(saved)}`);
  if (JSON.stringify(saved).includes('never-return-this-credential')) throw new Error('Provider API exposed a credential.');
  const missingCompatibility = await (await fetch(`${api}/api/content-engine/ltx-compatibility`, { method: 'POST' })).json();
  if (missingCompatibility.registered || !missingCompatibility.message.includes('invalid_prompt HTTP 400') || missingCompatibility.httpStatus !== 200) throw new Error(`Empty custom-node registration was misreported: ${JSON.stringify(missingCompatibility)}`);
  ltxNodeRegistered = true;
  const liveCompatibility = await (await fetch(`${api}/api/content-engine/ltx-compatibility`, { method: 'POST' })).json();
  if (!liveCompatibility.registered || liveCompatibility.endpoint !== mockUrl || !liveCompatibility.message.includes('loaded successfully')) throw new Error(`Live custom-node registration was misreported: ${JSON.stringify(liveCompatibility)}`);

  const rejected = await fetch(`${api}/api/content-engine/providers`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { CONTENT_ENGINE_COMFY_CHECKPOINT: 'must-not-persist' }, workflows: { video: [] } }),
  });
  if (rejected.status !== 400) throw new Error('Invalid workflow was accepted.');
  const current = await (await fetch(`${api}/api/content-engine/providers`)).json();
  if (current.settings.CONTENT_ENGINE_COMFY_CHECKPOINT !== 'mock-checkpoint.safetensors' || !current.workflows.video) throw new Error('Rejected workflow partially changed provider settings.');
  if (JSON.stringify(current).includes('never-return-this-credential')) throw new Error('Provider API exposed a saved credential.');

  const expectedInstallRoot = path.resolve(dataDir, 'local-services');
  if (current.resolvedLocalServicesRoot !== expectedInstallRoot) throw new Error(`The default models install location is not the workspace local-services folder: ${JSON.stringify(current.resolvedLocalServicesRoot)}`);
  const chosenRoot = path.join(dataDir, 'chosen-services');
  const relocated = await fetch(`${api}/api/content-engine/providers`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { CONTENT_ENGINE_LOCAL_SERVICES_ROOT: chosenRoot } }),
  });
  const relocatedConfiguration = await relocated.json();
  if (!relocated.ok || relocatedConfiguration.resolvedLocalServicesRoot !== path.resolve(chosenRoot)) throw new Error(`The chosen models install folder was not applied: ${JSON.stringify(relocatedConfiguration.resolvedLocalServicesRoot)}`);

  const imageProduction = await createProduction('local');
  if (imageProduction.media.aiKeyframes !== 1 || imageProduction.media.aiKeyframeProvider !== 'comfy' || imageProduction.package.shots.length !== 1) throw new Error(`ComfyUI image content was not generated: ${JSON.stringify(imageProduction.media)}`);
  const videoProduction = await createProduction('ai-video');
  if (videoProduction.media.aiVideoShots.length !== 1 || videoProduction.media.aiVideoShots[0].provider !== 'ComfyUI' || videoProduction.media.videoGenerationMode !== 'ComfyUI AI video') throw new Error(`ComfyUI video content was not generated: ${JSON.stringify(videoProduction.media)}`);

  const imageRequests = promptRequests.filter((item) => item.workflow['3']?.class_type === 'KSampler');
  const submittedVideo = promptRequests.map((item) => Object.values(item.workflow).find((node) => node.class_type === 'MockVideo')).find(Boolean);
  if (imageRequests.length !== 2 || !submittedVideo) throw new Error(`Unexpected ComfyUI requests: ${JSON.stringify(promptRequests)}`);
  if (imageRequests[0].workflow['1'].inputs.ckpt_name !== 'mock-checkpoint.safetensors') throw new Error('The configured checkpoint was not used.');
  const inputs = submittedVideo.inputs;
  if (!inputs.prompt.includes('luminous explorer') || inputs.width !== 512 || inputs.height !== 288 || inputs.frames !== 25 || inputs.fps !== 24 || inputs.steps !== 8 || inputs.seed !== 1 || inputs.duration !== 1) throw new Error(`Video placeholder substitution failed: ${JSON.stringify(inputs)}`);
  if (inputs.filename_prefix !== 'prefix-ContentEngineVideo' || inputs.reference_image !== 'uploaded-reference.png') throw new Error(`Prefix or reference substitution failed: ${JSON.stringify(inputs)}`);
  if (referenceUploads.length !== 1 || referenceUploads[0].bytes < 1000 || !referenceUploads[0].body.includes(Buffer.from('ai-01.png'))) throw new Error('The generated reference image was not uploaded.');

  const remixResponse = await fetch(`${api}/api/content-projects/${imageProduction.id}/audio/mix`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ audio: { narrationMode: 'local', localVoice: 'en_US-test-local', localVoiceRate: 1.1, localVoiceVariation: 0.55, localVoicePitch: 1.08, musicVolume: 0.72, narrationVolume: 1, effectsVolume: 0.65, ducking: true, loudness: 'web' } }),
  });
  const remix = await remixResponse.json();
  if (!remixResponse.ok) throw new Error(JSON.stringify(remix));
  const narrated = await waitForProject(imageProduction.id);
  if (narrated.status !== 'completed') throw new Error(`${JSON.stringify(narrated)}\n${logs}`);
  if (narrated.media.audio.narrationProvider !== 'Local neural voice · en_US-test-local' || narrated.media.audio.narrationVoice !== 'en_US-test-local' || narrated.media.audio.aiVoiceDisclosure !== 'This production uses locally generated synthetic narration.') throw new Error(`Local narration metadata failed: ${JSON.stringify(narrated.media.audio)}`);
  if (voiceRequests.length !== 1 || voiceRequests[0].voice !== 'en_US-test-local' || voiceRequests[0].length_scale !== 0.90909 || voiceRequests[0].noise_scale !== 0.55 || voiceRequests[0].noise_w_scale !== 0.66) throw new Error(`Local voice parameters failed: ${JSON.stringify(voiceRequests)}`);
  const projectRoot = path.join(dataDir, 'content_engine', 'projects', imageProduction.id);
  const rawVoice = await readFile(path.join(projectRoot, 'narration', 'shot-01-source.wav'));
  const fittedVoice = await readFile(path.join(projectRoot, 'narration', 'shot-01.wav'));
  if (rawVoice.subarray(0, 4).toString() !== 'RIFF' || fittedVoice.subarray(0, 4).toString() !== 'RIFF') throw new Error('Local narration did not produce valid WAV files.');
  const captions = await readFile(path.join(projectRoot, 'captions.srt'), 'utf8');
  if (!captions.includes('00:00:00,000 --> 00:00:01,000')) throw new Error(`Caption timing failed: ${captions}`);

  const report = {
    providerSetup: true,
    secretsExcludedFromApi: true,
    invalidWorkflowRejectedWithoutPartialUpdate: true,
    comfyImageProductions: 2,
    comfyVideoShots: videoProduction.media.aiVideoShots.length,
    imageCheckpoint: imageRequests[0].workflow['1'].inputs.ckpt_name,
    videoWorkflow: { width: inputs.width, height: inputs.height, frames: inputs.frames, fps: inputs.fps, steps: inputs.steps, seed: inputs.seed, duration: inputs.duration, referenceImage: inputs.reference_image },
    referenceUploads: referenceUploads.length,
    localNarrationProvider: narrated.media.audio.narrationProvider,
    localVoicePayload: voiceRequests[0],
    pitchAdjustedWavBytes: fittedVoice.length,
    captionTimingVerified: true,
    videoBytes: (await stat(path.join(dataDir, 'content_engine', 'projects', videoProduction.id, 'master.mp4'))).size,
    mockedProviders: true,
    liveComfyUIAndPiperTested: false,
  };
  await writeFile(path.join(root, 'diagnostics', 'local-ai-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  await new Promise((resolve) => provider.close(resolve));
  await delay(300);
  await rm(dataDir, { recursive: true, force: true });
}
