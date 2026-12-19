import { spawn, spawnSync } from 'node:child_process';
import { copyFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

const root = path.resolve(import.meta.dirname, '..');
const output = path.join(root, 'productions', 'Still-Water');
await mkdir(output, { recursive: true });
const port = 7394;
const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: root, stdio: 'inherit',
  env: { ...process.env, CONTENT_ENGINE_DATA_DIR: output, CONTENT_ENGINE_API_PORT: String(port),
    CONTENT_ENGINE_LOCAL_SERVICES_ROOT: path.join(root, '.local-services'),
    CONTENT_ENGINE_PYTHON: path.join(root, '.runtime', 'python', 'python.exe'),
    CONTENT_MACHINE_LLM_BASE_URL: '', CONTENT_ENGINE_COMFY_BASE_URL: 'http://127.0.0.1:8188',
    CONTENT_ENGINE_COMFY_TIMEOUT: '7200' },
});
const lake = 'A still blue mountain lake surrounded by pine forests at sunrise. Amber morning sunlight, soft low mist, photorealistic live action, 35mm film.';
const woman = 'A young adult woman with dark brown hair in a ponytail wearing a bright yellow rain jacket, blue jeans and white sneakers';
const shots = [
  ['The lake', `A weathered wooden dock extends from the left into a lake. ${woman} walks out along it, seen in profile.`, 'wide establishing', 'Slow lateral tracking', 'She walks toward the end of the dock', 'left-to-right'],
  ['At the edge', `${woman} stops at the very end of a short wooden dock. She leans over the water to look at her reflection, her arms loose by her sides.`, 'full', 'Slow push in from the side', 'She bends forward looking down', 'static / no travel'],
  ['A slip', 'A single white sneaker beneath the cuff of blue jeans slides across wet timber at the end of a wooden dock. The foot slips off the edge above the water. Tiny drops scatter in the sunlight.', 'close-up', 'Low camera follows the foot', 'The shoe skids forward over the edge', 'left-to-right'],
  ['The fall', `${woman} loses her balance at the very edge of a low wooden dock on the left and falls sideways into the lake on the right. Her arms flail as her whole body tips over the edge and hits the water in a big white splash. She goes completely below the surface.`, 'full', 'Locked side view showing the entire fall and the water', 'She falls off the dock into the lake with a splash', 'left-to-right'],
  ['Impact', 'A large plume of white spray rises out of the lake alongside a wooden dock. Glittering droplets rain back onto the dark blue water in slow motion. Concentric ripples expand around a patch of foam.', 'close-up', 'Waterline view, slow motion', 'The splash collapses into ripples', 'static / no travel'],
  ['Surfacing', `${woman} emerges from beneath the surface of the lake beside a wooden dock. Her wet dark hair clings to her cheeks as she lifts her face into the air. Water streams from her yellow sleeves.`, 'medium', 'Water level side view', 'She breaks the surface and takes a breath', 'toward camera'],
  ['A handhold', `${woman} swims the short distance to the low wooden dock. She reaches out and grips the wooden edge with both hands, her head safely above water.`, 'medium', 'Gently drifting waterline camera', 'She holds onto the dock and catches her breath', 'right-to-left', 'previous-only'],
  ['Still water', `${woman} floats safely at the side of the dock, holding the edge with both hands. She looks up and smiles with relief. Sunlit ripples slowly settle around her yellow jacket.`, 'medium', 'Slow pull back', 'She smiles and relaxes', 'static / no travel', 'previous-only'],
];
async function request(endpoint, body) {
  const response = await fetch(`http://127.0.0.1:${port}/api/${endpoint}`, body && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(json.error);
  return json;
}
async function finish(project) {
  let message;
  while (project.status === 'running') {
    if (project.progress?.message !== message) {
      message = project.progress?.message;
      console.log(new Date().toISOString(), message);
    }
    await delay(5000);
    project = await request(`content-projects/${project.id}`);
  }
  if (project.error) throw new Error(project.error);
  return project;
}
try {
  for (let i = 0; i < 120; i++) {
    assert.equal(server.exitCode, null);
    try { await request('content-engine/status'); break; }
    catch { await delay(250); }
  }
  const projects = await request('content-projects');
  let film = projects[0] || await request('content-projects', {
    prompt: `${woman} slips off a wooden dock, falls into a lake, splashes down and resurfaces safely. ${lake}`,
    duration: 40, quality: 'draft', aspectRatio: '16:9', videoProvider: 'comfy', videoMode: 'ai-video',
    videoModel: 'wan22', useAiImages: false, providerFallback: false, reviewMode: true,
  });
  const endpoint = `content-projects/${film.id}`;
  if (film.status === 'failed') film = await request(`${endpoint}/retry`, {});
  film = await finish(film);
  if (film.status === 'awaiting-approval') {
    const plan = film.package;
    plan.title = 'Still Water';
    plan.logline = 'A quiet morning on a mountain lake takes an unexpected turn.';
    plan.shots = shots.map(([headline, scene, shot_size, camera, motion, screen_direction, continuity_mode = 'text-only'], i) => ({
      ...plan.shots[i], headline, supporting_text: '', voiceover: '', duration: 5,
      visual_prompt: `${scene} ${lake}`, camera, motion, shot_size, camera_angle: 'eye-level',
      screen_direction, subject_placement: 'centered', continuity_mode, transition: 'Cut', seed: 74610 + i,
    }));
    film = await finish(await request(`${endpoint}/approve`, { package: plan }));
  }
  assert.equal(film.status, 'completed');
  assert.equal(film.media.aiVideoShots.length, shots.length);
  assert.ok(film.media.aiVideoShots.every(shot => shot.model === 'Wan 2.2 TI2V-5B'));
  assert.ok(Math.abs(film.media.durationSeconds - 40) < 0.05);
  const folder = path.join(output, 'content_engine', 'projects', film.id);
  await copyFile(path.join(folder, 'clean-master.mp4'), path.join(output, 'Still Water.mp4'));
  console.log(film.id, film.media.durationSeconds, 'seconds', await readdir(output));
} finally {
  if (server.exitCode === null) spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F']);
}
