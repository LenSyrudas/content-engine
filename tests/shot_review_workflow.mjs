import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort, listenOnFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const python = path.join(root, '.runtime', 'python', 'python.exe');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'shot-review-'));
const frozenPath = path.join(dataDir, 'take-frozen.mp4');
const movingPath = path.join(dataDir, 'take-moving.mp4');
const fixture = spawnSync(python, ['-c', `
import sys
from pathlib import Path
from content_engine.ffmpeg import FFmpeg
f=FFmpeg(Path.cwd()).binary
import subprocess
for args,target in [
    (['color=c=red:s=320x180:r=24', '-t', '3'], sys.argv[1]),
    (['testsrc2=size=320x180:rate=24', '-t', '3'], sys.argv[2]),
]:
    subprocess.run([f,'-hide_banner','-loglevel','error','-y','-f','lavfi','-i',args[0],*args[1:],'-c:v','libx264','-pix_fmt','yuv420p',target],check=True)
`, frozenPath, movingPath], { cwd: root, encoding: 'utf8' });
if (fixture.status !== 0) throw new Error(fixture.stderr);

// The external mock never reads model weights, but the production API correctly requires
// an installed Wan registry before selecting that backend. Keep those existence checks
// hermetic instead of relying on this workstation's real multi-GB installation.
const servicesRoot = path.join(dataDir, 'mock-services');
for (const relative of [
  path.join('ComfyUI', 'models', 'diffusion_models', 'wan2.2_ti2v_5B_fp16.safetensors'),
  path.join('ComfyUI', 'models', 'text_encoders', 'umt5_xxl_fp16.safetensors'),
  path.join('ComfyUI', 'models', 'vae', 'wan2.2_vae.safetensors'),
  path.join('wan-cuda', 'torch', 'lib', 'torch_cuda.dll'),
]) {
  const target = path.join(servicesRoot, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, Buffer.alloc(0));
}

const apiPort = await findFreePort();
const api = `http://127.0.0.1:${apiPort}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const requests = [];
let mockUrl = '';
const provider = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  if (req.method === 'POST' && req.url === '/prompt') {
    const payload = JSON.parse(body.toString('utf8'));
    const id = `take-request-${requests.length + 1}`;
    requests.push({ id, workflow: payload.prompt });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ prompt_id: id }));
    return;
  }
  if (req.method === 'GET' && req.url.startsWith('/history/')) {
    const id = req.url.split('/').pop();
    const record = {
      status: { status_str: 'success', completed: true, messages: [] },
      outputs: { 99: { videos: [{ filename: `${id}.mp4`, subfolder: '', type: 'output' }] } },
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ [id]: record }));
    return;
  }
  if (req.method === 'GET' && req.url.startsWith('/view?')) {
    const filename = new URL(req.url, mockUrl).searchParams.get('filename');
    res.writeHead(200, { 'Content-Type': 'video/mp4' });
    res.end(await readFile(filename === 'take-request-1.mp4' ? frozenPath : movingPath));
    return;
  }
  if (req.method === 'POST' && req.url === '/upload/image') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ name: 'reference.png', subfolder: '', type: 'input' }));
    return;
  }
  if (req.method === 'GET' && req.url === '/queue') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: `${req.method} ${req.url}` }));
});
const mockPort = await listenOnFreePort(provider);
mockUrl = `http://127.0.0.1:${mockPort}`;
const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: root,
  env: {
    ...process.env,
    CONTENT_ENGINE_DATA_DIR: dataDir,
    CONTENT_ENGINE_API_PORT: String(apiPort),
    CONTENT_ENGINE_PYTHON: python,
    CONTENT_MACHINE_LLM_BASE_URL: '', CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
    CONTENT_ENGINE_COMFY_POLL_INTERVAL: '0.01', CONTENT_ENGINE_LOCAL_SERVICES_ROOT: servicesRoot,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (chunk) => { logs += chunk; });
server.stderr.on('data', (chunk) => { logs += chunk; });

