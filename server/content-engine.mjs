import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import { registerAutopilot } from './autopilot.mjs';
import path from 'node:path';
import { loadStudioSelection } from './studio.mjs';
import { createLocalComfyManager } from './local-comfy.mjs';
import { createLocalComfyInstaller } from './local-comfy-installer.mjs';
import { checkLtx25HuggingFaceAccess, createLocalVideoInstaller, LTX_MODEL_LABEL, workflowGuidance } from './local-video-installer.mjs';
import { createLocalOllamaInstaller, createLocalOllamaManager, OLLAMA_ENDPOINT, OLLAMA_MODEL, OLLAMA_ORIGIN } from './local-ollama.mjs';
import { createLocalKokoroInstaller, createLocalKokoroManager, KOKORO_ORIGIN } from './local-kokoro.mjs';
import { createOperations, sanitizeOperationalValue } from './operations.mjs';

const AGENTS = [
  { id: 'showrunner', name: 'Showrunner', role: 'Concept, audience and creative strategy' },
  { id: 'screenwriter', name: 'Screenwriter', role: 'Narrative, script and post copy' },
  { id: 'visual-director', name: 'Visual Director', role: 'Shot design, cinematography and motion' },
  { id: 'sound-designer', name: 'Sound Designer', role: 'Score, sonic identity and mix direction' },
  { id: 'executive-producer', name: 'Executive Producer', role: 'Quality control and delivery package' },
];

// Local-only product surface: the only configurable service endpoints are the
// loopback model services on this machine. There are no remote AI providers,
// API keys, or cloud credentials anywhere in this configuration.
const PROVIDER_DEFAULTS = {
  CONTENT_MACHINE_LLM_BASE_URL: '',
  CONTENT_MACHINE_LLM_MODEL: '',
  CONTENT_ENGINE_COMFY_BASE_URL: 'http://127.0.0.1:8188',
  CONTENT_ENGINE_COMFY_CHECKPOINT: '',
  CONTENT_ENGINE_COMFY_DEVICE: 'directml',
  CONTENT_ENGINE_LOCAL_SERVICES_ROOT: '',
  CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
  CONTENT_ENGINE_LOCAL_VOICE_NAME: 'en_US-lessac-medium',
};
const PROVIDER_SETTING_KEYS = Object.keys(PROVIDER_DEFAULTS);

function isLoopbackUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return ['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '::1'].includes(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

// Real path-shape sanity check for folder-path settings like CONTENT_ENGINE_LOCAL_SERVICES_ROOT.
// A real single folder path (Windows, UNC, or POSIX-style) can only ever contain ONE drive-root
// token ("X:\") at the very start, and never CLI-style "--flag" tokens. Everything else observed
// in the wild (multiple "C:\..." roots mashed together with "--flag value" argument text, e.g. a
// whole command line accidentally pasted/program-mangled into one setting) is not a real folder
// and once caused a real ENOENT/mkdir crash deep in model installation. Keep this in sync with
// the mirrored copy in src/ProviderStudio.jsx (kept inline there rather than a shared module to
// avoid over-engineering a cross-bundle dependency just for one small sanity check).
function looksLikeSingleFolderPath(value) {
  const text = String(value ?? '');
  if (!text.trim() || text.length > 320) return false;
  if (/[\r\n\0\t]/.test(text)) return false;
  let roots = 0;
  let firstRootAtStart = false;
  const pattern = /[A-Za-z]:[\\/]/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    roots += 1;
    if (roots === 1 && match.index === 0) firstRootAtStart = true;
  }
  if (roots > 1) return false;
  if (roots === 1 && !firstRootAtStart) return false;
  return !/\s--/.test(text);
}

function parseEnvironment(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.trimStart().startsWith('#') || !line.includes('=')) continue;
    const index = line.indexOf('=');
    values[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return values;
}

async function loadProviderConfiguration(engineRoot, dataRoot) {
  let stored = {};
  for (const [index, configuration] of [path.join(engineRoot, '.env'), path.join(dataRoot, 'provider.env')].entries()) {
    try {
      const values = parseEnvironment(await readFile(configuration, 'utf8'));
      for (const [key, value] of Object.entries(values)) {
        // Defensive path-shape guard: a folder-path setting can only be one real directory, never
        // a mush of multiple drive-roots or a command line pasted in by mistake (that has already
        // caused a real ENOENT/mkdir failure deep in model installation once). Ignoring a bad
        // value here and re-resolving to the true default is better than crashing an install later.
        if (key === 'CONTENT_ENGINE_LOCAL_SERVICES_ROOT' && typeof value === 'string' && value.trim() !== '' && !looksLikeSingleFolderPath(value)) {
          console.warn(`Ignoring ${key} from ${configuration}: value is not a single real folder path. Falling back to the default install location.`);
          continue;
        }
        // Workspace settings take precedence, including an intentionally cleared key.
        if (index === 1 || !(key in process.env)) process.env[key] = value;
      }
      if (index === 1) stored = values;
    } catch { /* Provider configuration is optional. */ }
  }
  return stored;
}

