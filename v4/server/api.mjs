import { stat } from 'node:fs/promises';
import path from 'node:path';
import { createEngineRuntime, resolvePythonPath } from './engine-runtime.mjs';
import { createEngineSupervisor } from './engine-supervisor.mjs';
import { createModelStore, loadV4Manifest } from './model-store.mjs';
import { runFilm } from './film.mjs';
import { createProjectStore } from './project.mjs';
import { createPythonDownloader } from './python-download.mjs';
import { runKeyframeToShot, runSequence } from './scene.mjs';
import { buildFilmSpecFromScreenplay, createWriterService, normalizeSceneShots } from './screenplay.mjs';
import { createWriterRuntime } from './writer-runtime.mjs';
import { ASPECT_RATIOS, planFilm } from './story.mjs';
import { renderLtx25T2v, renderZImageTurbo } from './workflows.mjs';

/**
 * Registers the v4 API routes on the app's existing Express instance.
 * Dependency injection lets tests supply fake store/runtime/supervisor objects.
 */
export async function registerV4Routes(app, options) {
  const { dataRoot, engineRoot, python } = options;
  const manifest = options.manifest || await loadV4Manifest(options.manifestPath);
  const store = options.store || createModelStore({
    dataRoot, manifest,
    fallbackDownloader: options.fallbackDownloader || createPythonDownloader({ python: resolvePythonPath(python) }),
  });
  const runtime = options.runtime || createEngineRuntime({
    dataRoot, manifest, python,
    requirementsPath: options.requirementsPath || path.join(engineRoot, 'v4', 'engine', 'requirements.txt'),
  });
  const supervisor = options.supervisor || createEngineSupervisor({ dataRoot, runtime });
  const projects = options.projectStore || createProjectStore({ dataRoot });
  const runFilmImpl = options.runFilm || runFilm;
  const writerRuntime = options.writerRuntime || (options.writer ? null : createWriterRuntime({ dataRoot, manifest, store }));
  const writer = options.writer || createWriterService({ managedWriter: writerRuntime });
  const planOptions = (body = {}) => ({
    brief: String(body.brief || ''), title: body.title, style: body.style, aspectRatio: body.aspectRatio,
    targetSeconds: body.targetSeconds, secondsPerShot: body.secondsPerShot, seed: body.seed, takes: body.takes,
    shotCount: body.shotCount, characters: body.characters, locations: body.locations,
    continuity: body.continuity, quality: body.quality,
  });

  const jobs = new Map();
  let jobCounter = 0;
  let activeInstallJob = null;

  function startJob(kind, label, run) {
    const id = `${kind}-${++jobCounter}`;
    const job = { id, kind, label, status: 'working', stage: 'starting', percent: 0, message: '', startedAt: new Date().toISOString(), finishedAt: null, error: null, result: null };
    jobs.set(id, job);
    Promise.resolve().then(run).then((result) => {
      job.status = 'done'; job.stage = 'done'; job.percent = 100; job.finishedAt = new Date().toISOString(); job.result = result;
    }).catch((error) => {
      job.status = 'error'; job.error = error.message; job.message = error.message; job.finishedAt = new Date().toISOString();
    });
    return job;
  }

  function publicJob(job) {
    return job ? { ...job } : null;
  }

  app.get('/api/v4/state', async (_req, res) => {
    try {
      const models = await store.listPacks();
      res.json({
        models,
        runtime: await runtime.state(),
        engine: supervisor.state(),
        offline: typeof store.offlineInfo === 'function' ? store.offlineInfo() : { available: false },
        jobs: [...jobs.values()].slice(-12).map(publicJob).reverse(),
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/v4/models/:id/license', async (req, res) => {
    try {
      const accepted = await store.acceptLicense(req.params.id);
      res.json({ accepted, models: await store.listPacks() });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  app.post('/api/v4/models/:id/install', async (req, res) => {
    try {
      if (activeInstallJob && activeInstallJob.status === 'working') return res.status(409).json({ error: 'A model download is already in progress. Wait for it to finish or cancel it.' });
      await store.packState(req.params.id); // validates pack id
      const token = typeof req.body?.token === 'string' && req.body.token.trim() ? req.body.token.trim() : undefined;
      const job = startJob('model-install', `Install ${req.params.id}`, async () => {
        const installed = await store.installPack(req.params.id, {
          token,
          onProgress: (event) => {
            job.stage = event.stage || 'downloading';
            job.percent = Math.round(event.percent || 0);
            job.message = event.stage === 'downloading' ? `Downloading ${event.file || ''}`.trim() : (event.stage || '');
            job.progress = event;
          },
        });
        return { pack: installed };
      });
      activeInstallJob = job;
      res.status(202).json({ job: publicJob(job) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  app.post('/api/v4/models/:id/verify', async (req, res) => {
    try { res.json(await store.verifyPack(req.params.id)); }
    catch (error) { res.status(400).json({ error: error.message }); }
  });

  app.delete('/api/v4/models/:id', async (req, res) => {
    try {
      // Stop the bundled writer server before its files are deleted (Windows locks running exes).
      try { await writer.stop?.(); } catch { /* not running */ }
      res.json({ pack: await store.removePack(req.params.id) });
    }
    catch (error) { res.status(400).json({ error: error.message }); }
  });

  app.post('/api/v4/runtime/install', async (req, res) => {
    try {
      if (activeInstallJob && activeInstallJob.status === 'working') return res.status(409).json({ error: 'An installation job is already running.' });
      const job = startJob('runtime-install', 'Install ROCm engine runtime', async () => {
        const result = await runtime.install({
          force: Boolean(req.body?.force),
          onProgress: (event) => { job.stage = event.stage; job.percent = event.percent; job.message = event.message || ''; },
        });
        return { runtime: result };
      });
      activeInstallJob = job;
      res.status(202).json({ job: publicJob(job) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get('/api/v4/jobs/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Unknown job.' });
    res.json({ job: publicJob(job) });
  });

  app.post('/api/v4/engine/start', async (req, res) => {
    try {
      const options = typeof req.body?.lowVram === 'boolean' ? { lowVram: req.body.lowVram } : {};
      res.json({ engine: await supervisor.start(options) });
    } catch (error) { res.status(500).json({ error: error.message, engine: supervisor.state() }); }
  });

  // Low-VRAM mode (ComfyUI --lowvram) for 8-12 GB GPUs. Restarts the engine only if it is running.
  app.post('/api/v4/engine/config', async (req, res) => {
    try {
      const lowVram = Boolean(req.body?.lowVram);
      const state = supervisor.state();
      if (state.running) await supervisor.start({ lowVram });
      else supervisor.setLowVram?.(lowVram);
      res.json({ engine: supervisor.state() });
    } catch (error) { res.status(500).json({ error: error.message, engine: supervisor.state() }); }
  });

  app.post('/api/v4/engine/stop', async (_req, res) => {
    try { res.json({ engine: await supervisor.stop() }); }
    catch (error) { res.status(500).json({ error: error.message, engine: supervisor.state() }); }
  });

  app.post('/api/v4/generate/keyframe', async (req, res) => {
    try {
      if (!(await store.packInstalled('z-image-turbo'))) return res.status(400).json({ error: 'Install the z-image-turbo model pack first.' });
      const params = {
        prompt: String(req.body?.prompt || ''), width: Number(req.body?.width || 1024), height: Number(req.body?.height || 1024),
        seed: Number(req.body?.seed ?? 42), filenamePrefix: String(req.body?.filenamePrefix || 'v4/keyframe'),
      };
      const job = startJob('keyframe', 'Generate keyframe (Z-Image-Turbo)', async () => {
        await supervisor.start();
        const rendered = await renderZImageTurbo(params);
        job.stage = 'generating'; job.message = 'Generating keyframe…';
        const { promptId, record } = await supervisor.runPrompt(rendered.graph, { timeoutMs: 10 * 60 * 1000 });
        return { promptId, outputs: record.outputs, width: params.width, height: params.height };
      });
      res.status(202).json({ job: publicJob(job) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  app.post('/api/v4/generate/shot', async (req, res) => {
    try {
      if (!(await store.packInstalled('ltx-2.5'))) return res.status(400).json({ error: 'Install the ltx-2.5 model pack first.' });
      const params = {
        prompt: String(req.body?.prompt || ''), negativePrompt: req.body?.negativePrompt,
        width: Number(req.body?.width || 1280), height: Number(req.body?.height || 704), seconds: Number(req.body?.seconds || 5),
        seed: Number(req.body?.seed ?? 42), filenamePrefix: String(req.body?.filenamePrefix || 'v4/shot'),
        videoCfg: req.body?.videoCfg === undefined ? 1 : Number(req.body.videoCfg),
        audioCfg: req.body?.audioCfg === undefined ? 1 : Number(req.body.audioCfg),
      };
      const job = startJob('shot', 'Generate shot (LTX-2.5 with audio)', async () => {
        await supervisor.start();
        const rendered = await renderLtx25T2v(params);
        job.stage = 'generating'; job.message = `Generating ${rendered.frames} frames at ${rendered.outputWidth}x${rendered.outputHeight}…`;
        const started = Date.now();
        const { promptId, record } = await supervisor.runPrompt(rendered.graph, { timeoutMs: 30 * 60 * 1000 });
        return { promptId, outputs: record.outputs, width: rendered.outputWidth, height: rendered.outputHeight, frames: rendered.frames, seconds: params.seconds, generationMs: Date.now() - started };
      });
      res.status(202).json({ job: publicJob(job) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // Keyframe (Z-Image-Turbo) → image-to-video (LTX-2.5 with native audio) as one scene job.
  app.post('/api/v4/generate/scene', async (req, res) => {
    try {
      if (!(await store.packInstalled('z-image-turbo'))) return res.status(400).json({ error: 'Install the z-image-turbo model pack first.' });
      if (!(await store.packInstalled('ltx-2.5'))) return res.status(400).json({ error: 'Install the ltx-2.5 model pack first.' });
      const width = Number(req.body?.width || 1280);
      const height = Number(req.body?.height || 704);
      // Keyframes keep the shot's aspect ratio at roughly a 1024x576 pixel budget (multiple of 16).
      const scale = Math.sqrt((1024 * 576) / (width * height));
      const keyframeWidth = Math.max(256, Math.round((width * scale) / 16) * 16);
      const keyframeHeight = Math.max(256, Math.round((height * scale) / 16) * 16);
      const keyframe = {
        prompt: String(req.body?.keyframePrompt || req.body?.prompt || ''),
        width: Number(req.body?.keyframeWidth || keyframeWidth),
        height: Number(req.body?.keyframeHeight || keyframeHeight),
        seed: Number(req.body?.seed ?? 42), filenamePrefix: String(req.body?.keyframePrefix || 'v4/scene-keyframe'),
      };
      const shot = {
        prompt: String(req.body?.prompt || keyframe.prompt), negativePrompt: req.body?.negativePrompt,
        width, height, seconds: Number(req.body?.seconds || 5), seed: Number(req.body?.seed ?? 42),
        filenamePrefix: String(req.body?.shotPrefix || 'v4/scene-shot'),
        videoCfg: req.body?.videoCfg === undefined ? 1 : Number(req.body.videoCfg),
        audioCfg: req.body?.audioCfg === undefined ? 1 : Number(req.body.audioCfg),
        firstFrameStrength: req.body?.firstFrameStrength === undefined ? 0.7 : Number(req.body.firstFrameStrength),
      };
      const job = startJob('scene', 'Generate scene (keyframe → I2V shot)', async () => runKeyframeToShot({
        supervisor, store: { packInstalled: store.packInstalled }, keyframe, shot, lastFrameExtractor: options.lastFrameExtractor,
        onStage: ({ stage, message }) => { job.stage = stage; job.message = message; },
      }));
      res.status(202).json({ job: publicJob(job) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // Multi-shot sequence: shots chain via the previous shot's extracted final frame (continuity),
  // with I2V, FLF2V, T2V or continuous modes and optional multiple takes per shot.
  app.post('/api/v4/generate/sequence', async (req, res) => {
    try {
      const shots = req.body?.shots;
      if (!Array.isArray(shots) || shots.length === 0) return res.status(400).json({ error: 'A sequence needs at least one shot.' });
      if (shots.length > 60) return res.status(400).json({ error: 'A sequence can contain at most 60 shots per job.' });
      for (const shot of shots) {
        if (!shot || typeof shot !== 'object') return res.status(400).json({ error: 'Each shot must be an object.' });
        const mode = shot.mode || 'i2v';
        if (!['t2v', 'i2v', 'flf2v', 'continuous'].includes(mode)) return res.status(400).json({ error: `Unknown shot mode: ${mode}` });
      }
      if (!(await store.packInstalled('ltx-2.5'))) return res.status(400).json({ error: 'Install the ltx-2.5 model pack first.' });
      const needsZImage = shots.some((shot) => {
        const mode = shot.mode || 'i2v';
        return mode === 'i2v' || mode === 'flf2v' || (mode === 'continuous' && Boolean(shot.lastFramePrompt));
      });
      if (needsZImage && !(await store.packInstalled('z-image-turbo'))) return res.status(400).json({ error: 'Install the z-image-turbo model pack first.' });
      const width = Number(req.body?.width || 1280);
      const height = Number(req.body?.height || 704);
      const job = startJob('sequence', `Generate sequence (${shots.length} shots)`, async () => runSequence({
        supervisor, store, shots, width, height, lastFrameExtractor: options.lastFrameExtractor,
        onStage: (event) => { job.stage = event.stage; job.message = event.message || ''; if (event.shotIndex !== undefined) job.shotIndex = event.shotIndex; },
      }));
      res.status(202).json({ job: publicJob(job) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // One-call Phase 1 proof for the RX 9070 XT: keyframe model, then a video+audio shot.
  app.post('/api/v4/proof', async (req, res) => {
    try {
      if (!(await store.packInstalled('z-image-turbo'))) return res.status(400).json({ error: 'Install the z-image-turbo model pack first.' });
      if (!(await store.packInstalled('ltx-2.5'))) return res.status(400).json({ error: 'Install the ltx-2.5 model pack first.' });
      const keyframe = { prompt: String(req.body?.keyframePrompt || 'Photorealistic cinematic film still of a lighthouse on a stormy coast at dusk, rain, dramatic natural light, 35mm, detailed skin and texture'), width: 1024, height: 576, seed: Number(req.body?.seed ?? 42), filenamePrefix: 'v4/proof-keyframe' };
      const shot = { prompt: String(req.body?.shotPrompt || 'Cinematic live-action shot, the lighthouse beam sweeps through heavy rain as waves crash against the rocks, handheld camera slowly pushes in, storm wind and distant thunder'), seconds: Number(req.body?.seconds || 5), seed: Number(req.body?.seed ?? 42), filenamePrefix: 'v4/proof-shot' };
      const job = startJob('proof', 'Proof: Z-Image-Turbo keyframe + LTX-2.5 shot', async () => {
        await supervisor.start();
        const startedKeyframe = Date.now();
        const renderedKeyframe = await renderZImageTurbo(keyframe);
        job.stage = 'keyframe'; job.percent = 10; job.message = 'Generating keyframe with Z-Image-Turbo…';
        const keyframeResult = await supervisor.runPrompt(renderedKeyframe.graph, { timeoutMs: 10 * 60 * 1000 });
        const renderedShot = await renderLtx25T2v(shot);
        job.stage = 'shot'; job.percent = 35; job.message = `Generating ${renderedShot.frames}-frame LTX-2.5 shot with native audio…`;
        const shotResult = await supervisor.runPrompt(renderedShot.graph, { timeoutMs: 30 * 60 * 1000 });
        return {
          keyframe: { promptId: keyframeResult.promptId, outputs: keyframeResult.record.outputs, ms: Date.now() - startedKeyframe },
          shot: { promptId: shotResult.promptId, outputs: shotResult.record.outputs, width: renderedShot.outputWidth, height: renderedShot.outputHeight, frames: renderedShot.frames },
        };
      });
      res.status(202).json({ job: publicJob(job) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // Local writer status: detects Ollama / LM Studio / llama-server on loopback only.
  app.get('/api/v4/writer/status', async (_req, res) => {
    try { res.json({ writer: await writer.status() }); }
    catch (error) { res.status(500).json({ error: error.message }); }
  });

  // Multi-agent local script writer: brief → screenplay (beats, cast, world, scenes, critic rewrites,
  // continuity fixes) → validated FilmSpec ready for render.
  app.post('/api/v4/screenplay', async (req, res) => {
    try {
      const body = req.body || {};
      const brief = String(body.brief || '').trim();
      if (!brief) return res.status(400).json({ error: 'A story brief is required to write a screenplay.' });
      const status = await writer.status();
      if (!status?.available) return res.status(400).json({ error: status?.reason || 'No local writer model is available.' });
      const params = {
        brief, title: body.title, style: body.style, genre: body.genre,
        targetSeconds: Number(body.targetSeconds || 20), secondsPerShot: Number(body.secondsPerShot || 5),
        shotCount: body.shotCount === undefined || body.shotCount === null || body.shotCount === '' ? null : Number(body.shotCount),
        aspectRatio: body.aspectRatio, continuity: body.continuity, quality: body.quality,
        takes: body.takes === undefined ? 1 : Number(body.takes), seed: body.seed === undefined ? 42 : Number(body.seed),
        sceneShots: body.sceneShots === undefined ? 1 : body.sceneShots,
        characters: body.characters, locations: body.locations,
        critiqueRounds: body.critiqueRounds === undefined ? 1 : Number(body.critiqueRounds),
      };
      const job = startJob('screenplay', 'Write screenplay (local writer agents)', async () => writer.generate({
        ...params,
        onStage: (event) => {
          job.stage = event.stage || job.stage;
          job.percent = Math.max(0, Math.min(100, Math.round(event.percent ?? job.percent ?? 0)));
          job.message = event.message || '';
          if (event.sceneIndex !== undefined) job.sceneIndex = event.sceneIndex;
          if (event.sceneTotal !== undefined) job.sceneTotal = event.sceneTotal;
        },
      }));
      res.status(202).json({ job: publicJob(job) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // Rebuild a shot list from an existing screenplay (quality / continuity / aspect / sceneShots
  // changes) without calling the writer model again.
  app.post('/api/v4/screenplay/spec', async (req, res) => {
    try {
      const body = req.body || {};
      const screenplay = body.screenplay;
      if (!screenplay || screenplay.schema !== 'content-engine/v4-screenplay' || !Array.isArray(screenplay.scenes)) {
        return res.status(400).json({ error: 'A content-engine/v4-screenplay object is required.' });
      }
      const title = String(body.title || '').trim();
      const aspectRatio = ASPECT_RATIOS?.[body.aspectRatio] ? body.aspectRatio : undefined;
      const source = {
        ...screenplay,
        ...(title ? { title } : {}),
        ...(aspectRatio ? { aspectRatio } : {}),
      };
      let targetShots = body.targetShots === undefined ? undefined : Number(body.targetShots);
      const sceneShots = body.sceneShots === undefined ? undefined : body.sceneShots;
      if (targetShots === undefined && sceneShots !== undefined) {
        const mode = normalizeSceneShots(sceneShots);
        // Explicit fixed counts mean "N shots per scene"; auto keeps the screenplay's planned budget.
        if (mode !== 'auto') targetShots = screenplay.scenes.length * mode;
      }
      const spec = buildFilmSpecFromScreenplay(source, {
        continuity: body.continuity || 'mixed',
        quality: body.quality || 'standard',
        takes: body.takes === undefined ? 1 : Number(body.takes),
        seed: body.seed === undefined ? 42 : Number(body.seed),
        aspectRatio: aspectRatio || screenplay.aspectRatio || '16:9',
        sceneShots,
        targetShots,
      });
      res.json({ spec });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // Story planner: brief → validated FilmSpec (deterministic local planner; LLM hook optional).
  app.post('/api/v4/story/plan', async (req, res) => {
    try {
      const body = req.body || {};
      const planned = await planFilm(planOptions(body));
      res.json({ spec: planned });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get('/api/v4/projects', async (_req, res) => {
    try { res.json({ projects: await projects.listProjects() }); }
    catch (error) { res.status(500).json({ error: error.message }); }
  });

  // Create a project from an explicit FilmSpec or a brief (planned deterministically).
  app.post('/api/v4/projects', async (req, res) => {
    try {
      const body = req.body || {};
      const spec = body.spec || await planFilm(planOptions(body));
      const project = await projects.createProject(spec, { id: body.id || null });
      res.status(201).json({ project });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get('/api/v4/projects/:id', async (req, res) => {
    try { res.json({ project: await projects.getProject(req.params.id) }); }
    catch (error) { res.status(error.message.includes('was not found') ? 404 : 400).json({ error: error.message }); }
  });

  app.delete('/api/v4/projects/:id', async (req, res) => {
    try { await projects.getProject(req.params.id); await projects.removeProject(req.params.id); res.json({ removed: true, id: req.params.id }); }
    catch (error) { res.status(error.message.includes('was not found') ? 404 : 400).json({ error: error.message }); }
  });

  // Delivery files (web MP4, ProRes master, audio, captions, poster, manifest) for the Films UI.
  const deliveryFiles = new Set(['web.mp4', 'master.mov', 'mixed-audio.wav', 'captions.srt', 'captions.vtt', 'captions.ass', 'poster.jpg', 'delivery-manifest.json', 'SHA256SUMS.txt']);
  app.get('/api/v4/projects/:id/delivery/:name', async (req, res) => {
    try {
      const project = await projects.getProject(req.params.id);
      const name = String(req.params.name || '');
      if (!deliveryFiles.has(name)) return res.status(404).json({ error: 'Unknown delivery file.' });
      const file = path.join(projects.paths(project.id).deliveryDir, name);
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) return res.status(404).json({ error: 'This delivery file has not been generated yet.' });
      res.sendFile(file);
    } catch (error) {
      res.status(error.message.includes('was not found') ? 404 : 400).json({ error: error.message });
    }
  });

  // Rendered shot clip preview (inside the project folder only).
  app.get('/api/v4/projects/:id/shots/:shotId/video', async (req, res) => {
    try {
      const project = await projects.getProject(req.params.id);
      const paths = projects.paths(project.id);
      const shot = project.shots?.[req.params.shotId];
      const file = shot?.videoPath ? path.resolve(shot.videoPath) : null;
      const info = file && file.startsWith(`${path.resolve(paths.root)}${path.sep}`) ? await stat(file).catch(() => null) : null;
      if (!info?.isFile()) return res.status(404).json({ error: 'Shot clip has not been rendered yet.' });
      res.sendFile(file);
    } catch (error) {
      res.status(error.message.includes('was not found') ? 404 : 400).json({ error: error.message });
    }
  });

  // Full Phase 2 film pipeline: brief/spec/project → shots, score, narration, mix, web + ProRes masters.
  app.post('/api/v4/film', async (req, res) => {
    try {
      const body = req.body || {};
      if (!body.projectId && !body.spec && !String(body.brief || '').trim()) return res.status(400).json({ error: 'Provide a brief, a spec, or an existing projectId.' });
      if (body.projectId) await projects.getProject(String(body.projectId));
      if (!(await store.packInstalled('ltx-2.5'))) return res.status(400).json({ error: 'Install the ltx-2.5 model pack first.' });
      let spec = body.spec || (body.projectId ? null : await planFilm(planOptions(body)));
      let projectId = body.projectId ? String(body.projectId) : null;
      if (!projectId && spec && body.screenplay && body.screenplay.schema === 'content-engine/v4-screenplay') {
        // Keep the generated screenplay with the project that renders it.
        const created = await projects.createProject(spec, { id: body.id || null });
        await projects.saveProject(created.id, { ...created, screenplay: body.screenplay });
        projectId = created.id;
        spec = null;
      }
      // The script writer runs on the GPU too; release its VRAM before rendering shots.
      try { await writer.stop?.(); } catch { /* writer may not be running */ }
      const job = startJob('film', body.resume ? 'Resume film render' : 'Generate film (shots → score → narration → mix → delivery)', async () => runFilmImpl({
        supervisor, store, dataRoot, projectStore: projects,
        projectId, spec, options: body.options || {},
        resume: Boolean(body.resume),
        lastFrameExtractor: options.lastFrameExtractor, synthesizeNarrationImpl: options.synthesizeNarrationImpl,
        onStage: (event) => { job.stage = event.stage; job.message = event.message || ''; job.percent = event.percent ?? job.percent; if (event.shotIndex !== undefined) job.shotIndex = event.shotIndex; },
      }));
      res.status(202).json({ job: publicJob(job) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  return { store, runtime, supervisor, jobs, projects, writer };
}
