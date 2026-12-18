import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort, listenOnFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const python = path.join(root, '.runtime', 'python', 'python.exe');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'ai-content-'));
const imagePath = path.join(dataDir, 'generated-frame.png');
const videoPath = path.join(dataDir, 'generated-shot.mp4');
const fixture = spawnSync(python, ['-c', 'import subprocess,sys; from pathlib import Path; from PIL import Image; from content_engine.ffmpeg import FFmpeg; Image.new("RGB",(640,960),(35,70,95)).save(sys.argv[1]); f=FFmpeg(Path.cwd()).binary; subprocess.run([f,"-hide_banner","-loglevel","error","-y","-f","lavfi","-i","color=c=0x23465f:s=640x360:r=24","-t","1","-c:v","libx264","-pix_fmt","yuv420p",sys.argv[2]],check=True)', imagePath, videoPath], { cwd: root, encoding: 'utf8' });
if (fixture.status !== 0) throw new Error(fixture.stderr);
const imageBase64 = (await readFile(imagePath)).toString('base64');
const apiPort = await findFreePort();
const api = `http://127.0.0.1:${apiPort}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let imageRequests = 0;
let videoRequests = 0;
const provider = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (req.method === 'POST' && req.url === '/v1/images/generations') {
    imageRequests += 1;
    if (req.headers.authorization !== 'Bearer image-test-key' || !JSON.parse(body).prompt) { res.writeHead(401); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ b64_json: imageBase64 }] }));
    return;
  }
  if (req.method === 'POST' && req.url === '/v1/image_to_video') {
    videoRequests += 1;
    const payload = JSON.parse(body);
    if (req.headers.authorization !== 'Bearer video-test-key' || !payload.promptImage || !payload.promptText) { res.writeHead(401); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'mock-generated-shot' }));
    return;
  }
  if (req.method === 'GET' && req.url === '/v1/tasks/mock-generated-shot') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'mock-generated-shot', status: 'SUCCEEDED', output: [`${mockUrl}/generated-shot.mp4`] }));
    return;
  }
  if (req.method === 'GET' && req.url === '/generated-shot.mp4') {
    res.writeHead(200, { 'Content-Type': 'video/mp4' });
    res.end(await readFile(videoPath));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: `${req.method} ${req.url}` }));
});
const mockPort = await listenOnFreePort(provider);
const mockUrl = `http://127.0.0.1:${mockPort}`;

const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: root,
  env: {
    ...process.env, CONTENT_ENGINE_DATA_DIR: dataDir, CONTENT_ENGINE_API_PORT: String(apiPort), CONTENT_ENGINE_PYTHON: python,
    CONTENT_MACHINE_LLM_API_KEY: '', CONTENT_MACHINE_IMAGE_API_KEY: '', CONTENT_ENGINE_VIDEO_API_KEY: '', RUNWAYML_API_SECRET: '', CONTENT_ENGINE_AUDIO_API_KEY: '',
    // Hermetic: ignore a developer machine's real .local-services ComfyUI/Wan install, which would
    // otherwise count as a configured video provider and make credential clearing unverifiable.
    CONTENT_ENGINE_COMFY_BASE_URL: '', CONTENT_ENGINE_COMFY_IMAGE_WORKFLOW: '', CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW: '', CONTENT_ENGINE_LOCAL_SERVICES_ROOT: '',
    CONTENT_ENGINE_VIDEO_POLL_INTERVAL: '0.01',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (chunk) => { logs += chunk; });
server.stderr.on('data', (chunk) => { logs += chunk; });

async function createProduction(videoMode) {
  const response = await fetch(`${api}/api/content-projects`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'A luminous explorer crosses an alien crystal forest at dawn', contentType: 'short-film', aspectRatio: '16:9', duration: 1, quality: 'draft', reviewMode: false, useAiImages: true, videoMode, continuityBible: 'The same explorer and crystal forest in every generated shot.', providerFallback: false }),
  });
  let project = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(project));
  for (let attempt = 0; attempt < 300 && project.status === 'running'; attempt += 1) {
    await delay(300);
    project = await (await fetch(`${api}/api/content-projects/${project.id}`)).json();
  }
  if (project.status !== 'completed') throw new Error(`${JSON.stringify(project)}\n${logs}`);
  return project;
}

