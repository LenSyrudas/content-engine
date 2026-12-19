import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = path.resolve(import.meta.dirname, '..');
const data = await mkdtemp(path.join(root, 'diagnostics', 'autopilot-'));
const ai = process.argv.includes('--images');
const wan = process.argv.includes('--wan');
const video = wan || process.argv.includes('--video');
const port = video ? 7298 : ai ? 7297 : 7296;
let child;
async function api(endpoint, body, expected = 200) {
  const response = await fetch(`http://127.0.0.1:${port}/api/${endpoint}`, body && {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const json = await response.json();
  assert.equal(response.status, expected, JSON.stringify(json).slice(0, 500));
  return json;
}

async function start() {
  child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: root, stdio: 'inherit',
    env: { ...process.env, CONTENT_ENGINE_DATA_DIR: data, CONTENT_ENGINE_API_PORT: String(port),
      CONTENT_MACHINE_LLM_BASE_URL: '', CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
      CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW: video && !wan ? path.join(root, 'workflows', 'ltx-video-api.json') : '',
      CONTENT_ENGINE_COMPACT_IMAGES: '1',
      CONTENT_ENGINE_PYTHON: path.join(root, '.runtime', 'python', 'python.exe') },
  });
  for (let i = 0; i < 100; i++) {
    assert.equal(child.exitCode, null);
    try { return await api('autopilot'); } catch (error) { if (error.cause?.code !== 'ECONNREFUSED') throw error; }
    await delay(200);
  }
  throw new Error('Startup timeout');
}

function stop() {
  if (child?.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
}

async function waitFor(saved) {
  for (let i = 0; i < (wan ? 2400 : 600); i++) {
    const state = await api('autopilot');
    if (state.error) throw new Error(`${state.error} ${(await api(`content-projects/${state.current}`)).error}`);
    if ((ai || video) && i % 60 === 59) console.log((await api('content-engine/providers')).localComfy.logTail.slice(-600));
    if (state.completed === saved) return state;
    await delay(500);
  }
  throw new Error('Production timeout');
}

try {
  assert.equal(await start(), null);
  const body = { autonomous: true, creativeDirection: 'Cinematic short film', quality: 'draft',
    duration: ai ? 4 : wan ? 6 : 1, aspectRatio: '16:9', useAiImages: ai, imageProvider: 'comfy',
    videoModel: wan ? 'wan22' : 'auto',
    videoMode: video ? 'ai-video' : 'local', videoProvider: 'comfy',
    autopilot: { count: 2, minutes: 0 } };
  await api('content-projects', { ...body, autonomous: false, prompt: 'Manual' }, 400);
  const first = await api('content-projects', body, 202);
  await api('content-projects', body, 400);
  await api('autopilot/pause', {});
  const paused = await waitFor(1);
  assert.equal(paused.last, first.id);
  assert.equal(paused.current, null);
  stop();
  assert.deepEqual(await start(), paused);
  await api('autopilot/resume', {});
  const done = await waitFor(2);
  assert.equal(done.ended, true);
  const projects = await api('content-projects');
  assert.equal(projects.length, 2);
  assert.notEqual(projects[0].spec.prompt, projects[1].spec.prompt);
  const files = await readdir(done.folder);
  assert.equal(files.length, 2);
  for (const project of projects) {
    if (ai) assert.ok(project.media.aiKeyframes > 0);
    if (video) assert.equal(project.media.videoGenerationMode, 'ComfyUI AI video');
    if (wan) {
      assert.equal(project.media.aiVideoShots[0].model, 'Wan 2.2 TI2V-5B');
      assert.equal(project.media.aiVideoShots[1].referenceSource, 'previous-shot-final-frame');
      assert.equal(project.media.aiVideoShots[1].motionContextFrames, 5);
      assert.equal(project.media.aiVideoShots[1].subjectAnchorGuided, false);
    }
    const name = files.find(file => file.endsWith(`${project.id}.mp4`));
    const size = (await stat(path.join(done.folder, name))).size;
    assert.ok(size > 1000);
    assert.equal(size, (await stat(path.join(data, 'content_engine', 'projects', project.id, 'master.mp4'))).size);
    console.log(name, size, 'bytes');
  }
  console.log('Autopilot passed:', done.folder);
} finally {
  stop();
  if (!ai && !video) await rm(data, { recursive: true, force: true, maxRetries: 4 });
}
