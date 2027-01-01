import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import express from 'express';
import { registerV4Routes } from '../server/api.mjs';
import { createMockWriterLLM, generateScreenplay } from '../server/screenplay.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('v4 API exposes model store, licence/install jobs, runtime install and generation jobs', async (t) => {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-api-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const packs = new Map([
    ['z-image-turbo', { id: 'z-image-turbo', label: 'Z', installed: false, licenseAccepted: false, totalBytes: 10, installedBytes: 0 }],
    ['ltx-2.5', { id: 'ltx-2.5', label: 'LTX', installed: false, licenseAccepted: false, totalBytes: 20, installedBytes: 0 }],
  ]);
  const store = {
    listPacks: async () => [...packs.values()].map((pack) => ({ ...pack })),
    packState: async (id) => { if (!packs.has(id)) throw new Error('Unknown v4 model pack: ' + id); return { ...packs.get(id) }; },
    packInstalled: async (id) => Boolean(packs.get(id)?.installed),
    acceptLicense: async (id) => { if (!packs.has(id)) throw new Error('Unknown v4 model pack: ' + id); packs.get(id).licenseAccepted = true; return { licenseId: 'MIT' }; },
    installPack: async (id, options) => { options.onProgress?.({ stage: 'downloading', percent: 50, file: id + '.bin' }); packs.get(id).installed = true; return { ...packs.get(id) }; },
    verifyPack: async (id) => ({ packId: id, ok: true, files: [] }),
    removePack: async (id) => { packs.get(id).installed = false; return { ...packs.get(id) }; },
  };
  const runtime = {
    state: async () => ({ installed: true, verified: true }),
    install: async ({ onProgress }) => { onProgress?.({ stage: 'rocm', percent: 50, message: 'Installing ROCm wheels' }); return { installed: true, verified: true }; },
  };
  let engineRunning = false;
  let lowVram = false;
  const inputDir = path.join(temporary, 'engine-input');
  const outputDir = path.join(temporary, 'engine-output');
  const supervisor = {
    state: () => ({ running: engineRunning, inputDir, outputDir, lowVram }),
    start: async (options = {}) => { engineRunning = true; if (typeof options.lowVram === 'boolean') lowVram = options.lowVram; return { running: true, inputDir, outputDir, lowVram }; },
    stop: async () => { engineRunning = false; return { running: false, lowVram }; },
    setLowVram: (value) => { lowVram = Boolean(value); return lowVram; },
    runPrompt: async (graph) => {
      if (graph['10']?.class_type === 'SaveImage') {
        await mkdir(path.join(outputDir, 'v4'), { recursive: true });
        await writeFile(path.join(outputDir, 'v4', 'keyframe_00001_.png'), 'PNG');
        return { promptId: 'img-1', record: { outputs: { '10': { images: [{ filename: 'keyframe_00001_.png', subfolder: 'v4', type: 'output' }] } } } };
      }
      if (graph['8']?.class_type === 'LoadImage') {
        assert.equal(existsSync(path.join(inputDir, graph['8'].inputs.image)), true, 'scene route must copy the keyframe into the engine input folder');
        return { promptId: 'i2v-1', record: { outputs: { '32': { images: [{ filename: 'scene_00001_.mp4', subfolder: 'v4', type: 'output' }] } } } };
      }
      return { promptId: 'vid-1', record: { outputs: { '29': { images: [{ filename: 'shot_00001_.mp4' }] } } } };
    },
  };
  const app = express();
  app.use(express.json());
  const lastFrameExtractor = async (_videoPath, outputPath) => { await mkdir(path.dirname(outputPath), { recursive: true }); const { writeFile } = await import('node:fs/promises'); await writeFile(outputPath, 'LAST'); return outputPath; };
  const filmCalls = [];
  const fakeRunFilm = async ({ projectId, spec, projectStore, onStage, options, resume }) => {
    filmCalls.push({ projectId, spec: spec || null, options, resume: Boolean(resume) });
    onStage?.({ stage: 'shots', message: 'fake film', shotIndex: 0 });
    const project = projectId ? await projectStore.getProject(projectId) : await projectStore.createProject(spec);
    return { ...project, status: 'done' };
  };
  let writerAvailable = true;
  const writerStages = [];
  let writerStops = 0;
  const writer = {
    stop: async () => { writerStops += 1; return { stopped: false }; },
    status: async () => (writerAvailable
      ? { available: true, provider: 'mock', model: 'mock-writer', baseUrl: 'mock', models: ['mock-writer'] }
      : { available: false, reason: 'No local writer model found.', checked: ['http://127.0.0.1:11434'] }),
    generate: async (options) => generateScreenplay({ ...options, llm: createMockWriterLLM(), onStage: (event) => { writerStages.push(event.stage); options.onStage?.(event); } }),
  };
  await registerV4Routes(app, { dataRoot: temporary, engineRoot: root, python: 'python', manifest: { schema: 1, runtime: { id: 'test' }, packs: {} }, store, runtime, supervisor, lastFrameExtractor, runFilm: fakeRunFilm, writer });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const getJson = async (url, init) => { const r = await fetch(base + url, init); return { status: r.status, body: await r.json() }; };
  const postJson = (url, body = {}) => getJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const waitJob = async (id) => {
    for (let i = 0; i < 100; i += 1) {
      const { body } = await getJson(`/api/v4/jobs/${id}`);
      if (body.job.status !== 'working') return body.job;
      await sleep(10);
    }
    throw new Error('job did not finish');
  };

  const initial = await getJson('/api/v4/state');
  assert.equal(initial.status, 200);
  assert.equal(initial.body.models.length, 2);
  assert.equal(initial.body.runtime.verified, true);
  assert.equal(initial.body.engine.running, false);

  assert.equal((await postJson('/api/v4/models/nope/license')).status, 400);
  assert.equal((await postJson('/api/v4/models/ltx-2.5/license')).status, 200);
  assert.equal(packs.get('ltx-2.5').licenseAccepted, true);

  // Generation requires the model pack to be installed first.
  assert.equal((await postJson('/api/v4/generate/shot', { prompt: 'x' })).status, 400);

  const install = await postJson('/api/v4/models/z-image-turbo/install', { token: 'hf_secret' });
  assert.equal(install.status, 202);
  const installJob = await waitJob(install.body.job.id);
  assert.equal(installJob.status, 'done');
  assert.equal(installJob.result.pack.installed, true);
  assert.equal(installJob.percent, 100);

  const runtimeInstall = await postJson('/api/v4/runtime/install');
  assert.equal(runtimeInstall.status, 202);
  const runtimeJob = await waitJob(runtimeInstall.body.job.id);
  assert.equal(runtimeJob.status, 'done');
  assert.equal(runtimeJob.result.runtime.verified, true);

  const keyframe = await postJson('/api/v4/generate/keyframe', { prompt: 'A rainy lighthouse', width: 1024, height: 576, seed: 5 });
  assert.equal(keyframe.status, 202);
  const keyframeJob = await waitJob(keyframe.body.job.id);
  assert.equal(keyframeJob.status, 'done');
  assert.equal(keyframeJob.result.promptId, 'img-1');
  assert.equal(engineRunning, true);

  assert.equal((await postJson('/api/v4/proof')).status, 400, 'proof requires the ltx-2.5 pack');
  const ltxInstall = await postJson('/api/v4/models/ltx-2.5/install');
  await waitJob(ltxInstall.body.job.id);
  const proof = await postJson('/api/v4/proof', {});
  assert.equal(proof.status, 202);
  const proofJob = await waitJob(proof.body.job.id);
  assert.equal(proofJob.status, 'done');
  assert.equal(proofJob.result.keyframe.promptId, 'img-1');
  assert.equal(proofJob.result.shot.promptId, 'vid-1');
  assert.equal(proofJob.result.shot.frames, 121);
  assert.equal(proofJob.result.shot.width, 1280);

  const scene = await postJson('/api/v4/generate/scene', { prompt: 'The lighthouse beam sweeps through rain', seconds: 5, seed: 3 });
  assert.equal(scene.status, 202);
  const sceneJob = await waitJob(scene.body.job.id);
  assert.equal(sceneJob.status, 'done', JSON.stringify(sceneJob));
  assert.equal(sceneJob.result.keyframe.promptId, 'img-1');
  assert.equal(sceneJob.result.shot.promptId, 'i2v-1');
  assert.equal(sceneJob.result.shot.files[0].filename, 'scene_00001_.mp4');

  const sequence = await postJson('/api/v4/generate/sequence', { shots: [{ id: 'one', mode: 'i2v', prompt: 'A lighthouse in a storm' }, { id: 'two', mode: 'continuous', prompt: 'The keeper climbs the stairs' }] });
  assert.equal(sequence.status, 202);
  const sequenceJob = await waitJob(sequence.body.job.id);
  assert.equal(sequenceJob.status, 'done', JSON.stringify(sequenceJob));
  assert.equal(sequenceJob.result.shots.length, 2);
  assert.equal(sequenceJob.result.shots[0].promptId, 'i2v-1');
  assert.equal(sequenceJob.result.shots[1].promptId, 'i2v-1');
  assert.equal((await postJson('/api/v4/generate/sequence', { shots: [] })).status, 400);
  assert.equal((await postJson('/api/v4/generate/sequence', { shots: [{ mode: 'bogus', prompt: 'x' }] })).status, 400);

  const planned = await postJson('/api/v4/story/plan', { brief: 'A lighthouse stands on a stormy coast. The keeper climbs the stairs. He opens the lantern room door.', targetSeconds: 15, secondsPerShot: 5, aspectRatio: '9:16' });
  assert.equal(planned.status, 200);
  assert.equal(planned.body.spec.planner, 'deterministic');
  assert.equal(planned.body.spec.shots.length, 3);
  assert.deepEqual(planned.body.spec.shots.map((shot) => shot.mode), ['i2v', 'continuous', 'i2v']);
  assert.deepEqual([planned.body.spec.shots[0].width, planned.body.spec.shots[0].height], [704, 1280]);
  assert.equal((await postJson('/api/v4/story/plan', { brief: '' })).status, 400);

  const writerStatus = await getJson('/api/v4/writer/status');
  assert.equal(writerStatus.status, 200);
  assert.equal(writerStatus.body.writer.available, true);
  assert.equal(writerStatus.body.writer.model, 'mock-writer');
  assert.equal((await postJson('/api/v4/screenplay', {})).status, 400);
  const scriptJob = await postJson('/api/v4/screenplay', { brief: 'A keeper protects his light.', title: 'Lantern API', shotCount: 2, secondsPerShot: 5, critiqueRounds: 0 });
  assert.equal(scriptJob.status, 202);
  assert.equal(scriptJob.body.job.kind, 'screenplay');
  const scriptDone = await waitJob(scriptJob.body.job.id);
  assert.equal(scriptDone.status, 'done', JSON.stringify(scriptDone));
  assert.equal(scriptDone.result.screenplay.scenes.length, 2);
  assert.equal(scriptDone.result.spec.shots.length, 2);
  assert.equal(scriptDone.result.screenplay.title, 'Lantern API');
  assert.ok(writerStages.includes('writer:write'));
  const cinematicJob = await postJson('/api/v4/screenplay', { brief: 'A keeper protects his light.', title: 'Lantern Auto', shotCount: 2, targetSeconds: 20, secondsPerShot: 5, sceneShots: 'auto', critiqueRounds: 0 });
  assert.equal(cinematicJob.status, 202);
  const cinematicDone = await waitJob(cinematicJob.body.job.id);
  assert.equal(cinematicDone.status, 'done', JSON.stringify(cinematicDone));
  assert.equal(cinematicDone.result.screenplay.shotPlan.sceneShots, 'auto');
  assert.equal(cinematicDone.result.spec.shots.length, 4);
  assert.deepEqual(cinematicDone.result.spec.shots.map((shot) => shot.id), ['scene-01-est', 'scene-01-act', 'scene-02-est', 'scene-02-act']);
  const rebuilt = await postJson('/api/v4/screenplay/spec', { screenplay: cinematicDone.result.screenplay, continuity: 'cuts', aspectRatio: '9:16', sceneShots: 'auto' });
  assert.equal(rebuilt.status, 200);
  assert.equal(rebuilt.body.spec.shots.length, 4);
  assert.equal(rebuilt.body.spec.shots.every((shot) => shot.mode === 'i2v'), true);
  assert.deepEqual([rebuilt.body.spec.shots[0].width, rebuilt.body.spec.shots[0].height], [704, 1280]);
  assert.equal(rebuilt.body.spec.shots[1].dialogueLines[0].speaker, 'Keeper');
  const rebuiltThree = await postJson('/api/v4/screenplay/spec', { screenplay: cinematicDone.result.screenplay, continuity: 'mixed', sceneShots: 3 });
  assert.equal(rebuiltThree.status, 200);
  assert.equal(rebuiltThree.body.spec.shots.length, 6, '3 shots per scene covers both scenes with establishing, action and reaction');
  assert.equal(rebuiltThree.body.spec.shots.filter((shot) => shot.id.endsWith('-react')).length, 2);
  assert.equal((await postJson('/api/v4/screenplay/spec', {})).status, 400);

  const dfrPlan = await postJson('/api/v4/story/plan', { brief: 'A keeper opens the door. He steps into the rain.', targetSeconds: 8, secondsPerShot: 4, continuity: 'continuous', quality: 'dfr48' });
  assert.equal(dfrPlan.status, 200);
  assert.equal(dfrPlan.body.spec.fps, 48);
  assert.deepEqual(dfrPlan.body.spec.shots.map((shot) => shot.mode), ['i2v', 'continuous']);
  assert.ok(dfrPlan.body.spec.shots.every((shot) => shot.quality === 'dfr48'));

  const created = await postJson('/api/v4/projects', { brief: 'A climber crosses a snow ridge at sunrise.', title: 'API Film', targetSeconds: 10, secondsPerShot: 5 });
  assert.equal(created.status, 201);
  const projectId = created.body.project.id;
  assert.match(projectId, /^api-film-[a-f0-9]{8}$/);
  assert.equal(created.body.project.spec.shots.length, 2);
  const listed = await getJson('/api/v4/projects');
  assert.equal(listed.body.projects.some((project) => project.id === projectId), true);
  assert.equal((await getJson(`/api/v4/projects/${projectId}`)).body.project.id, projectId);
  assert.equal((await getJson('/api/v4/projects/missing-project')).status, 404);

  assert.equal((await postJson('/api/v4/film', {})).status, 400);
  const film = await postJson('/api/v4/film', { brief: 'A lighthouse keeper opens the lantern room door.', title: 'Film Job', shotCount: 1, secondsPerShot: 4, options: { loudness: 'film' } });
  assert.equal(film.status, 202);
  const filmJob = await waitJob(film.body.job.id);
  assert.equal(filmJob.status, 'done', JSON.stringify(filmJob));
  assert.equal(filmJob.result.status, 'done');
  assert.equal(filmJob.result.spec.shots.length, 1);
  assert.equal(filmJob.result.id.startsWith('film-job-'), true);
  assert.equal(filmCalls[0].options.loudness, 'film');
  const filmById = await postJson('/api/v4/film', { projectId });
  assert.equal(filmById.status, 202);
  const filmByIdJob = await waitJob(filmById.body.job.id);
  assert.equal(filmByIdJob.status, 'done');
  assert.equal(filmByIdJob.result.id, projectId);
  assert.equal(filmCalls[1].projectId, projectId);
  assert.equal(filmCalls[1].resume, false);
  const resumedFilm = await postJson('/api/v4/film', { projectId, resume: true });
  assert.equal(resumedFilm.status, 202);
  const resumedJob = await waitJob(resumedFilm.body.job.id);
  assert.equal(resumedJob.status, 'done');
  assert.equal(filmCalls[2].resume, true);
  assert.equal(filmCalls[2].projectId, projectId);
  const scriptedFilm = await postJson('/api/v4/film', { spec: scriptDone.result.spec, screenplay: scriptDone.result.screenplay });
  assert.equal(scriptedFilm.status, 202);
  const scriptedJob = await waitJob(scriptedFilm.body.job.id);
  assert.equal(scriptedJob.status, 'done', JSON.stringify(scriptedJob));
  assert.ok(scriptedJob.result.id.startsWith('lantern-api-'));
  const savedScripted = (await getJson(`/api/v4/projects/${scriptedJob.result.id}`)).body.project;
  assert.equal(savedScripted.screenplay.scriptText, scriptDone.result.screenplay.scriptText);
  assert.equal(filmCalls[3].projectId, scriptedJob.result.id);
  assert.equal(filmCalls[3].spec, null);
  assert.ok(writerStops >= 1, 'starting a film render stops the writer runtime to free GPU memory');
  writerAvailable = false;
  assert.equal((await postJson('/api/v4/screenplay', { brief: 'Anything' })).status, 400);
  // Delivery files and shot previews are served from inside the project folder only.
  const deliveryDir = path.join(temporary, 'v4', 'projects', projectId, 'delivery');
  await writeFile(path.join(deliveryDir, 'web.mp4'), 'FAKEVIDEO');
  const videoResponse = await fetch(`${base}/api/v4/projects/${projectId}/delivery/web.mp4`);
  assert.equal(videoResponse.status, 200);
  assert.equal(await videoResponse.text(), 'FAKEVIDEO');
  assert.equal((await getJson(`/api/v4/projects/${projectId}/delivery/poster.jpg`)).status, 404);
  assert.equal((await getJson(`/api/v4/projects/${projectId}/delivery/..%2Fproject.json`)).status, 404);
  const projectFile = path.join(temporary, 'v4', 'projects', projectId, 'project.json');
  const stored = JSON.parse(await readFile(projectFile, 'utf8'));
  stored.shots = { 'shot-01': { videoPath: path.join(temporary, 'v4', 'projects', projectId, 'renders', 'shot-01.mp4') } };
  await writeFile(projectFile, JSON.stringify(stored, null, 2));
  await writeFile(path.join(temporary, 'v4', 'projects', projectId, 'renders', 'shot-01.mp4'), 'SHOTCLIP');
  const shotResponse = await fetch(`${base}/api/v4/projects/${projectId}/shots/shot-01/video`);
  assert.equal(shotResponse.status, 200);
  assert.equal(await shotResponse.text(), 'SHOTCLIP');
  const outside = path.join(temporary, 'outside.mp4');
  await writeFile(outside, 'OUTSIDE');
  stored.shots['shot-02'] = { videoPath: outside };
  await writeFile(projectFile, JSON.stringify(stored, null, 2));
  assert.equal((await getJson(`/api/v4/projects/${projectId}/shots/shot-02/video`)).status, 404);

  const removed = await getJson(`/api/v4/projects/${projectId}`, { method: 'DELETE' });
  assert.equal(removed.body.removed, true);
  assert.equal((await getJson(`/api/v4/projects/${projectId}`)).status, 404);

  const stopped = await postJson('/api/v4/engine/stop');
  assert.equal(stopped.body.engine.running, false);

  const config = await postJson('/api/v4/engine/config', { lowVram: true });
  assert.equal(config.status, 200);
  assert.equal(config.body.engine.lowVram, true);
  const startLow = await postJson('/api/v4/engine/start', { lowVram: true });
  assert.equal(startLow.body.engine.running, true);
  assert.equal(startLow.body.engine.lowVram, true);
  await postJson('/api/v4/engine/stop');
  await postJson('/api/v4/engine/config', { lowVram: false });
});
