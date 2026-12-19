import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort, listenOnFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const python = path.join(root, '.runtime', 'python', 'python.exe');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'free-local-mock-'));
const wavPath = path.join(dataDir, 'kokoro-mock.wav');
const fixture = spawnSync(python, ['-c', 'import subprocess,sys; from pathlib import Path; from content_engine.ffmpeg import FFmpeg; subprocess.run([FFmpeg(Path.cwd()).binary,"-hide_banner","-loglevel","error","-y","-f","lavfi","-i","sine=frequency=330:sample_rate=24000","-t","1","-c:a","pcm_s16le",sys.argv[1]],check=True)', wavPath], { cwd: root, encoding: 'utf8' });
if (fixture.status !== 0) throw new Error(fixture.stderr);
const wav = await readFile(wavPath);
const apiPort = await findFreePort();
const api = `http://127.0.0.1:${apiPort}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let writingRequests = 0;
let speechRequests = 0;
const agentRequests = [];
const credentialsSeen = [];

const provider = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (req.headers.authorization) credentialsSeen.push(`${req.method} ${req.url}: ${req.headers.authorization}`);
  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    const payload = JSON.parse(body);
    // Local-only contract: the loopback Ollama endpoint needs no credentials and no
    // request may carry any Authorization header.
    if (req.headers.authorization || payload.model !== 'qwen3:8b' || payload.response_format?.type !== 'json_object') {
      res.writeHead(401); res.end(); return;
    }
    writingRequests += 1;
    const system = payload.messages[0].content;
    const agent = Number(system.match(/Agent (\d)/)?.[1]);
    agentRequests.push(agent);
    const input = JSON.parse(payload.messages[1].content);
    let result;
    if (agent === 1) result = { ...input.fallback, title: 'Local Light', logline: 'A locally written journey through living light.' };
    else if (agent === 2) result = { ...input.fallback, beats: input.fallback.beats.map((beat) => ({ ...beat, narration: 'A new story wakes in local light.' })) };
    else if (agent === 3) result = { shots: input.shots.map((shot) => ({ ...shot, visual_prompt: `Local Ollama direction: ${shot.visual_prompt}` })) };
    else if (agent === 4) result = { ...input.fallback, title: 'Local Light — neural score direction' };
    else if (agent === 5) result = { approved: true, producer_note: 'All five local agent handoffs are complete.', deliverables: ['H.264 master', 'WAV narration', 'Production JSON'] };
    else { res.writeHead(400); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(result) } }] }));
    return;
  }
  if (req.method === 'POST' && req.url === '/synthesize') {
    const payload = JSON.parse(body);
    if (req.headers.authorization || payload.voice !== 'marin' || !payload.text) {
      res.writeHead(401); res.end(); return;
    }
    speechRequests += 1;
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'X-Content-Engine-Variation': 'unsupported' });
    res.end(wav);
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
    ...process.env,
    CONTENT_ENGINE_DATA_DIR: dataDir, CONTENT_ENGINE_API_PORT: String(apiPort), CONTENT_ENGINE_PYTHON: python,
    // Hermetic: explicitly clear the loopback model endpoints so a developer machine's
    // managed Ollama/Kokoro installs can never satisfy this suite by accident.
    CONTENT_MACHINE_LLM_BASE_URL: '', CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
    CONTENT_ENGINE_COMFY_BASE_URL: '', CONTENT_ENGINE_COMFY_CHECKPOINT: '',
    CONTENT_ENGINE_COMFY_IMAGE_WORKFLOW: '', CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW: '',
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

try {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { if ((await fetch(`${api}/api/content-engine/status`)).ok) break; } catch { /* Starting. */ }
    await delay(200);
  }
  const localOnly = await request('/api/content-engine/providers', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      settings: { CONTENT_MACHINE_LLM_BASE_URL: 'http://127.0.0.1:11434/v1', CONTENT_MACHINE_LLM_MODEL: 'qwen3:8b', CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '' },
      // Legacy credential payloads are ignored by the local-only API and must never surface.
      secrets: { CONTENT_MACHINE_LLM_API_KEY: 'never-return-this-credential' }, clearKeys: ['CONTENT_MACHINE_IMAGE_API_KEY', 'CONTENT_ENGINE_AUDIO_API_KEY'],
    }),
  });
  if (localOnly.engine.imageConfigured || localOnly.engine.videoConfigured || localOnly.engine.audioConfigured) throw new Error('Local writing readiness leaked into picture, video, or narration readiness.');
  if (!localOnly.engine.llmConfigured || !localOnly.configured.llm) throw new Error('The loopback Ollama writing endpoint was not recognized.');
  if (Object.hasOwn(localOnly.settings, 'CONTENT_MACHINE_LLM_API_KEY') || Object.hasOwn(localOnly, 'secrets') || JSON.stringify(localOnly).includes('never-return-this-credential')) throw new Error('Provider API exposed the local writing credential.');

  const saved = await request('/api/content-engine/providers', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      settings: {
        CONTENT_MACHINE_LLM_BASE_URL: `${mockUrl}/v1`, CONTENT_MACHINE_LLM_MODEL: 'qwen3:8b',
        CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: mockUrl, CONTENT_ENGINE_LOCAL_VOICE_NAME: 'af_sarah',
      },
    }),
  });
  if (!saved.configured.llm || !saved.configured.audio || Object.hasOwn(saved.settings, 'CONTENT_ENGINE_AUDIO_API_KEY') || Object.hasOwn(saved, 'secrets')) throw new Error('Managed local service settings were not saved safely.');

  const created = await request('/api/content-projects', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'A lantern blooms into a tiny sunrise above a quiet ocean', contentType: 'short-film', aspectRatio: '16:9', duration: 1, quality: 'draft', reviewMode: false, useAiImages: false, videoMode: 'local', providerFallback: false }),
  });
  let production;
  for (let attempt = 0; attempt < 400; attempt += 1) {
    production = await request(`/api/content-projects/${created.id}`);
    if (production.status !== 'running') break;
    await delay(250);
  }
  if (production.status !== 'completed') throw new Error(`${JSON.stringify(production)}\n${logs}`);
  if (production.package.agents.length !== 5 || production.package.agents.some((agent) => agent.source !== 'Connected AI')) throw new Error(`Not all agents used local model writing: ${JSON.stringify(production.package.agents)}`);
  if (writingRequests !== 5 || agentRequests.join(',') !== '1,2,3,4,5') throw new Error(`Unexpected agent calls: ${agentRequests}`);

  await request(`/api/content-projects/${created.id}/audio/mix`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ audio: { narrationMode: 'ai', voice: 'marin', musicVolume: 0.5, narrationVolume: 1, effectsVolume: 0.5, ducking: true, loudness: 'web' } }),
  });
  for (let attempt = 0; attempt < 200; attempt += 1) {
    production = await request(`/api/content-projects/${created.id}`);
    if (production.status !== 'running') break;
    await delay(250);
  }
  if (production.status !== 'completed' || production.media.audio.narrationMode !== 'ai' || production.media.audio.narrationProvider !== 'kokoro-82m' || speechRequests !== 1) throw new Error(`Local Kokoro narration contract failed: ${JSON.stringify(production)}`);
  const projectRoot = path.join(dataDir, 'content_engine', 'projects', created.id);
  const narration = await readFile(path.join(projectRoot, 'narration', 'shot-01-source.wav'));
  if (narration.length < 1000 || narration.subarray(0, 4).toString() !== 'RIFF') throw new Error('The local voice service did not save a valid WAV.');
  if (credentialsSeen.length) throw new Error(`Local model requests carried credentials: ${JSON.stringify(credentialsSeen)}`);

  const report = {
    fiveLocalAgents: agentRequests,
    writingRequests,
    speechRequests,
    credentialsSentToLoopbackServices: credentialsSeen,
    secretExclusion: true,
    localWritingIsolatedFromPictureAndNarration: true,
    narrationProvider: production.media.audio.narrationProvider,
    narrationWavBytes: narration.length,
    mixedAudioBytes: (await stat(path.join(projectRoot, 'mixed-audio.wav'))).size,
    mockedProviders: true,
  };
  await writeFile(path.join(root, 'diagnostics', 'free-local-provider-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  await new Promise((resolve) => provider.close(resolve));
  await delay(300);
  await rm(dataDir, { recursive: true, force: true });
}