try {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { if ((await fetch(`${api}/api/content-engine/status`)).ok) break; } catch { /* Starting. */ }
    await delay(200);
  }
  const saveResponse = await fetch(`${api}/api/content-engine/providers`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      settings: {
        CONTENT_MACHINE_IMAGE_BASE_URL: `${mockUrl}/v1`, CONTENT_MACHINE_IMAGE_MODEL: 'mock-image-cinema',
        CONTENT_ENGINE_VIDEO_BASE_URL: `${mockUrl}/v1`, CONTENT_ENGINE_VIDEO_MODEL: 'gen4.5', CONTENT_ENGINE_VIDEO_COST_PER_SECOND: '0.05',
      },
      secrets: { CONTENT_MACHINE_IMAGE_API_KEY: 'image-test-key', CONTENT_ENGINE_VIDEO_API_KEY: 'video-test-key' },
    }),
  });
  const saved = await saveResponse.json();
  if (!saveResponse.ok || !saved.configured.image || !saved.configured.video || !saved.engine.imageConfigured || !saved.engine.videoConfigured) throw new Error(JSON.stringify(saved));
  if (JSON.stringify(saved).includes('image-test-key') || JSON.stringify(saved).includes('video-test-key')) throw new Error('Provider API exposed a credential.');

  const rejected = await fetch(`${api}/api/content-engine/providers`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { CONTENT_MACHINE_IMAGE_BASE_URL: 'http://insecure-remote.example/v1' } }),
  });
  if (rejected.status !== 400) throw new Error('Insecure remote provider endpoint was accepted.');
  const current = await (await fetch(`${api}/api/content-engine/providers`)).json();
  if (current.settings.CONTENT_MACHINE_IMAGE_BASE_URL !== `${mockUrl}/v1`) throw new Error('Rejected settings partially changed the active provider.');
  if (JSON.stringify(current).includes('test-key')) throw new Error('Provider API exposed a saved credential.');

  const imageProduction = await createProduction('local');
  if (imageProduction.media.aiKeyframes !== 1 || imageProduction.package.shots.length !== 1 || imageProduction.package.generationMode !== 'AI-generated images + local animation') throw new Error(`AI image content was not generated: ${JSON.stringify(imageProduction.media)}`);
  const videoProduction = await createProduction('ai-video');
  if (videoProduction.media.aiKeyframes !== 1 || videoProduction.media.aiVideoShots.length !== 1 || videoProduction.media.videoGenerationMode !== 'Runway AI video' || videoProduction.package.generationMode !== 'AI-generated video + local mastering') throw new Error(`AI video content was not generated: ${JSON.stringify(videoProduction.media)}`);
  if (imageRequests !== 2 || videoRequests !== 1) throw new Error(`Unexpected provider request counts: ${imageRequests} images, ${videoRequests} videos.`);

  const clearResponse = await fetch(`${api}/api/content-engine/providers`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clearKeys: ['CONTENT_ENGINE_VIDEO_API_KEY'] }),
  });
  const cleared = await clearResponse.json();
  if (cleared.engine.videoConfigured || JSON.stringify(cleared).includes('video-test-key')) throw new Error('Video credential clearing failed.');

  const report = {
    providerSetup: true,
    secretsExcludedFromApi: true,
    insecureEndpointRejected: true,
    generatedImageProductions: 2,
    generatedVideoShots: videoProduction.media.aiVideoShots.length,
    imageProviderRequests: imageRequests,
    videoProviderRequests: videoRequests,
    aiVideoMode: videoProduction.media.videoGenerationMode,
    videoBytes: (await stat(path.join(dataDir, 'content_engine', 'projects', videoProduction.id, 'master.mp4'))).size,
    mockedProviders: true,
  };
  await writeFile(path.join(root, 'diagnostics', 'ai-content-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  await new Promise((resolve) => provider.close(resolve));
  await delay(300);
  await rm(dataDir, { recursive: true, force: true });
}