async function getProject(id) {
  return (await fetch(`${api}/api/content-projects/${id}`)).json();
}
async function waitFor(id, expected = 'completed') {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const project = await getProject(id);
    if (project.status === expected) return project;
    if (project.status === 'failed') throw new Error(`${JSON.stringify(project)}\n${logs}`);
    await delay(250);
  }
  const last = await getProject(id);
  throw new Error(`Timed out: ${JSON.stringify(last)}\n${logs}`);
}
async function waitForTakeSelection(id, takeNumber) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const project = await getProject(id);
    if (project.status === 'failed') throw new Error(`${JSON.stringify(project)}\n${logs}`);
    if (project.status === 'completed'
      && project.operation?.takeSelection?.takeNumber === takeNumber
      && project.media?.qualityReviews?.[0]?.selectedTake === takeNumber) return project;
    await delay(250);
  }
  throw new Error(`Take selection did not finish: ${JSON.stringify(await getProject(id))}\n${logs}`);
}
try {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { if ((await fetch(`${api}/api/content-engine/status`)).ok) break; } catch { /* Starting. */ }
    await delay(200);
  }
  const savedResponse = await fetch(`${api}/api/content-engine/providers`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { CONTENT_ENGINE_COMFY_BASE_URL: mockUrl } }),
  });
  if (!savedResponse.ok) throw new Error(await savedResponse.text());
  const created = await fetch(`${api}/api/content-projects`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: 'A dancer takes one deliberate step forward', contentType: 'short-film', aspectRatio: '16:9',
      duration: 1, quality: 'draft', reviewMode: false, videoMode: 'ai-video', videoProvider: 'comfy',
      videoModel: 'wan22', autoRetake: true, smoothPlayback: false, providerFallback: false, subjectAnchorStrength: 0,
      wanWriter: '', visionModel: '',
    }),
  });
  let project = await created.json();
  if (!created.ok) throw new Error(JSON.stringify(project));
  const id = project.id;
  project = await waitFor(id);
  const projectRoot = path.join(dataDir, 'content_engine', 'projects', id);
  if (requests.length !== 2) throw new Error(`Expected frozen take plus one alternate, saw ${requests.length} requests.`);
  const quality = project.media.qualityReviews?.[0];
  if (quality?.selectedTake !== 2 || quality.takes.length !== 2) throw new Error(`Unexpected take review: ${JSON.stringify(quality)}`);
  if (project.reviewSummary.unreviewed !== 1 || project.reviewSummary.ready) throw new Error('New shots did not start unreviewed.');

  const firstTake = await fetch(`${api}/api/content-projects/${id}/takes/shot-01-take-1.mp4`);
  const secondTake = await fetch(`${api}/api/content-projects/${id}/takes/shot-01-take-2.mp4`);
  const firstBytes = Buffer.from(await firstTake.arrayBuffer());
  const secondBytes = Buffer.from(await secondTake.arrayBuffer());
  if (!firstTake.ok || !secondTake.ok || !firstBytes.equals(await readFile(frozenPath)) || !secondBytes.equals(await readFile(movingPath))) {
    throw new Error('Native A/B take playback returned the wrong files.');
  }

  const rejectedResponse = await fetch(`${api}/api/content-projects/${id}/shots/1/review`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'rejected', note: 'Manual defect review for retake.', defectTags: ['action', 'anatomy'] }),
  });
  project = await rejectedResponse.json();
  if (!rejectedResponse.ok || project.shotReviews['1'].status !== 'rejected' || project.reviewSummary.rejected !== 1) throw new Error(JSON.stringify(project));
  if (project.shotReviews['1'].note !== 'Manual defect review for retake.' || project.shotReviews['1'].defectTags.length !== 2) throw new Error('Review note/tags were not persisted.');
  const frozenClipHash = createHash('sha256').update(await readFile(path.join(projectRoot, 'clips', 'shot-01.mp4'))).digest('hex');
  if (project.shotReviews['1'].clipSha256 !== frozenClipHash) throw new Error('The accepted clip was not bound to its actual hash.');

  const beforeSelectRequests = requests.length;
  const selectResponse = await fetch(`${api}/api/content-projects/${id}/shots/1/takes/1/select`, { method: 'POST' });
  if (!selectResponse.ok) throw new Error(await selectResponse.text());
  project = await waitForTakeSelection(id, 1);
  if (requests.length !== beforeSelectRequests) throw new Error('Selecting an existing take regenerated it instead of preserving the native take.');
  if (project.media.qualityReviews[0].selectedTake !== 1) throw new Error(`Manual take selection was not recorded: ${JSON.stringify(project.media.qualityReviews)}`);
  if (!project.reviewSummary.unreviewed || project.reviewSummary.ready) throw new Error('Changing the winning take did not reset shot approval.');
  const native = await readFile(path.join(projectRoot, 'clips', 'clean', 'shot-01-native.mp4'));
  if (!native.equals(firstBytes)) throw new Error('The selected native take bytes were not preserved.');
  const providerRecord = JSON.parse(await readFile(path.join(projectRoot, 'clips', 'shot-01.provider.json'), 'utf8'));
  if (providerRecord.generationSeed !== quality.takes[0].seed || providerRecord.manualTakeSelection?.selectedTake !== 1) throw new Error('Take seed/selection provenance is incorrect.');

  const accepted = await fetch(`${api}/api/content-projects/${id}/shots/1/review`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'accepted', note: 'Current manually selected take accepted.', defectTags: [] }),
  });
  project = await accepted.json();
  if (!accepted.ok || !project.reviewSummary.ready || project.reviewSummary.accepted !== 1) throw new Error('Could not accept the current selected take.');
  console.log(JSON.stringify({
    nativeTakePlayback: true,
    rejectionPersistedWithHashes: true,
    selectionWithoutRegeneration: true,
    selectionResetsReview: true,
    nativeTakeBytesPreserved: true,
    currentTakeAccepted: true,
    generatedRequests: requests.length,
  }, null, 2));
} finally {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  provider.close();
  await delay(300);
  await rm(dataDir, { recursive: true, force: true });
}