export async function registerContentEngine(app, context) {
  const { dataRoot, engineRoot, python } = context;
  const projectsRoot = path.join(dataRoot, 'content_engine', 'projects');
  const operations = createOperations({ dataRoot });
  // Fire-and-forget work must never crash the desktop app as an unhandledRejection.
  // The work starts synchronously (queue slots register immediately); only the
  // rejection is absorbed and logged.
  function runSafely(fn, details = {}) {
    const record = (error) => operations.log('error', 'background-operation-failed', { ...details, error: error?.message || String(error) });
    try {
      Promise.resolve(fn()).catch(record);
    } catch (error) {
      record(error);
    }
  }

  // Multi-GB masters must never be read whole into the heap just to hash them.
  function hashFile(target) {
    return new Promise((resolve, reject) => {
      const hash = createHash('sha256');
      const stream = createReadStream(target);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('error', reject);
      stream.on('end', () => resolve(hash.digest('hex')));
    });
  }

  // Ollama keeps LLMs resident in VRAM and a fully loaded writer can OOM a 16 GB card
  // before ComfyUI diffusion starts. Request a best-effort unload; failures are logged
  // and swallowed so a missing service can never block rendering. Kokoro exposes no
  // unload control, so it is skipped here.
  async function requestGpuMemoryRelease(reason) {
    const outcome = { reason, ollama: 'skipped', kokoro: 'no unload control; skipped' };
    try {
      const loaded = new Set();
      let listed = false;
      try {
        const response = await fetch(`${OLLAMA_ORIGIN}/api/ps`, { signal: AbortSignal.timeout(5000) });
        if (response.ok) {
          listed = true;
          for (const entry of (await response.json()).models || []) {
            const model = entry.model || entry.name;
            if (model) loaded.add(model);
          }
        }
      } catch { /* Fall back to the configured model below. */ }
      if (!listed && !loaded.size) loaded.add(process.env.CONTENT_MACHINE_LLM_MODEL || OLLAMA_MODEL);
      const unloaded = [];
      for (const model of loaded) {
        const response = await fetch(`${OLLAMA_ORIGIN}/api/generate`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, keep_alive: 0 }),
          signal: AbortSignal.timeout(15000),
        });
        // The unload reply is a tiny done record; drain it so the socket closes cleanly.
        await response.text().catch(() => {});
        if (response.ok) unloaded.push(model);
      }
      outcome.ollama = unloaded.length ? `unload requested for ${unloaded.join(', ')}` : 'no model resident';
    } catch (error) {
      outcome.ollama = `unload failed: ${error?.message || error}`;
    }
    await operations.log('info', 'gpu-memory-release', outcome);
    return outcome;
  }
  await operations.log('info', 'engine-starting', { engineRoot, dataRoot });
  await mkdir(projectsRoot, { recursive: true });
  let storedProviderSettings = await loadProviderConfiguration(engineRoot, dataRoot);
  const localComfy = createLocalComfyManager({ engineRoot, dataRoot });
  await localComfy.initialize();
  const localOllama = createLocalOllamaManager({ engineRoot, dataRoot });
  const localKokoro = createLocalKokoroManager({ engineRoot, dataRoot });
  function configureLocalOllama() {
    process.env.CONTENT_MACHINE_LLM_BASE_URL = OLLAMA_ENDPOINT;
    process.env.CONTENT_MACHINE_LLM_MODEL = OLLAMA_MODEL;
    process.env.CONTENT_MACHINE_LLM_TIMEOUT = '240';
  }
  function configureLocalKokoro() {
    process.env.CONTENT_ENGINE_LOCAL_VOICE_BASE_URL = KOKORO_ORIGIN;
    process.env.CONTENT_ENGINE_LOCAL_VOICE_NAME = 'af_sarah';
    process.env.CONTENT_ENGINE_LOCAL_VOICE_TIMEOUT = '240';
  }
  await Promise.all([localOllama.initialize(), localKokoro.initialize()]);
  // An explicitly cleared setting disables that service; anything else is
  // auto-detected from the managed or external loopback services on this machine,
  // so no endpoint ever needs to be configured by hand.
  const normalizeEndpoint = (value) => String(value ?? '').replace(/\/+$/, '');
  const llmEndpoint = process.env.CONTENT_MACHINE_LLM_BASE_URL;
  if (localOllama.state().modelInstalled && llmEndpoint !== '' && (llmEndpoint === undefined || normalizeEndpoint(llmEndpoint) === OLLAMA_ENDPOINT || !isLoopbackUrl(llmEndpoint))) configureLocalOllama();
  const voiceEndpoint = process.env.CONTENT_ENGINE_LOCAL_VOICE_BASE_URL;
  if (localKokoro.state().installation.available && voiceEndpoint !== '' && (voiceEndpoint === undefined || normalizeEndpoint(voiceEndpoint) === KOKORO_ORIGIN || !isLoopbackUrl(voiceEndpoint))) configureLocalKokoro();
  const discoveredVideoWorkflow = path.join(dataRoot, 'comfy-video-workflow.json');
  if (existsSync(discoveredVideoWorkflow)) process.env.CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW = discoveredVideoWorkflow;
  const localComfyInstaller = createLocalComfyInstaller({
    dataRoot, python,
    beforeInstall: () => localComfy.stop(),
    onInstalled: async ({ checkpoint }) => {
      process.env.CONTENT_ENGINE_COMFY_DEVICE = 'directml';
      process.env.CONTENT_ENGINE_COMFY_BASE_URL = 'http://127.0.0.1:8188';
      process.env.CONTENT_ENGINE_COMFY_CHECKPOINT = checkpoint;
      await localComfy.initialize();
    },
  });
  const localVideoInstaller = createLocalVideoInstaller({
    dataRoot, engineRoot,
    getRuntimeRoot: () => localComfy.state().installations.directml,
    beforeInstall: () => localComfy.stop(),
    onInstalled: async ({ workflowPath, videoModel }) => {
      if (videoModel === 'wan22') return localComfy.initialize();
      process.env.CONTENT_ENGINE_COMFY_DEVICE = 'directml';
      process.env.CONTENT_ENGINE_COMFY_BASE_URL = 'http://127.0.0.1:8188';
      // LTX-2.3/LTX-2.5 have no bundled workflow: keep the operator's own exported workflow (or
      // leave the slot empty for their actionable setup error) instead of saving a null path.
      if (workflowPath) process.env.CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW = workflowPath;
      await localComfy.initialize();
    },
  });
  const localOllamaInstaller = createLocalOllamaInstaller({
    dataRoot, python, manager: localOllama,
    beforeInstall: () => localOllama.stop(),
    onInstalled: async () => { configureLocalOllama(); await localOllama.initialize(); },
  });
  const localKokoroInstaller = createLocalKokoroInstaller({
    dataRoot, engineRoot, python, manager: localKokoro,
    beforeInstall: () => localKokoro.stop(),
    onInstalled: async () => { configureLocalKokoro(); await localKokoro.initialize(); },
  });
  const localInstallers = {
    'local-comfy': localComfyInstaller,
    'local-video': localVideoInstaller,
    'local-ollama': localOllamaInstaller,
    'local-kokoro': localKokoroInstaller,
  };
  const anyInstallerActive = () => Object.values(localInstallers).some((installer) => installer.state().active);
  const anotherInstallerActive = (selected) => Object.entries(localInstallers).some(([kind, installer]) => kind !== selected && installer.state().active);
  const activeJobs = new Map();
  const activeJobSpecs = new Map();
  const pendingJobs = [];
  // Synchronous reservation set: double clicks must not enqueue two renders of one project.
  const startingProjects = new Set();
  const requestedConcurrency = Number(process.env.CONTENT_ENGINE_MAX_CONCURRENCY || 1);
  // A garbage value must not become NaN: activeJobs.size < NaN is always false and silently deadlocks the queue.
  const maxConcurrency = Number.isFinite(requestedConcurrency) && requestedConcurrency >= 1 && requestedConcurrency <= 4 ? Math.trunc(requestedConcurrency) : 1;
  const requestedVersionRetention = Number(process.env.CONTENT_ENGINE_VERSION_RETENTION || 20);
  const versionRetention = Number.isInteger(requestedVersionRetention) && requestedVersionRetention >= 1 && requestedVersionRetention <= 100 ? requestedVersionRetention : 20;
  const usesComfy = (spec = {}) => (spec.useAiImages && spec.imageProvider === 'comfy') || (spec.videoMode === 'ai-video' && spec.videoProvider === 'comfy');

  async function saveProject(project) {
    project.updatedAt = new Date().toISOString();
    const target = path.join(projectsRoot, project.id, 'project.json');
    // Unique per call so concurrent saves never rename each other's temporary file.
    const temporary = path.join(projectsRoot, project.id, `project-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
    await writeFile(temporary, JSON.stringify(project, null, 2));
    const deadline = Date.now() + 5000;
    for (let attempt = 0; ; attempt += 1) {
      try { await rename(temporary, target); break; }
      catch (error) {
        if (!['EPERM', 'EACCES', 'ENOENT', 'EEXIST'].includes(error.code) || Date.now() >= deadline) {
          await rm(temporary, { force: true }).catch(() => {});
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(250, 50 * (attempt + 1))));
      }
    }
  }

  async function invalidateStudioApproval(project) {
    // Every content mutation uses one scrub path. Clearing only project.json used to
    // leave downloadable package/provenance files claiming an approval that no longer exists.
    const root = path.join(projectsRoot, project.id);
    project.studioApproval = null;
    if (project.package) delete project.package.studioRelease;
    await rm(path.join(root, 'studio-release.json'), { force: true });
    if (project.package) await writeFile(path.join(root, 'package.json'), JSON.stringify(project.package, null, 2));
    const provenancePath = path.join(root, 'provenance.json');
    if (existsSync(provenancePath)) {
      try {
        const provenance = JSON.parse(await readFile(provenancePath, 'utf8'));
        provenance.humanApproval = null;
        provenance.approvalNotice = 'No human release approval is recorded. Review and approve the current production again before final delivery.';
        await writeFile(provenancePath, JSON.stringify(provenance, null, 2));
      } catch (error) {
        throw new Error(`Could not invalidate the previous release provenance: ${error.message}`);
      }
    }
  }

  async function readProject(id) {
    if (!/^[a-f0-9-]{36}$/.test(id)) return null;
    try {
      const project = JSON.parse(await readFile(path.join(projectsRoot, id, 'project.json'), 'utf8'));
      // Legacy cloud provider values from older projects resolve to local ComfyUI so
      // they keep opening and rendering without any provider configuration.
      if (project.spec && project.spec.imageProvider === 'openai') project.spec.imageProvider = 'comfy';
      if (project.spec && project.spec.videoProvider === 'runway') project.spec.videoProvider = 'comfy';
      try { project.progress = JSON.parse(await readFile(path.join(projectsRoot, id, 'progress.json'), 'utf8')); } catch { /* Progress appears as the first agent starts. */ }
      return project;
    } catch (error) {
      if (error instanceof SyntaxError) {
        // A corrupt project.json must not look like a missing one, or the production
        // becomes an un-deletable ghost. Routes surface this as a clear 500.
        const corrupt = new Error('project.json is corrupt. Delete this production or restore a backup.');
        corrupt.name = 'CorruptProjectError';
        throw corrupt;
      }
      return null;
    }
  }

  function shotReviewSummary(project) {
    const total = Array.isArray(project.package?.shots) ? project.package.shots.length : 0;
    let accepted = 0;
    let rejected = 0;
    for (let number = 1; number <= total; number += 1) {
      const status = project.shotReviews?.[number]?.status || 'unreviewed';
      if (status === 'accepted') accepted += 1;
      if (status === 'rejected') rejected += 1;
    }
    return { total, accepted, rejected, unreviewed: total - accepted - rejected, ready: total > 0 && accepted === total };
  }

  async function assertApprovedShotReviews(project) {
    const root = path.join(projectsRoot, project.id);
    const total = Array.isArray(project.package?.shots) ? project.package.shots.length : 0;
    const unreviewed = [];
    const rejected = [];
    for (let number = 1; number <= total; number += 1) {
      const review = project.shotReviews?.[number];
      if (review?.status === 'rejected') rejected.push(number);
      else if (review?.status !== 'accepted') unreviewed.push(number);
    }
    if (unreviewed.length || rejected.length || !total) {
      const details = [
        unreviewed.length ? `unreviewed: ${unreviewed.join(', ')}` : '',
        rejected.length ? `rejected: ${rejected.join(', ')}` : '',
      ].filter(Boolean).join('; ');
      throw new Error(`Every shot must be reviewed and accepted before picture release. ${details || 'No completed shots were found'}.`);
    }
    for (let number = 1; number <= total; number += 1) {
      const review = project.shotReviews[number];
      const base = `shot-${String(number).padStart(2, '0')}.mp4`;
      const branded = await hashFile(path.join(root, 'clips', base));
      const clean = await hashFile(path.join(root, 'clips', 'clean', base));
      if (branded !== review.clipSha256 || clean !== review.cleanClipSha256) {
        throw new Error(`Shot ${number} changed after it was accepted. Review and accept the current clip again before release.`);
      }
    }
  }

  function publicProject(project) {
    const complete = project.status === 'completed';
    return {
      id: project.id,
      status: project.status,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      spec: project.spec,
      error: project.error || null,
      queueState: project.queueState || null,
      operation: project.operation || null,
      progress: project.progress || null,
      package: project.package || null,
      media: project.media || null,
      declarations: project.declarations || { intendedUse: 'Unspecified — review before distribution', aiDisclosure: 'ai-assisted', assetTalentConsent: false, rightsReviewStatus: 'pending' },
      studioApproval: project.studioApproval || null,
      shotReviews: project.shotReviews || {},
      reviewSummary: shotReviewSummary(project),
      videoUrl: complete ? `/api/content-projects/${project.id}/video` : null,
      smoothUrl: complete && project.media?.smoothPlayback ? `/api/content-projects/${project.id}/smooth` : null,
      posterUrl: complete ? `/api/content-projects/${project.id}/poster` : null,
      downloadUrl: complete ? `/api/content-projects/${project.id}/download` : null,
      cleanMasterUrl: complete ? `/api/content-projects/${project.id}/clean-master` : null,
      deliveryUrl: complete && project.media?.delivery ? `/api/content-projects/${project.id}/delivery-video` : null,
      deliveryZipUrl: complete && project.media?.delivery ? `/api/content-projects/${project.id}/delivery-zip` : null,
      backupUrl: complete ? `/api/content-projects/${project.id}/backup` : null,
      packageUrl: complete ? `/api/content-projects/${project.id}/package` : null,
      captionsUrl: complete ? `/api/content-projects/${project.id}/captions` : null,
    };
  }

  async function computeShotsProgress(project) {
    const root = path.join(projectsRoot, project.id);
    const readMarkers = async (folder) => {
      const numbers = new Set();
      try {
        for (const name of await readdir(path.join(root, folder))) {
          const match = /^shot-(\d+)\.complete\.json$/.exec(name);
          if (match) numbers.add(Number(match[1]));
        }
      } catch { /* Clips appear once the render reaches the animation stage. */ }
      return numbers;
    };
    const [complete, cleanComplete] = await Promise.all([readMarkers('clips'), readMarkers(path.join('clips', 'clean'))]);
    let count = Number.isInteger(project.progress?.shotCount) ? project.progress.shotCount : 0;
    if (Array.isArray(project.package?.shots)) count = Math.max(count, project.package.shots.length);
    for (const number of [...complete, ...cleanComplete, ...(project.operation?.shotNumbers || [])]) {
      if (Number.isInteger(number)) count = Math.max(count, number);
    }
    const current = project.status === 'running' && Number.isInteger(project.progress?.currentShot) ? project.progress.currentShot : null;
    const shots = [];
    for (let number = 1; number <= count; number += 1) {
      const base = `shot-${String(number).padStart(2, '0')}`;
      const done = complete.has(number);
      const cleanDone = cleanComplete.has(number);
      shots.push({
        number,
        status: done ? 'complete' : number === current ? 'running' : 'pending',
        clip: done && existsSync(path.join(root, 'clips', `${base}.mp4`)) ? `clips/${base}.mp4` : null,
        cleanClip: cleanDone && existsSync(path.join(root, 'clips', 'clean', `${base}.mp4`)) ? `clips/clean/${base}.mp4` : null,
      });
    }
    return shots;
  }

  function resetShotReviews(project, numbers) {
    project.shotReviews = { ...(project.shotReviews || {}) };
    for (const number of numbers) {
      const previous = project.shotReviews[number] || {};
      project.shotReviews[number] = {
        ...previous, status: 'unreviewed', reviewedAt: null,
        clipSha256: null, cleanClipSha256: null,
      };
    }
  }

  // Shared by the enqueue preflight and the re-check right before the renderer spawns.
  async function assertWorkspaceFree(project) {
    const filesystem = await statfs(projectsRoot);
    const free = filesystem.bavail * filesystem.bsize;
    const bytesPerSecond = project.spec.quality === 'draft' ? 4 * 1024 ** 2 : 12 * 1024 ** 2;
    const required = Math.max(1024 ** 3, 512 * 1024 ** 2 + project.spec.duration * bytesPerSecond);
    if (!Number.isSafeInteger(required) || free < required) throw new Error(`This production needs an estimated ${Math.ceil(required / 1024 ** 3)} GB of free workspace; ${Math.floor(free / 1024 ** 3)} GB is available. Free space or choose a shorter production. This conservative allowance covers frames, checkpoints, audio, and both masters.`);
  }

  async function startProject(project, phase = 'auto', shotNumbers = [], resume = false, takeSelection = null) {
    if (activeJobs.has(project.id) || startingProjects.has(project.id) || pendingJobs.some((job) => job.project.id === project.id)) return;
    // Reserve synchronously before any await: two rapid approve/retry clicks can
    // otherwise both pass the guard above and enqueue two renders of one project.
    startingProjects.add(project.id);
    try {
      try {
        await assertWorkspaceFree(project);
      } catch (error) {
        project.status = 'failed';
        project.error = error.message;
        await saveProject(project);
        return;
      }
      project.operation = { phase, shotNumbers, ...(takeSelection ? { takeSelection } : {}) };
      if (phase === 'render' && !resume) {
        const affected = shotNumbers.length ? shotNumbers : (project.package?.shots || []).map((shot) => shot.number);
        resetShotReviews(project, affected);
      }
      if (['render', 'audio', 'finish'].includes(phase)) await invalidateStudioApproval(project);
      project.status = 'running';
      project.queueState = 'queued';
      project.progress = { stage: 'queue', percent: 0, message: pendingJobs.length ? `Queued behind ${pendingJobs.length} production${pendingJobs.length === 1 ? '' : 's'}` : 'Preparing production…' };
      pendingJobs.push({ project, phase, shotNumbers, resume, takeSelection });
      await saveProject(project);
      pumpQueue();
    } finally {
      startingProjects.delete(project.id);
    }
  }

  function pumpQueue() {
    while (activeJobs.size < maxConcurrency && pendingJobs.length) {
      const nextUsesComfy = usesComfy(pendingJobs[0].project.spec);
      const comfyActive = [...activeJobSpecs.values()].some(usesComfy);
      if (activeJobs.size && (nextUsesComfy || comfyActive)) break;
      const job = pendingJobs.shift();
      runSafely(async () => {
        try { await runJob(job); }
        catch (error) {
          // A job that dies before its close handler exists must not strand the queue.
          activeJobs.delete(job.project.id);
          activeJobSpecs.delete(job.project.id);
          pumpQueue();
          throw error;
        }
      }, { productionId: job.project.id, phase: job.phase });
    }
  }

  async function ensureProjectRuntime(project) {
    const spec = project.spec || {};
    const audio = project.package?.audio || {};
    const usesOllama = (process.env.CONTENT_MACHINE_LLM_BASE_URL || '').replace(/\/+$/, '') === OLLAMA_ENDPOINT;
    const usesKokoro = ['ai', 'local'].includes(audio.narrationMode)
      && (process.env.CONTENT_ENGINE_LOCAL_VOICE_BASE_URL || '').replace(/\/+$/, '') === KOKORO_ORIGIN;
    if (usesOllama) {
      project.progress = { stage: 'starting', percent: 1, message: 'Starting local Ollama writing and waiting for Qwen3…' };
      await saveProject(project);
      await localOllama.start();
    }
    if (usesKokoro) {
      project.progress = { stage: 'starting', percent: 1, message: 'Starting local Kokoro neural narration…' };
      await saveProject(project);
      await localKokoro.start();
    }
    if (!usesComfy(spec)) return;
    const endpoint = (process.env.CONTENT_ENGINE_COMFY_BASE_URL ?? PROVIDER_DEFAULTS.CONTENT_ENGINE_COMFY_BASE_URL).replace(/\/+$/, '');
    if (endpoint !== localComfy.state().endpoint) return;
    project.progress = { stage: 'starting', percent: 1, message: `Starting local ComfyUI${spec.videoModel === 'wan22' ? ' with Wan 2.2 on CUDA' : spec.videoModel === 'ltx13b' ? ' with the 13B FP32 profile' : ''}…` };
    await saveProject(project);
    // LTX-2.3/LTX-2.5 need no launch profile of their own (their managed launch uses the default
    // LTX flags), and the local launcher only recognizes auto/ltx2b/ltx13b/wan22.
    await localComfy.start(undefined, ['ltx23', 'ltx25'].includes(spec.videoModel) ? 'auto' : spec.videoModel);
  }

  async function runJob({ project, phase, shotNumbers, resume, takeSelection }) {
    const projectDir = path.join(projectsRoot, project.id);
    activeJobs.set(project.id, null);
    activeJobSpecs.set(project.id, project.spec || {});
    await operations.log('info', 'production-started', { productionId: project.id, phase, resume, shotNumbers });
    project.queueState = 'active';
    project.progress = { stage: 'starting', percent: 1, message: resume ? 'Resuming from saved checkpoints…' : 'Starting production…' };
    await saveProject(project);
    try {
      await ensureProjectRuntime(project);
      const latest = await readProject(project.id);
      if (latest?.status === 'cancelled') {
        activeJobs.delete(project.id);
      activeJobSpecs.delete(project.id);
        pumpQueue();
        return;
      }
    } catch (error) {
      activeJobs.delete(project.id);
      activeJobSpecs.delete(project.id);
      project.status = 'failed';
      project.queueState = null;
      project.error = `Local AI startup failed: ${error.message}`;
      await saveProject(project);
      pumpQueue();
      return;
    }
    const args = [path.join(engineRoot, 'content_engine_runner.py'), projectDir, `--${phase}`];
    if (shotNumbers.length) args.push('--shots', shotNumbers.join(','));
    if (takeSelection) args.push('--select-take', `${takeSelection.shotNumber}:${takeSelection.takeNumber}`);
    if (resume) args.push('--resume');
    // The disk can fill while the production waits in the queue: re-check with the same
    // estimate right before the renderer spawns and fail fast instead of dying mid-render.
    try {
      await assertWorkspaceFree(project);
    } catch (error) {
      activeJobs.delete(project.id);
      activeJobSpecs.delete(project.id);
      project.status = 'failed';
      project.queueState = null;
      project.error = error.message;
      await saveProject(project);
      pumpQueue();
      return;
    }
    // A resident Ollama LLM can OOM a 16 GB card before ComfyUI diffusion starts. The
    // unload is best-effort and never blocks rendering when the service is absent.
    const spec = project.spec || {};
    if (spec.videoMode === 'ai-video' && spec.videoProvider === 'comfy' && ['ltx2b', 'ltx13b', 'wan22', 'ltx23', 'ltx25'].includes(spec.videoModel)) {
      await requestGpuMemoryRelease(`production ${project.id} ${phase}`);
    }
    const child = spawn(python, args, { cwd: engineRoot, windowsHide: true });
    activeJobs.set(project.id, child);
    let stderr = '';
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout = `${stdout}${chunk}`.slice(-6000); });
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-6000); });
    child.on('error', (error) => { stderr = `${stderr}\n${error.message}`; });
    async function finishProduction(code) {
      activeJobs.delete(project.id);
      activeJobSpecs.delete(project.id);
      try {
        await writeFile(path.join(projectDir, 'render.log'), `${stdout}\n${stderr}`);
        const latest = await readProject(project.id);
        if (latest?.status === 'cancelled') {
          pumpQueue();
          return;
        }
        const result = JSON.parse(await readFile(path.join(projectDir, 'result.json'), 'utf8'));
        if (code === 0 && project.spec.autonomous && result.package?.spec) project.spec = result.package.spec;
        if (code === 0 && result.status === 'awaiting-approval') {
          project.status = 'awaiting-approval';
          project.package = result.package;
          project.error = null;
        } else if (code === 0 && result.status === 'completed' && existsSync(path.join(projectDir, 'master.mp4'))) {
          project.status = 'completed';
          project.package = result.package;
          project.media = result.media;
          project.error = null;
        } else {
          project.status = 'failed';
          project.error = result.error || stderr.slice(-1400) || `Content engine exited with code ${code}. Retry to resume from checkpoints.`;
        }
      } catch (error) {
        project.status = 'failed';
        project.error = `The production was interrupted. Retry to resume from saved checkpoints. ${error.message || stderr.slice(-1400)}`;
      }
      project.queueState = null;
      try {
        await operations.log(project.status === 'failed' ? 'error' : 'info', 'production-finished', { productionId: project.id, phase, status: project.status, exitCode: code, error: project.error || null });
        await saveProject(project);
      } finally {
        pumpQueue();
      }
    }
    // Fire-and-forget: a rejected save in the close handler must not become an unhandledRejection.
    child.on('close', (code) => runSafely(() => finishProduction(code), { productionId: project.id, phase }));
  }

  function validatePackage(candidate, previous, { allowRetime = false, duration = 0 } = {}) {
    if (!candidate || !Array.isArray(candidate.shots) || !candidate.shots.length) throw new Error('The production shot list is invalid.');
    const retimed = candidate.shots.length !== previous.shots.length
      || candidate.shots.some((shot, index) => shot.duration !== undefined && shot.duration !== previous.shots[index]?.duration);
    if (retimed && !allowRetime) throw new Error('Shot count and timing can only change before the first render.');
    const allowed = ['headline', 'supporting_text', 'voiceover', 'visual_prompt', 'camera', 'motion', 'transition'];
    const enums = {
      shot_size: ['wide establishing', 'full', 'medium', 'close-up', 'extreme close-up', 'aerial'],
      camera_angle: ['eye-level', 'low-angle', 'high-angle', 'overhead top-down', 'three-quarter front', 'three-quarter rear'],
      subject_placement: ['centered', 'left third', 'right third', 'lower-right quadrant', 'full-frame detail'],
      screen_direction: ['left-to-right', 'right-to-left', 'toward camera', 'away from camera', 'static / no travel'],
      continuity_mode: ['previous-and-anchor', 'previous-only', 'anchor-only', 'text-only'],
    };
    let totalFrames = 0;
    candidate.shots.forEach((shot, index) => {
      for (const key of allowed) {
        if (typeof shot[key] !== 'string' || shot[key].length > 4000) throw new Error(`Shot ${index + 1} has invalid direction.`);
      }
      for (const [key, choices] of Object.entries(enums)) {
        const fallback = previous.shots[index]?.[key] || choices[0];
        shot[key] = choices.includes(shot[key]) ? shot[key] : fallback;
        if (!choices.includes(shot[key])) throw new Error(`Shot ${index + 1} has an invalid ${key.replaceAll('_', ' ')}.`);
      }
      shot.seed = Number.isSafeInteger(shot.seed) && shot.seed >= 0 && shot.seed <= 4294967295 ? shot.seed : index + 1;
      shot.number = index + 1;
      if (retimed) {
        const frames = shot.duration * 24;
        if (!Number.isSafeInteger(frames) || frames < 1) throw new Error(`Shot ${index + 1} must have a positive duration in whole 24 fps frames.`);
        totalFrames += frames;
      } else {
        shot.duration = previous.shots[index].duration;
      }
      const paletteIndex = Math.min(previous.shots.length - 1, Math.floor(index * previous.shots.length / candidate.shots.length));
      shot.palette = previous.shots[paletteIndex].palette;
    });
    if (retimed && totalFrames !== duration * 24) throw new Error(`Retimed shots must total exactly ${duration} seconds in whole 24 fps frames.`);
    return { ...previous, title: String(candidate.title || previous.title).slice(0, 180), logline: String(candidate.logline || previous.logline).slice(0, 1000), shots: candidate.shots };
  }

  function shotPictureSignature(shot) {
    // Voiceover changes rebuild the mix/captions but do not dirty the picture. Every
    // other editable shot field can affect a plate, overlay, reference, or native clip.
    return JSON.stringify(Object.fromEntries(Object.entries(shot)
      .filter(([key]) => key !== 'voiceover')
      .sort(([left], [right]) => left.localeCompare(right))));
  }

  function resolveRegenerationShots(candidate, previous, requested, spec = {}) {
    const requestedSet = new Set(requested);
    const pictureDirty = candidate.shots
      .filter((shot, index) => shotPictureSignature(shot) !== shotPictureSignature(previous.shots[index]))
      .map((shot) => shot.number);
    const omitted = pictureDirty.filter((number) => !requestedSet.has(number));
    if (omitted.length) {
      throw new Error(`Picture-affecting edits also require shot ${omitted.join(', ')}. Select every edited picture shot, or revert those edits before regenerating. Voiceover-only edits do not require picture selection.`);
    }
    return continuityClosure(candidate, requestedSet, spec);
  }

  function continuityClosure(candidate, requested, spec = {}) {
    const expanded = new Set(requested);
    // Repeat to a fixed point: each regenerated previous-frame/keyframe reference can
    // invalidate the next shot. An automatic first-shot anchor similarly affects all
    // later shots that explicitly use it.
    let changed = true;
    while (changed) {
      changed = false;
      for (let index = 0; index < candidate.shots.length - 1; index += 1) {
        if (!expanded.has(index + 1)) continue;
        const next = candidate.shots[index + 1];
        const previousLinked = ['previous-and-anchor', 'previous-only'].includes(next.continuity_mode);
        const keyframeLinked = spec.useAiImages && spec.consistencyMode === 'high';
        const automaticAnchorLinked = expanded.has(1)
          && Number(spec.subjectAnchorStrength) > 0
          && !spec.subjectAnchorAsset
          && ['previous-and-anchor', 'anchor-only'].includes(next.continuity_mode);
        if ((previousLinked || keyframeLinked || automaticAnchorLinked) && !expanded.has(index + 2)) {
          expanded.add(index + 2);
          changed = true;
        }
      }
    }
    return [...expanded].sort((left, right) => left - right);
  }

  // Snapshot pruning reports the bytes it frees; multi-GB copies must not disappear silently.
  async function directoryBytes(target) {
    let total = 0;
    try {
      for (const entry of await readdir(target, { withFileTypes: true })) {
        total += entry.isDirectory() ? await directoryBytes(path.join(target, entry.name))
          : entry.isFile() ? (await stat(path.join(target, entry.name))).size : 0;
      }
    } catch { /* Pruning is best-effort; a missing or locked entry counts as zero. */ }
    return total;
  }

  async function createVersion(project, reason, keepIds = []) {
    const root = path.join(projectsRoot, project.id);
    const id = randomUUID();
    const versionRoot = path.join(root, 'versions', id);
    await mkdir(versionRoot, { recursive: true });
    const record = { id, reason, createdAt: new Date().toISOString(), package: project.package, media: project.media || null, spec: project.spec, shotReviews: project.shotReviews || {} };
    await writeFile(path.join(versionRoot, 'version.json'), JSON.stringify(record, null, 2));
    for (const name of ['frames', 'clips', 'inputs', 'delivery', 'master.mp4', 'smooth-master.mp4', 'clean-master.mp4', 'poster.jpg', 'original-score.wav', 'captions.srt', 'mixed-audio.wav', 'spec.json', 'autonomous-brief.json', 'provenance.json', 'continuity-report.json', 'content-machine.json', 'post-copy.txt', 'screenplay.txt']) {
      const source = path.join(root, name);
      if (existsSync(source)) await cp(source, path.join(versionRoot, name), { recursive: true });
    }
    const versionsFile = path.join(root, 'versions.json');
    let versions = [];
    try { versions = JSON.parse(await readFile(versionsFile, 'utf8')); } catch { /* First version. */ }
    versions.unshift({ id, reason, createdAt: record.createdAt });
    // A version still being restored must survive this trim: its files are copied back
    // after this snapshot is written.
    const protectedIds = new Set(keepIds);
    const retained = [];
    const trimmed = [];
    for (const entry of versions) {
      if (retained.length < versionRetention || protectedIds.has(entry.id)) retained.push(entry);
      else trimmed.push(entry);
    }
    await writeFile(versionsFile, JSON.stringify(retained, null, 2));
    // The metadata array alone was bounded for too long: trimmed snapshots must also
    // delete their copied production trees or the directories accumulate forever.
    let freedBytes = 0;
    for (const stale of trimmed) {
      // Only well-formed snapshot ids are joined to a path; versions.json must never
      // steer the delete outside versions/ — and only trimmed ids are ever removed.
      if (!/^[a-f0-9-]{36}$/.test(String(stale?.id || ''))) continue;
      const staleRoot = path.join(root, 'versions', stale.id);
      freedBytes += await directoryBytes(staleRoot);
      await rm(staleRoot, { recursive: true, force: true }).catch(() => {});
    }
    if (trimmed.length) {
      await operations.log('info', 'version-snapshots-pruned', { productionId: project.id, retained: retained.length, pruned: trimmed.length, freedBytes });
    }
    return record;
  }

  function comfyImageConfigured() {
    const endpoint = process.env.CONTENT_ENGINE_COMFY_BASE_URL ?? PROVIDER_DEFAULTS.CONTENT_ENGINE_COMFY_BASE_URL;
    const checkpoint = process.env.CONTENT_ENGINE_COMFY_CHECKPOINT || localComfy.state().defaultCheckpoint;
    // Managed installs discover real checkpoint files automatically. External ComfyUI setups
    // (common on AMD Vulkan/ROCm, see AMD-SETUP.md) are never folder-scanned by us, so an
    // explicitly configured non-default endpoint counts as configured too - actual failures
    // still surface clearly at generation time instead of being pre-blocked here.
    const customExternalEndpoint = Boolean(process.env.CONTENT_ENGINE_COMFY_BASE_URL && process.env.CONTENT_ENGINE_COMFY_BASE_URL.replace(/\/+$/, '') !== PROVIDER_DEFAULTS.CONTENT_ENGINE_COMFY_BASE_URL.replace(/\/+$/, ''));
    return Boolean(endpoint && (checkpoint || process.env.CONTENT_ENGINE_COMFY_IMAGE_WORKFLOW || customExternalEndpoint));
  }

  function comfyVideoConfigured() {
    const endpoint = process.env.CONTENT_ENGINE_COMFY_BASE_URL ?? PROVIDER_DEFAULTS.CONTENT_ENGINE_COMFY_BASE_URL;
    const models = localVideoInstaller.state().models;
    // Any locally-installed video model tier counts as "ComfyUI video is set up", not just Wan 2.2 —
    // LTX 2B/13B/2.3/2.5 are the default and most common installs, especially on non-NVIDIA hardware
    // where Wan's CUDA requirement cannot be met.
    const anyVideoModelInstalled = Boolean(models.ltx2b?.installed || models.ltx13b?.installed || models.ltx23?.installed || models.ltx25?.installed || models.wan22?.installed);
    const customExternalEndpoint = Boolean(process.env.CONTENT_ENGINE_COMFY_BASE_URL && process.env.CONTENT_ENGINE_COMFY_BASE_URL.replace(/\/+$/, '') !== PROVIDER_DEFAULTS.CONTENT_ENGINE_COMFY_BASE_URL.replace(/\/+$/, ''));
    return Boolean(endpoint && (process.env.CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW || anyVideoModelInstalled || customExternalEndpoint));
  }

  function resolvePreferredVideoModel(models = localVideoInstaller.state().models) {
    // LTX 2B is the default native video model: it runs on every supported GPU, including AMD
    // and Intel boards where Wan 2.2's CUDA requirement cannot be met. A manual override or a
    // saved custom workflow still wins; CONTENT_ENGINE_PREFERRED_VIDEO_MODEL accepts an explicit
    // 'ltx2b', 'ltx13b', 'wan22', 'ltx23', or 'ltx25'. LTX-2.3 and LTX-2.5 are experimental
    // bring-your-own-workflow tiers that are never auto-selected.
    const override = process.env.CONTENT_ENGINE_PREFERRED_VIDEO_MODEL;
    if (override === 'wan22' || override === 'ltx2b' || override === 'ltx13b' || override === 'ltx23' || override === 'ltx25') return override;
    const workflow = (process.env.CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW || '').toLowerCase();
    if (workflow.includes('ltx')) return workflow.includes('13b') ? 'ltx13b' : 'ltx2b';
    if (models.ltx2b?.installed) return 'ltx2b';
    if (models.ltx13b?.installed) return 'ltx13b';
    if (models.wan22?.installed) return 'wan22';
    return 'auto';
  }

  // LTX-2.5's HuggingFace gate can only be verified by asking HuggingFace, and engineStatus()
  // (with providerConfiguration()) is polled by the UI — so the probe never runs inside a
  // request. The last result is cached for a short cooldown; when it goes stale the re-check
  // runs in the background through runSafely and the (slightly old but truthful) cached
  // result is served meanwhile. Before the first probe lands, an explicit "checking" record
  // (checkedAt: null) is returned instead of claiming access either way. The re-check button
  // routes through POST /api/content-engine/ltx25-access to force an immediate fresh probe.
  const LTX25_ACCESS_COOLDOWN_MS = 60000;
  let ltx25AccessCheck = null;
  let ltx25AccessPending = false;
  async function refreshLtx25Access() {
    ltx25AccessCheck = { result: await checkLtx25HuggingFaceAccess(), fetchedAt: Date.now() };
    return ltx25AccessCheck.result;
  }
  function ltx25AccessStatus() {
    const cached = ltx25AccessCheck;
    if (cached && Date.now() - cached.fetchedAt < LTX25_ACCESS_COOLDOWN_MS) return cached.result;
    if (!ltx25AccessPending) {
      ltx25AccessPending = true;
      runSafely(async () => {
        try { await refreshLtx25Access(); } finally { ltx25AccessPending = false; }
      }, { phase: 'ltx25-access-check' });
    }
    return cached?.result || { status: 'unknown', needsBrowserConsent: false, needsToken: false, message: 'Checking LTX-2.5 HuggingFace access…', checkedAt: null };
  }

  function engineStatus() {
    const comfyImage = comfyImageConfigured();
    const comfyVideo = comfyVideoConfigured();
    const localVideoModels = localVideoInstaller.state().models;
    const preferredVideoModel = resolvePreferredVideoModel(localVideoModels);
    const preferWan = preferredVideoModel === 'wan22';
    const localWriting = isLoopbackUrl(process.env.CONTENT_MACHINE_LLM_BASE_URL || '');
    const localNarration = Boolean(process.env.CONTENT_ENGINE_LOCAL_VOICE_BASE_URL);
    return {
      ready: true,
      agents: AGENTS,
      llmConfigured: localWriting,
      imageConfigured: comfyImage,
      comfyImageConfigured: comfyImage,
      preferKeyframes: !preferWan && comfyImage && process.env.CONTENT_ENGINE_COMPACT_IMAGES === '1',
      preferredVideoModel,
      localWriters: localOllama.state().availableModels,
      preferredWriter: localOllama.state().preferredWriter,
      visionModel: localOllama.state().visionModel,
      videoConfigured: comfyVideo,
      comfyVideoConfigured: comfyVideo,
      savedVideoWorkflow: Boolean(process.env.CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW),
      localVideoModels,
      // Live HuggingFace gate state for the LTX-2.5 model files (top-level beside the model
      // table: it is a property of the gated Lightricks/LTX-2.5 repository, not of one install
      // entry, and the installer's state() stays a pure filesystem view).
      ltx25Access: ltx25AccessStatus(),
      videoProvider: comfyVideo ? 'ComfyUI' : null,
      videoModel: comfyVideo
        ? ({ wan22: localVideoModels.wan22?.label, ltx13b: localVideoModels.ltx13b?.label, ltx23: localVideoModels.ltx23?.label, ltx25: localVideoModels.ltx25?.label }[preferredVideoModel] || LTX_MODEL_LABEL)
        : null,
      audioConfigured: localNarration,
      audioProvider: localNarration ? 'Kokoro · local' : null,
      localVoiceConfigured: localNarration,
      localVoiceName: process.env.CONTENT_ENGINE_LOCAL_VOICE_NAME || 'en_US-lessac-medium',
      narrationVoices: ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse'],
      queue: { active: activeJobs.size, queued: pendingJobs.length, maxConcurrency, resumable: true },
      capabilities: ['Original scripts', 'Managed Ollama five-agent writing', 'ComfyUI image generation', 'ComfyUI workflow video', 'Managed Kokoro neural narration', 'In-app local service setup', 'Shot-by-shot direction', 'Reference-guided continuity', 'Local fallback by explicit choice', 'Resumable render queue', 'Original synthesized score', '24 fps H.264 mastering', 'SRT captions', 'Content Machine manifest'],
    };
  }

  function providerConfiguration() {
    return {
      settings: Object.fromEntries(PROVIDER_SETTING_KEYS.map((key) => [key, process.env[key] ?? PROVIDER_DEFAULTS[key]])),
      // The folder every managed installer resolves first (explicit override, else the
      // workspace local-services folder). Exposed so the UI can show where model and
      // service files actually land instead of echoing the raw setting back at the user.
      resolvedLocalServicesRoot: path.resolve(process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT || path.join(dataRoot, 'local-services')),
      configured: {
        llm: isLoopbackUrl(process.env.CONTENT_MACHINE_LLM_BASE_URL || ''),
        image: comfyImageConfigured(),
        video: comfyVideoConfigured(),
        audio: Boolean(process.env.CONTENT_ENGINE_LOCAL_VOICE_BASE_URL),
        comfyImage: comfyImageConfigured(),
        comfyVideo: comfyVideoConfigured(),
        localVoice: Boolean(process.env.CONTENT_ENGINE_LOCAL_VOICE_BASE_URL),
        ollama: Boolean(localOllama.state().modelInstalled),
        kokoro: Boolean(localKokoro.state().installation.available),
      },
      workflows: {
        image: Boolean(process.env.CONTENT_ENGINE_COMFY_IMAGE_WORKFLOW),
        video: Boolean(process.env.CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW),
      },
      localComfy: localComfy.state(),
      localComfyInstall: localComfyInstaller.state(),
      localVideoInstall: localVideoInstaller.state(),
      localOllama: localOllama.state(),
      localOllamaInstall: localOllamaInstaller.state(),
      localKokoro: localKokoro.state(),
      localKokoroInstall: localKokoroInstaller.state(),
      engine: engineStatus(),
    };
  }

  async function operationalHealth() {
    const filesystem = await statfs(projectsRoot);
    const entries = await readdir(projectsRoot, { withFileTypes: true });
    const projects = (await Promise.all(entries.filter((entry) => entry.isDirectory()).map((entry) => readProject(entry.name).catch(() => null)))).filter(Boolean);
    return {
      ready: true,
      generatedAt: new Date().toISOString(),
      disk: { freeBytes: filesystem.bavail * filesystem.bsize, totalBytes: filesystem.blocks * filesystem.bsize },
      queue: { active: activeJobs.size, queued: pendingJobs.length, maxConcurrency, activeProductions: [...activeJobs.keys()] },
      managedProviders: { comfyUI: localComfy.state(), ollama: localOllama.state(), kokoro: localKokoro.state() },
      recoverable: projects.filter((project) => ['failed', 'cancelled', 'running'].includes(project.status)).map((project) => ({ id: project.id, status: project.status, operation: project.operation, updatedAt: project.updatedAt })),
      restore: { maximumUncompressedBytes: Number(process.env.CONTENT_ENGINE_RESTORE_MAX_BYTES || 32 * 1024 ** 3), maximumFiles: Number(process.env.CONTENT_ENGINE_RESTORE_MAX_FILES || 10000) },
    };
  }

  app.get('/api/content-engine/status', (_req, res) => res.json(engineStatus()));
  app.get('/api/content-engine/health', async (_req, res) => {
    try { res.json(await operationalHealth()); }
    catch (error) { res.status(503).json({ ready: false, error: error.message }); }
  });
  app.get('/api/content-engine/diagnostics', async (_req, res) => {
    // Unique per request: concurrent bundles must not delete each other's staging or output.
    const unique = Date.now();
    const staging = path.join(dataRoot, 'content_engine', 'diagnostics', `bundle-staging-${unique}`);
    const output = path.join(dataRoot, 'content_engine', 'diagnostics', `content-engine-diagnostics-${unique}.zip`);
    const cleanup = () => Promise.all([
      rm(staging, { recursive: true, force: true }),
      rm(output, { force: true }),
    ]).catch(() => {});
    try {
      await rm(staging, { recursive: true, force: true });
      await mkdir(path.join(staging, 'render-logs'), { recursive: true });
      await writeFile(path.join(staging, 'health.json'), JSON.stringify(sanitizeOperationalValue(await operationalHealth()), null, 2));
      await writeFile(path.join(staging, 'providers.json'), JSON.stringify(sanitizeOperationalValue(providerConfiguration()), null, 2));
      await writeFile(path.join(staging, 'system.json'), JSON.stringify({ platform: process.platform, architecture: process.arch, node: process.version, generatedAt: new Date().toISOString(), credentialsIncluded: false }, null, 2));
      for (const file of await operations.diagnosticsFiles()) await writeFile(path.join(staging, file.name), file.content, { mode: 0o600 });
      const entries = (await readdir(projectsRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory()).slice(0, 20);
      for (const entry of entries) {
        const log = path.join(projectsRoot, entry.name, 'render.log');
        if (!existsSync(log)) continue;
        const content = await readFile(log, 'utf8');
        await writeFile(path.join(staging, 'render-logs', `${entry.name}.log`), sanitizeOperationalValue(content.slice(-200000)), { mode: 0o600 });
      }
      const child = spawn(python, [path.join(engineRoot, 'content_engine_diagnostics.py'), staging, output], { cwd: engineRoot, windowsHide: true });
      let errors = '';
      child.stderr.on('data', (chunk) => { errors = `${errors}${chunk}`.slice(-2000); });
      child.on('close', (code) => runSafely(async () => {
        try {
          if (code || !existsSync(output)) {
            await cleanup();
            return res.status(500).json({ error: errors || 'Could not create the diagnostics bundle.' });
          }
          await operations.log('info', 'diagnostics-created', { sizeBytes: (await stat(output)).size });
          res.download(output, 'content-engine-diagnostics.zip', (error) => runSafely(async () => {
            await cleanup();
            if (!error) return;
            console.error(`Diagnostics download failed: ${error.message}`);
            if (res.headersSent) res.destroy();
            else res.status(error.statusCode || 500).json({ error: error.message });
          }));
        } catch (error) {
          await cleanup();
          if (!res.headersSent) res.status(500).json({ error: error.message });
        }
      }, { event: 'diagnostics-created' }));
      child.on('error', (error) => runSafely(async () => {
        await cleanup();
        if (!res.headersSent) res.status(500).json({ error: error.message });
      }, { event: 'diagnostics-failed' }));
    } catch (error) {
      await cleanup();
      res.status(500).json({ error: error.message });
    }
  });
  app.get('/api/content-engine/providers', (_req, res) => res.json(providerConfiguration()));
  for (const [kind, installer] of Object.entries(localInstallers)) {
    app.get(`/api/content-engine/${kind}/install`, (_req, res) => res.json(installer.state()));
    app.post(`/api/content-engine/${kind}/install`, (req, res) => {
      if (activeJobs.size || pendingJobs.length) return res.status(409).json({ error: 'Wait for the render queue to finish before installing models.' });
      if (anotherInstallerActive(kind)) return res.status(409).json({ error: 'Wait for the active local AI installer to finish or cancel it first.' });
      const selectedModel = kind === 'local-video' ? String(req.body?.videoModel || 'ltx2b') : undefined;
      return res.status(202).json(installer.start(selectedModel));
    });
    app.delete(`/api/content-engine/${kind}/install`, (_req, res) => res.json(installer.cancel()));
  }
  // Forces an immediate LTX-2.5 gate re-check (the model install status path only serves the
  // cached probe): this is what the AI provider setup "Re-check HuggingFace access" button
  // calls after a browser "Agree and Access" click so no app reload is needed. The probe is
  // a bounded headers-only request, the token is never echoed into the response, and a status
  // object is always returned (checkLtx25HuggingFaceAccess never throws).
  app.post('/api/content-engine/ltx25-access', async (_req, res) => {
    try { res.json(await refreshLtx25Access()); }
    catch (error) { res.status(503).json({ error: error.message }); }
  });
  // Native-node registration check. Self-heals our own stale managed runtime (started before
  // the extension was synced) by reclaiming and relaunching it; external runtimes are untouched.
  app.post('/api/content-engine/ltx-compatibility', async (_req, res) => {
    try { res.json({ ...(await localComfy.repairLtxCompatibility()), localComfy: localComfy.state() }); }
    catch (error) { res.status(503).json({ error: error.message, localComfy: localComfy.state() }); }
  });
  app.post('/api/content-engine/local-comfy/start', async (req, res) => {
    try {
      if (anyInstallerActive()) return res.status(409).json({ error: 'Wait for the active local AI installer to finish or cancel it first.' });
      if (activeJobs.size || pendingJobs.length) return res.status(409).json({ error: 'A production is active. Wait for it to finish or cancel it before changing the local ComfyUI runtime.' });
      await localComfy.start(req.body?.backend ? String(req.body.backend) : undefined, 'auto', { ensureLtx: true });
      res.json(providerConfiguration());
    } catch (error) {
      res.status(400).json({ error: error.message, localComfy: localComfy.state() });
    }
  });
  app.post('/api/content-engine/local-comfy/stop', async (_req, res) => {
    if (activeJobs.size || pendingJobs.length) return res.status(409).json({ error: 'A production is active. Wait for it to finish or cancel it before stopping local ComfyUI.' });
    await localComfy.stop();
    res.json(providerConfiguration());
  });
  for (const [kind, manager] of [['ollama', localOllama], ['kokoro', localKokoro]]) {
    app.post(`/api/content-engine/local-${kind}/start`, async (_req, res) => {
      try {
        if (anyInstallerActive()) return res.status(409).json({ error: 'Wait for the active local AI installer to finish or cancel it first.' });
        await manager.start();
        res.json(providerConfiguration());
      } catch (error) {
        res.status(400).json({ error: error.message, [`local${kind[0].toUpperCase()}${kind.slice(1)}`]: manager.state() });
      }
    });
    app.post(`/api/content-engine/local-${kind}/stop`, async (_req, res) => {
      await manager.stop();
      res.json(providerConfiguration());
    });
  }

  app.put('/api/content-engine/providers', async (req, res) => {
    try {
      if (anyInstallerActive()) return res.status(409).json({ error: 'Wait for the active local AI installer to finish or cancel it before saving provider settings.' });
      if (activeJobs.size || pendingJobs.length) return res.status(409).json({ error: 'A production is active. Wait for it to finish or cancel it before changing provider settings.' });
      const body = req.body || {};
      const next = { ...storedProviderSettings };
      const settings = body.settings || {};
      const workflowUpdates = {};
      for (const kind of ['image', 'video']) {
        if (!Object.hasOwn(body.workflows || {}, kind)) continue;
        const workflow = body.workflows[kind];
        if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow) || !Object.keys(workflow).length) throw new Error(`The ComfyUI ${kind} API workflow must be a non-empty JSON object.`);
        const serialized = JSON.stringify(workflow, null, 2);
        if (Buffer.byteLength(serialized) > 2 * 1024 * 1024) throw new Error(`The ComfyUI ${kind} API workflow must be smaller than 2 MB.`);
        workflowUpdates[kind] = serialized;
      }
      for (const key of PROVIDER_SETTING_KEYS) {
        if (!Object.hasOwn(settings, key)) continue;
        const value = String(settings[key] ?? '').trim();
        if (value.length > 500 || /[\r\n]/.test(value)) throw new Error(`Invalid provider setting: ${key}.`);
        if (key.endsWith('_BASE_URL') && value && !isLoopbackUrl(value)) throw new Error('Local service endpoints must use a loopback address such as http://127.0.0.1:8188. Cloud or remote AI services are never contacted.');
        if (key === 'CONTENT_ENGINE_LOCAL_SERVICES_ROOT' && value && !looksLikeSingleFolderPath(value)) throw new Error('The local installation folder must be a single real folder path, not a command line or multiple paths mashed together.');
        if (key === 'CONTENT_ENGINE_COMFY_DEVICE' && !['directml', 'cpu'].includes(value)) throw new Error('Local ComfyUI compute must be DirectML or CPU.');
        next[key] = value;
      }
      const pendingFiles = [];
      for (const [kind, serialized] of Object.entries(workflowUpdates)) {
        const target = path.join(dataRoot, `comfy-${kind}-workflow.json`);
        next[`CONTENT_ENGINE_COMFY_${kind.toUpperCase()}_WORKFLOW`] = target;
        pendingFiles.push({ target, temporary: path.join(dataRoot, `comfy-${kind}-${process.pid}.tmp`), content: `${serialized}\n` });
      }
      const lines = [
        '# Content Engine local service settings. Everything runs on loopback services on this machine; there are no API keys.',
        ...Object.entries(next).map(([key, value]) => `${key}=${String(value).replace(/[\r\n]/g, '')}`),
        '',
      ];
      pendingFiles.push({ target: path.join(dataRoot, 'provider.env'), temporary: path.join(dataRoot, `provider-${process.pid}.tmp`), content: lines.join('\n') });
      for (const file of pendingFiles) await writeFile(file.temporary, file.content, { encoding: 'utf8', mode: 0o600 });
      for (const file of pendingFiles) {
        for (let attempt = 0; attempt < 40; attempt += 1) {
          try { await rename(file.temporary, file.target); break; }
          catch (error) {
            if (!['EPERM', 'EACCES'].includes(error.code) || attempt === 39) throw error;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }
      }
      storedProviderSettings = next;
      for (const key of [...PROVIDER_SETTING_KEYS, 'CONTENT_ENGINE_COMFY_IMAGE_WORKFLOW', 'CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW']) {
        if (Object.hasOwn(next, key)) process.env[key] = String(next[key]);
      }
      await Promise.all([localComfy.initialize(), localOllama.initialize(), localKokoro.initialize()]);
      res.json(providerConfiguration());
    } catch (error) {
      res.status(400).json({ error: error.message || 'Provider settings could not be saved.' });
    }
  });

  app.post('/api/content-projects', async (req, res) => {
    try {
      if (anyInstallerActive()) return res.status(409).json({ error: 'Wait for the active local AI installer to finish or cancel it before starting a production.' });
      const referenceStrength = req.body.referenceStrength ?? 0.85;
      const subjectAnchorStrength = req.body.subjectAnchorStrength ?? 0.20;
      const subjectAnchorAsset = String(req.body.subjectAnchorAsset || '');
      const seamBlending = req.body.seamBlending ?? false;
      const autonomous = req.body.autonomous ?? false;
      if (typeof autonomous !== 'boolean') return res.status(400).json({ error: 'Autonomous mode must be true or false.' });
      const creativeDirection = String(req.body.creativeDirection || '').trim();
      if (creativeDirection.length > 1000) return res.status(400).json({ error: 'Creative direction must be 1,000 characters or fewer.' });
      if (typeof referenceStrength !== 'number' || !Number.isFinite(referenceStrength) || referenceStrength < 0 || referenceStrength > 1) return res.status(400).json({ error: 'Reference strength must be a finite number from 0 to 1.' });
      if (typeof subjectAnchorStrength !== 'number' || !Number.isFinite(subjectAnchorStrength) || subjectAnchorStrength < 0 || subjectAnchorStrength > 1) return res.status(400).json({ error: 'Subject anchor strength must be a finite number from 0 to 1.' });
      if (typeof seamBlending !== 'boolean') return res.status(400).json({ error: 'Seam blending must be true or false.' });
      const consistencyMode = String(req.body.consistencyMode || 'standard').toLowerCase();
      if (!['standard', 'high'].includes(consistencyMode)) return res.status(400).json({ error: 'Consistency mode must be standard or high.' });
      const spec = {
        prompt: autonomous ? '' : String(req.body.prompt || '').trim(),
        autonomous,
        creativeDirection,
        contentType: String(req.body.contentType || 'short-film'),
        aspectRatio: String(req.body.aspectRatio || '9:16'),
        duration: Number(req.body.duration ?? 15),
        style: String(req.body.style || 'cinematic'),
        audience: String(req.body.audience || 'A broad digital audience').trim(),
        quality: String(req.body.quality || 'cinema'),
        useAiImages: Boolean(req.body.useAiImages),
        // Keyframes and video run on the local ComfyUI service only; a legacy
        // cloud provider value from an older client is ignored.
        imageProvider: 'comfy',
        videoMode: req.body.videoMode === 'ai-video' ? 'ai-video' : 'local',
        videoProvider: 'comfy',
        videoModel: String(req.body.videoModel || 'auto'),
        continuityBible: String(req.body.continuityBible || '').slice(0, 4000),
        providerFallback: Boolean(req.body.providerFallback),
        referenceStrength,
        subjectAnchorStrength,
        subjectAnchorAsset,
        seamBlending,
        consistencyMode,
      };
      if ((!spec.autonomous && spec.prompt.length < 3) || spec.prompt.length > 4000) return res.status(400).json({ error: 'Describe your idea in 3 to 4,000 characters, or enable autonomous ideation.' });
      if (!['short-film', 'commercial', 'social', 'explainer', 'music-video', 'trailer', 'custom'].includes(spec.contentType)) return res.status(400).json({ error: 'Choose a supported content type.' });
      if (!['9:16', '16:9', '1:1', '4:5', '2.39:1'].includes(spec.aspectRatio)) return res.status(400).json({ error: 'Choose a supported aspect ratio.' });
      if (!Number.isSafeInteger(spec.duration) || spec.duration < 1) return res.status(400).json({ error: 'Enter a whole number of seconds, at least 1. There is no fixed duration ceiling; disk space, render time, and provider budget still apply.' });
      if (!['cinematic', 'noir', 'documentary', 'futuristic', 'dreamlike', 'minimal', 'vibrant'].includes(spec.style)) return res.status(400).json({ error: 'Choose a supported visual style.' });
      if (!['draft', 'cinema'].includes(spec.quality)) return res.status(400).json({ error: 'Choose draft or cinema quality.' });
      if (!['auto', 'ltx2b', 'ltx13b', 'wan22', 'ltx23', 'ltx25'].includes(spec.videoModel)) return res.status(400).json({ error: 'Choose automatic, LTX Video 2B, LTX Video 13B, Wan 2.2, LTX-2.3 or LTX-2.5.' });
      if (spec.videoMode === 'ai-video' && spec.videoProvider === 'comfy') {
        if (spec.videoModel === 'auto' && !process.env.CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW) {
          const preferred = resolvePreferredVideoModel();
          if (preferred !== 'auto') spec.videoModel = preferred;
        }
        // LTX-2.3/LTX-2.5 share one bring-your-own-workflow gate here and in content_engine/comfy.py.
        if (['ltx23', 'ltx25'].includes(spec.videoModel) && !process.env.CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW) {
          return res.status(400).json({ error: `${localVideoInstaller.state().models[spec.videoModel]?.label || 'This model'} ships no bundled workflow. ${workflowGuidance(spec.videoModel)} in AI provider setup before starting this production.` });
        }
        if (spec.videoModel === 'wan22') {
          const { preferredWriter, availableModels, visionModel } = localOllama.state();
          const writer = req.body.wanWriter ?? preferredWriter;
          if (writer) {
            if (!availableModels.includes(writer)) {
              return res.status(400).json({ error: 'Select an installed local Ollama writer.' });
            }
            spec.wanWriter = writer;
          }
          spec.autoRetake = req.body.autoRetake ?? true;
          spec.smoothPlayback = req.body.smoothPlayback ?? false;
          if (typeof spec.smoothPlayback !== 'boolean') return res.status(400).json({ error: 'Smooth playback must be true or false.' });
          if (typeof spec.autoRetake !== 'boolean') return res.status(400).json({ error: 'Automatic retakes must be true or false.' });
          if (req.body.visionModel !== undefined && typeof req.body.visionModel !== 'string') return res.status(400).json({ error: 'The optional local vision reviewer must be a model name or an empty string.' });
          const requestedVision = req.body.visionModel?.trim();
          if (requestedVision && !availableModels.includes(requestedVision)) return res.status(400).json({ error: 'Select an installed local vision model, or leave it empty for motion-only review.' });
          spec.visionModel = spec.autoRetake ? (requestedVision ?? visionModel) : '';
          if (spec.prompt.split(/^\s*CUT\s*:\s*/im).filter(part => part.trim()).length > spec.duration) {
            return res.status(400).json({ error: 'Allow at least one second per CUT scene.' });
          }
          spec.referenceStrength = 1;
          spec.subjectAnchorStrength = 0;
          spec.subjectAnchorAsset = '';
        }
      }
      if (spec.useAiImages && !comfyImageConfigured()) return res.status(400).json({ error: 'Install ComfyUI (images & video) in AI provider setup and select a checkpoint or image API workflow before enabling AI keyframes.' });
      if (spec.videoMode === 'ai-video' && !comfyVideoConfigured()) return res.status(400).json({ error: 'Install ComfyUI (images & video) in AI provider setup and save a video API workflow before enabling AI video. Your brief has not been submitted.' });
      if (spec.videoMode === 'ai-video' && spec.videoModel !== 'auto' && !localVideoInstaller.state().models[spec.videoModel]?.installed) return res.status(400).json({ error: `Install ${localVideoInstaller.state().models[spec.videoModel]?.label || 'the selected LTX model'} before starting this production.` });
      const assetIds = Array.isArray(req.body.assetIds) ? req.body.assetIds.filter((id) => /^[a-f0-9-]{36}$/.test(id)).slice(0, 20) : [];
      const selection = await loadStudioSelection(dataRoot, req.body.brandKitId || null, assetIds);
      const anchorAsset = selection.assets.find((asset) => asset.id === spec.subjectAnchorAsset);
      if (spec.subjectAnchorAsset && (!anchorAsset || !['image', 'footage'].includes(anchorAsset.kind))) return res.status(400).json({ error: 'The persistent subject anchor must be a selected image or footage asset.' });
      spec.brandKitId = req.body.brandKitId || null;
      spec.brandKit = selection.brandKit;
      spec.assetIds = assetIds;
      spec.assetFiles = Object.fromEntries(selection.assets.map((asset) => [asset.id, asset.storedName]));
      spec.assetProvenance = selection.assets;
      const declarations = {
        intendedUse: String(req.body.declarations?.intendedUse || 'Unspecified — review before distribution').slice(0, 500),
        aiDisclosure: ['ai-generated', 'ai-assisted', 'no-generative-ai'].includes(req.body.declarations?.aiDisclosure) ? req.body.declarations.aiDisclosure : (spec.videoMode === 'ai-video' || spec.useAiImages ? 'ai-generated' : 'ai-assisted'),
        assetTalentConsent: req.body.declarations?.assetTalentConsent === true,
        rightsReviewStatus: req.body.declarations?.rightsReviewStatus === 'reviewed' ? 'reviewed' : 'pending',
      };
      const template = { spec, declarations, reviewMode: !autonomous && req.body.reviewMode !== false, files: selection.files.map(asset => asset.storedName) };
      const project = req.body.autopilot
        ? await autopilot.start(template, req.body.autopilot)
        : await createProject(randomUUID(), template);
      res.status(202).json(publicProject(project));
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  async function createProject(id, { spec, declarations, reviewMode, files }) {
    const inputs = path.join(projectsRoot, id, 'inputs');
    await mkdir(inputs, { recursive: true });
    for (const name of files) await cp(path.join(dataRoot, 'content_engine', 'studio', 'files', name), path.join(inputs, name));
    await writeFile(path.join(projectsRoot, id, 'spec.json'), JSON.stringify(spec, null, 2));
    const project = { id, status: 'running', spec, declarations, studioApproval: null, reviewMode, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    await saveProject(project);
    await startProject(project, reviewMode ? 'plan' : 'auto');
    return project;
  }

  app.get('/api/content-projects', async (_req, res) => {
    const entries = await readdir(projectsRoot, { withFileTypes: true });
    const listed = await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
      try {
        const project = await readProject(entry.name);
        return project ? { ...publicProject(project), shotsProgress: await computeShotsProgress(project) } : null;
      } catch (error) {
        if (error.name !== 'CorruptProjectError') throw error;
        // A corrupt production stays visible and deletable in the list instead of
        // disappearing like a missing one; opening it still reports the 500 below.
        return { ...publicProject({ id: entry.name, status: 'corrupt', createdAt: '', updatedAt: '', spec: {} }), error: error.message, shotsProgress: [] };
      }
    }));
    res.json(listed.filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  });

  app.get('/api/content-projects/:id', async (req, res) => {
    const project = await readProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Production not found.' });
    res.json({ ...publicProject(project), shotsProgress: await computeShotsProgress(project) });
  });

  app.put('/api/content-projects/:id/package', async (req, res) => {
    const project = await readProject(req.params.id);
    if (!project?.package) return res.status(404).json({ error: 'Production plan not found.' });
    if (project.status === 'running') return res.status(409).json({ error: 'Wait for the current operation to finish.' });
    try {
      project.package = validatePackage(req.body.package, project.package, { allowRetime: project.status === 'awaiting-approval', duration: project.spec.duration });
      await writeFile(path.join(projectsRoot, project.id, 'package.json'), JSON.stringify(project.package, null, 2));
      await saveProject(project);
      res.json(publicProject(project));
    } catch (error) { res.status(400).json({ error: error.message }); }
  });

  app.post('/api/content-projects/:id/approve', async (req, res) => {
    const project = await readProject(req.params.id);
    if (!project?.package) return res.status(404).json({ error: 'Production plan not found.' });
    if (!['awaiting-approval', 'completed'].includes(project.status)) return res.status(409).json({ error: 'This production cannot be approved right now.' });
    try {
      project.package = validatePackage(req.body.package || project.package, project.package, { allowRetime: project.status === 'awaiting-approval', duration: project.spec.duration });
      await writeFile(path.join(projectsRoot, project.id, 'package.json'), JSON.stringify(project.package, null, 2));
      if (project.media) await createVersion(project, 'Before full render');
      project.status = 'running';
      await saveProject(project);
      runSafely(() => startProject(project, 'render'), { productionId: project.id });
      res.status(202).json(publicProject(project));
    } catch (error) { res.status(400).json({ error: error.message }); }
  });

  app.post('/api/content-projects/:id/regenerate', async (req, res) => {
    const project = await readProject(req.params.id);
    // Failed and cancelled productions can retry just their failing shots; already
    // finished scenes rerender from their completed checkpoints.
    if (!project?.package || !['completed', 'failed', 'cancelled'].includes(project.status)) return res.status(409).json({ error: 'Finish or fail a production before regenerating shots.' });
    try {
      const requested = [...new Set((req.body.shotNumbers || []).map(Number))].filter((number) => Number.isInteger(number) && number >= 1 && number <= project.package.shots.length);
      if (!requested.length) return res.status(400).json({ error: 'Select at least one shot to regenerate.' });
      const validated = validatePackage(req.body.package || project.package, project.package);
      const selected = resolveRegenerationShots(validated, project.package, requested, project.spec);
      await createVersion(project, `Before regenerating shot ${selected.join(', ')}`);
      project.package = validated;
      await writeFile(path.join(projectsRoot, project.id, 'package.json'), JSON.stringify(project.package, null, 2));
      project.status = 'running';
      await saveProject(project);
      runSafely(() => startProject(project, 'render', selected), { productionId: project.id });
      res.status(202).json(publicProject(project));
    } catch (error) { res.status(400).json({ error: error.message }); }
  });

  app.get('/api/content-projects/:id/versions', async (req, res) => {
    const project = await readProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Production not found.' });
    try { res.json(JSON.parse(await readFile(path.join(projectsRoot, project.id, 'versions.json'), 'utf8'))); }
    catch { res.json([]); }
  });

  app.post('/api/content-projects/:id/versions/:versionId/restore', async (req, res) => {
    const project = await readProject(req.params.id);
    if (!project || project.status === 'running' || !/^[a-f0-9-]{36}$/.test(req.params.versionId)) return res.status(409).json({ error: 'This version cannot be restored right now.' });
    const root = path.join(projectsRoot, project.id);
    const versionRoot = path.join(root, 'versions', req.params.versionId);
    try {
      const record = JSON.parse(await readFile(path.join(versionRoot, 'version.json'), 'utf8'));
      if (project.package) await createVersion(project, 'Before restoring a version', [req.params.versionId]);
      project.package = record.package;
      project.media = record.media;
      project.spec = record.spec || project.spec;
      project.shotReviews = record.shotReviews || {};
      project.studioApproval = null;
      if (project.package) delete project.package.studioRelease;
      project.status = record.media ? 'completed' : 'awaiting-approval';
      for (const name of ['frames', 'clips', 'inputs', 'delivery', 'master.mp4', 'smooth-master.mp4', 'clean-master.mp4', 'poster.jpg', 'original-score.wav', 'captions.srt', 'mixed-audio.wav', 'spec.json', 'autonomous-brief.json', 'provenance.json', 'continuity-report.json', 'content-machine.json', 'post-copy.txt', 'screenplay.txt']) {
        await rm(path.join(root, name), { recursive: true, force: true });
        if (existsSync(path.join(versionRoot, name))) await cp(path.join(versionRoot, name), path.join(root, name), { recursive: true, force: true });
      }
      // Scrub AFTER restoring files: the snapshot's own provenance may contain the old approval.
      await invalidateStudioApproval(project);
      await saveProject(project);
      res.json(publicProject(project));
    } catch (error) { res.status(400).json({ error: error.message }); }
  });

  app.put('/api/content-projects/:id/audio/:kind', async (req, res) => {
    const project = await readProject(req.params.id);
    if (!project?.package || project.status === 'running') return res.status(409).json({ error: 'Open a finished plan before changing audio.' });
    if (!['voiceover', 'music', 'effects'].includes(req.params.kind)) return res.status(400).json({ error: 'Unsupported audio asset type.' });
    const extension = path.extname(String(req.headers['x-file-name'] || '')).toLowerCase();
    if (!['.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg'].includes(extension)) return res.status(400).json({ error: 'Use WAV, MP3, M4A, AAC, FLAC, or OGG audio.' });
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Choose a non-empty audio file.' });
    if (req.headers['x-rights-confirmed'] !== 'true') return res.status(400).json({ error: 'Confirm distribution licenses and performer/voice consents before uploading audio.' });
    const inputs = path.join(projectsRoot, project.id, 'inputs');
    await mkdir(inputs, { recursive: true });
    const name = `${req.params.kind}${extension}`;
    await writeFile(path.join(inputs, name), req.body);
    project.package.audioAssets = {
      ...(project.package.audioAssets || {}),
      [req.params.kind]: {
        name, originalName: path.basename(String(req.headers['x-file-name'] || name)).slice(0, 240),
        sizeBytes: req.body.length, sha256: createHash('sha256').update(req.body).digest('hex'),
        mime: String(req.headers['content-type'] || 'application/octet-stream').slice(0, 120),
        license: String(req.headers['x-asset-license'] || 'Rights confirmed by uploader; specific license not supplied').slice(0, 1000),
        provenance: String(req.headers['x-asset-provenance'] || 'User-supplied audio through Content Engine desktop').slice(0, 1000),
        rightsConfirmed: true, uploadedAt: new Date().toISOString(),
      },
    };
    project.package.audio = { ...(project.package.audio || {}), [`${req.params.kind}Asset`]: name };
    await invalidateStudioApproval(project);
    await saveProject(project);
    res.json(publicProject(project));
  });

  app.post('/api/content-projects/:id/audio/mix', async (req, res) => {
    const project = await readProject(req.params.id);
    if (!project?.package || project.status !== 'completed') return res.status(409).json({ error: 'Finish a master before remixing audio.' });
    const audio = { ...(project.package.audio || {}), ...(req.body.audio || {}) };
    const clamp = (value, minimum, maximum, fallback) => Number.isFinite(Number(value)) ? Math.max(minimum, Math.min(maximum, Number(value))) : fallback;
    if (!['none', 'ai', 'local', 'upload'].includes(audio.narrationMode)) return res.status(400).json({ error: 'Choose a supported narration mode.' });
    if (audio.narrationMode === 'ai' && !engineStatus().audioConfigured) return res.status(400).json({ error: 'Install local narration (Kokoro) in AI provider setup before enabling AI narration.' });
    if (audio.narrationMode === 'local' && !process.env.CONTENT_ENGINE_LOCAL_VOICE_BASE_URL) return res.status(400).json({ error: 'Install local narration (Kokoro) in AI provider setup before enabling local narration.' });
    if (audio.narrationMode === 'upload' && !audio.voiceoverAsset) return res.status(400).json({ error: 'Upload a voiceover before choosing uploaded narration.' });
    audio.localVoice = String(audio.localVoice || process.env.CONTENT_ENGINE_LOCAL_VOICE_NAME || 'en_US-lessac-medium').trim().slice(0, 120);
    audio.localVoiceRate = clamp(audio.localVoiceRate, 0.75, 1.25, 1);
    audio.localVoiceVariation = clamp(audio.localVoiceVariation, 0, 1, 0.35);
    audio.localVoicePitch = clamp(audio.localVoicePitch, 0.75, 1.25, 1);
    audio.musicVolume = clamp(audio.musicVolume, 0, 2, 0.72);
    audio.narrationVolume = clamp(audio.narrationVolume, 0, 2, 1);
    audio.effectsVolume = clamp(audio.effectsVolume, 0, 2, 0.65);
    audio.loudness = ['web', 'film', 'broadcast'].includes(audio.loudness) ? audio.loudness : 'web';
    await createVersion(project, 'Before audio remix');
    project.package.audio = audio;
    await writeFile(path.join(projectsRoot, project.id, 'package.json'), JSON.stringify(project.package, null, 2));
    project.status = 'running';
    await saveProject(project);
    runSafely(() => startProject(project, 'audio'), { productionId: project.id });
    res.status(202).json(publicProject(project));
  });

  app.post('/api/content-projects/:id/shots/:number/takes/:take/select', async (req, res) => {
    const project = await readProject(req.params.id);
    const shotNumber = Number(req.params.number);
    const takeNumber = Number(req.params.take);
    if (!project?.package || project.status !== 'completed') return res.status(409).json({ error: 'Finish the production before selecting another take.' });
    const review = project.media?.qualityReviews?.find((item) => item.shot === shotNumber);
    const take = review?.takes?.find((item) => item.take === takeNumber);
    if (!review || !take) return res.status(404).json({ error: 'Production take not found.' });
    if (review.selectedTake === takeNumber) return res.status(409).json({ error: `Take ${takeNumber} is already selected for shot ${shotNumber}.` });
    const base = `shot-${String(shotNumber).padStart(2, '0')}-take-${takeNumber}`;
    const source = path.join(projectsRoot, project.id, 'clips', 'clean', `${base}.mp4`);
    const record = path.join(projectsRoot, project.id, 'clips', 'clean', `${base}.json`);
    if (!existsSync(source) || !existsSync(record)) return res.status(409).json({ error: 'The selected take or its verification record is missing.' });
    const affected = continuityClosure(project.package, [shotNumber], project.spec);
    await createVersion(project, `Before selecting shot ${shotNumber} take ${takeNumber}`);
    runSafely(() => startProject(project, 'render', affected, false, { shotNumber, takeNumber }), { productionId: project.id, shot: shotNumber, take: takeNumber });
    res.status(202).json(publicProject(project));
  });

  app.put('/api/content-projects/:id/shots/:number/review', async (req, res) => {
    const project = await readProject(req.params.id);
    const number = Number(req.params.number);
    if (!project?.package || project.status !== 'completed') return res.status(409).json({ error: 'Finish the production before reviewing its shots.' });
    if (!Number.isInteger(number) || number < 1 || number > project.package.shots.length) return res.status(404).json({ error: 'Production shot not found.' });
    const status = String(req.body?.status || 'unreviewed');
    if (!['unreviewed', 'accepted', 'rejected'].includes(status)) return res.status(400).json({ error: 'Choose unreviewed, accepted, or rejected.' });
    const base = `shot-${String(number).padStart(2, '0')}.mp4`;
    const root = path.join(projectsRoot, project.id);
    const brandedPath = path.join(root, 'clips', base);
    const cleanPath = path.join(root, 'clips', 'clean', base);
    if (!existsSync(brandedPath) || !existsSync(cleanPath)) return res.status(409).json({ error: `Shot ${number} does not have both completed picture variants.` });
    const previous = project.shotReviews?.[number] || {};
    const clipSha256 = status === 'unreviewed' ? null : await hashFile(brandedPath);
    const cleanClipSha256 = status === 'unreviewed' ? null : await hashFile(cleanPath);
    const defectTags = Array.isArray(req.body?.defectTags)
      ? req.body.defectTags.filter((tag) => typeof tag === 'string').map((tag) => tag.trim().slice(0, 80)).filter(Boolean).slice(0, 12)
      : [];
    project.shotReviews = { ...(project.shotReviews || {}) };
    project.shotReviews[number] = {
      status,
      note: String(req.body?.note || '').slice(0, 2000),
      defectTags,
      reviewedAt: status === 'unreviewed' ? null : new Date().toISOString(),
      clipSha256,
      cleanClipSha256,
    };
    if (previous.status && previous.status !== status) await invalidateStudioApproval(project);
    await saveProject(project);
    res.json(publicProject(project));
  });

  app.post('/api/content-projects/:id/studio-release', async (req, res) => {
    const project = await readProject(req.params.id);
    if (!project?.package || project.status !== 'completed') return res.status(409).json({ error: 'Finish a master before recording studio approval.' });
    try {
      const declarations = {
        intendedUse: String(req.body?.declarations?.intendedUse || '').trim().slice(0, 500),
        aiDisclosure: String(req.body?.declarations?.aiDisclosure || ''),
        assetTalentConsent: req.body?.declarations?.assetTalentConsent === true,
        rightsReviewStatus: String(req.body?.declarations?.rightsReviewStatus || ''),
      };
      const requiredChecks = ['picture', 'sound', 'accessibility', 'rightsConsent', 'legal'];
      const checklist = Object.fromEntries(requiredChecks.map((key) => [key, req.body?.checklist?.[key] === true]));
      const approver = String(req.body?.approver || '').trim().slice(0, 160);
      if (!declarations.intendedUse || !['ai-generated', 'ai-assisted', 'no-generative-ai'].includes(declarations.aiDisclosure)) return res.status(400).json({ error: 'Declare the intended use and accurate AI disclosure.' });
      if (!declarations.assetTalentConsent || declarations.rightsReviewStatus !== 'reviewed') return res.status(400).json({ error: 'Rights, licenses, and talent/voice consent must be reviewed before release.' });
      if (!approver || requiredChecks.some((key) => !checklist[key])) return res.status(400).json({ error: 'An authorized approver must complete picture, sound, accessibility, rights/consent, and legal review.' });
      await assertApprovedShotReviews(project);
      const root = path.join(projectsRoot, project.id);
      const artifactSha256 = Object.fromEntries(await Promise.all([
        ['master', 'master.mp4'],
        ['cleanMaster', 'clean-master.mp4'],
        ['mixedAudio', 'mixed-audio.wav'],
        ['captions', 'captions.srt'],
      ].map(async ([key, name]) => [key, await hashFile(path.join(root, name))])));
      project.declarations = declarations;
      project.studioApproval = {
        approver, approvedAt: new Date().toISOString(), checklist,
        masterSha256: artifactSha256.master, artifactSha256,
      };
      project.package.studioRelease = { declarations, humanApproval: project.studioApproval };
      await writeFile(path.join(root, 'studio-release.json'), JSON.stringify(project.package.studioRelease, null, 2));
      await writeFile(path.join(root, 'package.json'), JSON.stringify(project.package, null, 2));
      const provenancePath = path.join(root, 'provenance.json');
      const provenance = JSON.parse(await readFile(provenancePath, 'utf8'));
      provenance.productionDeclarations = declarations;
      provenance.humanApproval = project.studioApproval;
      provenance.approvalNotice = 'Human-attested release metadata; not automated legal, rights, accessibility, or creative certification.';
      await writeFile(provenancePath, JSON.stringify(provenance, null, 2));
      await saveProject(project);
      res.json(publicProject(project));
    } catch (error) { res.status(400).json({ error: error.message }); }
  });

  app.post('/api/content-projects/:id/finishing', async (req, res) => {
    const project = await readProject(req.params.id);
    if (!project?.package || project.status !== 'completed') return res.status(409).json({ error: 'Finish a master before changing its finishing look.' });
    const look = req.body?.look;
    if (!['neutral', 'filmic'].includes(look)) return res.status(400).json({ error: 'Choose neutral or filmic finishing.' });
    try {
      await createVersion(project, 'Before finishing look change');
      project.package.finishing = { look };
      await invalidateStudioApproval(project);
      project.status = 'running';
      await saveProject(project);
      runSafely(() => startProject(project, 'finish'), { productionId: project.id });
      res.status(202).json(publicProject(project));
    } catch (error) { res.status(400).json({ error: error.message }); }
  });

  app.post('/api/content-projects/:id/delivery', async (req, res) => {
    const project = await readProject(req.params.id);
    if (!project?.package || project.status !== 'completed') return res.status(409).json({ error: 'Finish a master before creating delivery exports.' });
    if (!project.studioApproval?.approvedAt) return res.status(409).json({ error: 'Complete the human picture, sound, accessibility, rights/consent, and legal release gate before final delivery export.' });
    const requested = req.body.delivery || {};
    const delivery = {
      preset: ['social', 'web', 'prores'].includes(requested.preset) ? requested.preset : 'social',
      resolution: requested.resolution === '4k' ? '4k' : 'source',
      captions: requested.captions === 'burned' ? 'burned' : 'sidecar',
      picture: requested.picture === 'branded' ? 'branded' : 'clean',
    };
    const expected = project.studioApproval.artifactSha256;
    if (!expected?.master || !expected?.cleanMaster || !expected?.mixedAudio || !expected?.captions) {
      return res.status(409).json({ error: 'This approval predates complete artifact review. Review and approve both masters, mixed audio, and captions again before exporting.' });
    }
    const root = path.join(projectsRoot, project.id);
    const selectedName = delivery.picture === 'clean' ? 'cleanMaster' : 'master';
    const artifactNames = { master: 'master.mp4', cleanMaster: 'clean-master.mp4', mixedAudio: 'mixed-audio.wav', captions: 'captions.srt' };
    for (const [key, name] of Object.entries(artifactNames)) {
      const currentHash = await hashFile(path.join(root, name));
      if (currentHash !== expected[key]) {
        const label = key === selectedName ? `The requested ${delivery.picture} master` : `The approved ${name}`;
        return res.status(409).json({ error: `${label} changed after approval. Review and approve the current production again.` });
      }
    }
    try {
      await createVersion(project, 'Before delivery export');
      project.package.deliverySettings = delivery;
      await writeFile(path.join(projectsRoot, project.id, 'package.json'), JSON.stringify(project.package, null, 2));
      runSafely(() => startProject(project, 'delivery'), { productionId: project.id });
      res.status(202).json(publicProject(project));
    } catch (error) { res.status(400).json({ error: error.message }); }
  });

  function runBackupTool(args) {
    return new Promise((resolve, reject) => {
      const child = spawn(python, [path.join(engineRoot, 'content_engine_backup.py'), ...args], { cwd: engineRoot, windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-3000); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) return reject(new Error(stderr || `Project backup tool exited with code ${code}.`));
        try { resolve(JSON.parse(stdout)); } catch { reject(new Error('Project backup tool returned an invalid response.')); }
      });
    });
  }

  app.get('/api/content-projects/:id/backup', async (req, res) => {
    const project = await readProject(req.params.id);
    if (!project || project.status === 'running') return res.status(409).json({ error: 'Finish or cancel the production before creating a backup.' });
    const root = path.join(projectsRoot, project.id);
    try {
      await runBackupTool(['backup', root]);
      res.download(path.join(root, 'backup.zip'), `${project.package?.title || 'content-engine'}-backup.zip`.replace(/[<>:"/\\|?*]/g, ''));
    } catch (error) { res.status(400).json({ error: error.message }); }
  });

  app.post('/api/content-projects/restore', async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Choose a non-empty Content Engine ZIP backup.' });
    const uploaded = path.join(projectsRoot, `.restore-${randomUUID()}.zip`);
    try {
      await writeFile(uploaded, req.body);
      const result = await runBackupTool(['restore', uploaded, projectsRoot]);
      const project = await readProject(result.id);
      if (!project) throw new Error('The restored project could not be opened.');
      res.status(201).json(publicProject(project));
    } catch (error) { res.status(400).json({ error: error.message }); }
    finally { await rm(uploaded, { force: true }); }
  });

  app.post('/api/content-projects/:id/cancel', async (req, res) => {
    const project = await readProject(req.params.id);
    if (!project || project.status !== 'running') return res.status(409).json({ error: 'This production is not running.' });
    const pendingIndex = pendingJobs.findIndex((job) => job.project.id === project.id);
    if (pendingIndex >= 0) pendingJobs.splice(pendingIndex, 1);
    project.status = 'cancelled';
    project.queueState = null;
    project.progress = { stage: 'cancelled', percent: 0, message: 'Production cancelled. Completed checkpoints are preserved.' };
    await operations.log('warning', 'production-cancelled', { productionId: project.id, operation: project.operation });
    await saveProject(project);
    const child = activeJobs.get(project.id);
    if (child) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      else child.kill('SIGTERM');
    }
    res.json(publicProject(project));
  });

  app.post('/api/content-projects/:id/retry', async (req, res) => {
    const project = await readProject(req.params.id);
    if (!project || !['failed', 'cancelled'].includes(project.status)) return res.status(409).json({ error: 'Only failed or cancelled productions can be retried.' });
    if (activeJobs.has(project.id)) return res.status(409).json({ error: 'The previous run is still stopping. Retry again when cancellation finishes.' });
    const operation = project.operation || { phase: project.package ? 'render' : 'auto', shotNumbers: [] };
    await startProject(project, operation.phase, operation.shotNumbers || [], true, operation.takeSelection || null);
    res.status(202).json(publicProject(project));
  });

  app.delete('/api/content-projects/:id', async (req, res) => {
    let project = null;
    let corrupt = false;
    try { project = await readProject(req.params.id); }
    catch (error) {
      if (error.name !== 'CorruptProjectError') throw error;
      corrupt = true;
    }
    if (!project && !corrupt) return res.status(404).json({ error: 'Production not found.' });
    const busy = activeJobs.has(req.params.id) || pendingJobs.some((job) => job.project.id === req.params.id);
    if (project?.status === 'running' || (!project && busy)) return res.status(409).json({ error: 'Wait for this production to finish before deleting it.' });
    await rm(path.join(projectsRoot, req.params.id), { recursive: true, force: true });
    res.status(204).end();
  });

  const assets = {
    video: { name: 'master.mp4', download: false },
    smooth: { name: 'smooth-master.mp4', download: false },
    'smooth-download': { name: 'smooth-master.mp4', download: true },
    'clean-master': { name: 'clean-master.mp4', download: true },
    poster: { name: 'poster.jpg', download: false },
    captions: { name: 'captions.srt', download: true },
    package: { name: 'package.json', download: true },
    'package.json': { name: 'package.json', download: true },
    screenplay: { name: 'screenplay.txt', download: true },
    'post-copy': { name: 'post-copy.txt', download: true },
    score: { name: 'original-score.wav', download: true },
    'mixed-audio': { name: 'mixed-audio.wav', download: true },
    manifest: { name: 'content-machine.json', download: true },
    provenance: { name: 'provenance.json', download: true },
    'provenance.json': { name: 'provenance.json', download: true },
    'autonomous-brief': { name: 'autonomous-brief.json', download: true },
    continuity: { name: 'continuity-report.json', download: true },
    'continuity-report.json': { name: 'continuity-report.json', download: true },
    spec: { name: 'spec.json', download: true },
    'spec.json': { name: 'spec.json', download: true },
    'render.log': { name: 'render.log', download: true },
    'render-log': { name: 'render.log', download: true },
  };
  // Failed, cancelled and interrupted productions stay inspectable: their log and
  // plan documents always, never the release-gated masters or delivery exports.
  const partialAssets = new Set(['render.log', 'package.json', 'spec.json', 'provenance.json', 'continuity-report.json']);
  const sendAsset = (res, target) => {
    res.sendFile(target, (error) => {
      if (!error) return;
      console.error(`Production asset delivery failed for ${target}: ${error.message}`);
      if (res.headersSent) res.destroy();
      else res.status(error.statusCode || 500).json({ error: error.message });
    });
  };
  app.get('/api/content-projects/:id/:asset', async (req, res, next) => {
    const asset = assets[req.params.asset];
    if (!asset) return next();
    const project = await readProject(req.params.id);
    const inspectable = ['failed', 'cancelled', 'running'].includes(project?.status) && partialAssets.has(asset.name);
    if ((!project || project.status !== 'completed') && !inspectable) return res.status(404).json({ error: 'Production asset not found.' });
    const target = path.join(projectsRoot, project.id, asset.name);
    if (!existsSync(target)) return res.status(404).json({ error: 'Production asset is missing.' });
    if (asset.download) res.attachment(asset.name);
    sendAsset(res, target);
  });

  // Native alternate takes carry their own completion/review records. Keep them out of
  // the generic shot route, which deliberately only serves the selected completed clip.
  app.get('/api/content-projects/:id/takes/:file', async (req, res) => {
    const match = /^shot-(\d+)-take-(\d+)\.mp4$/.exec(String(req.params.file));
    const project = match ? await readProject(req.params.id) : null;
    if (!match || !project || project.status !== 'completed') return res.status(404).json({ error: 'Production take not found.' });
    const shot = Number(match[1]);
    const take = Number(match[2]);
    const review = project.media?.qualityReviews?.find((item) => item.shot === shot);
    if (!review?.takes?.some((item) => item.take === take)) return res.status(404).json({ error: 'Production take review not found.' });
    const base = `shot-${String(shot).padStart(2, '0')}-take-${take}`;
    const target = path.join(projectsRoot, project.id, 'clips', 'clean', `${base}.mp4`);
    const record = path.join(projectsRoot, project.id, 'clips', 'clean', `${base}.json`);
    if (!existsSync(target) || !existsSync(record)) return res.status(404).json({ error: 'Production take is not complete.' });
    sendAsset(res, target);
  });

  // Per-shot clips are served only when their completion marker exists: a visible
  // .mp4 can still be a partial .rendering rename in progress.
  const sendShotClip = async (req, res, folder) => {
    const match = /^shot-(\d+)\.mp4$/.exec(String(req.params.file));
    const project = match ? await readProject(req.params.id) : null;
    if (!match || !project) return res.status(404).json({ error: 'Production clip not found.' });
    const base = `shot-${String(Number(match[1])).padStart(2, '0')}`;
    const target = path.join(projectsRoot, project.id, folder, `${base}.mp4`);
    if (!existsSync(target) || !existsSync(path.join(projectsRoot, project.id, folder, `${base}.complete.json`))) {
      return res.status(404).json({ error: 'Production clip is not complete.' });
    }
    sendAsset(res, target);
  };
  app.get('/api/content-projects/:id/clips/clean/:file', (req, res) => sendShotClip(req, res, path.join('clips', 'clean')));
  app.get('/api/content-projects/:id/clips/:file', (req, res) => sendShotClip(req, res, 'clips'));

  app.get('/api/content-projects/:id/download', async (req, res) => {
    const project = await readProject(req.params.id);
    if (!project || project.status !== 'completed') return res.status(404).json({ error: 'Finished production not found.' });
    const title = (project.package?.title || 'production').replace(/[<>:"/\\|?*]/g, '').slice(0, 80);
    res.download(path.join(projectsRoot, project.id, 'master.mp4'), `${title || 'production'}-master.mp4`);
  });

  app.get('/api/content-projects/:id/delivery-video', async (req, res) => {
    const project = await readProject(req.params.id);
    const delivery = project?.media?.delivery;
    if (!project || project.status !== 'completed' || !delivery) return res.status(404).json({ error: 'Delivery export not found.' });
    const name = path.basename(delivery.fileName || '');
    const target = path.join(projectsRoot, project.id, 'delivery', name);
    if (!name || !existsSync(target)) return res.status(404).json({ error: 'Delivery file is missing.' });
    res.download(target, name);
  });

  app.get('/api/content-projects/:id/delivery-zip', async (req, res) => {
    const project = await readProject(req.params.id);
    if (!project || project.status !== 'completed' || !project.media?.delivery) return res.status(404).json({ error: 'Delivery package not found.' });
    const target = path.join(projectsRoot, project.id, 'delivery', 'delivery-package.zip');
    if (!existsSync(target)) return res.status(404).json({ error: 'Delivery package is missing.' });
    res.download(target, 'delivery-package.zip');
  });

  async function resumeInterruptedProjects() {
    const entries = await readdir(projectsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const project = await readProject(entry.name);
        if (project?.status === 'running') {
          const operation = project.operation || { phase: project.package ? 'render' : 'auto', shotNumbers: [] };
          await startProject(project, operation.phase, operation.shotNumbers || [], true, operation.takeSelection || null);
        }
      } catch (error) {
        // One unreadable production must not keep the whole app from starting.
        await operations.log('error', 'interrupted-resume-failed', { productionId: entry.name, error: error.message });
      }
    }
  }
  await resumeInterruptedProjects();
  const autopilot = await registerAutopilot(app, {
    dataRoot, projectsRoot, readProject, createProject,
    canStart: () => !anyInstallerActive() && !activeJobs.size && !pendingJobs.length,
  });
  return { localComfy, localComfyInstaller, localVideoInstaller, localOllama, localOllamaInstaller, localKokoro, localKokoroInstaller, operations };
}
