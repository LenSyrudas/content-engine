import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PINNED_COMFY_VERSION, readComfyUiVersion } from './local-comfy-installer.mjs';
import { applyDirectml13bPatch, applyLtxCoordinatePatch, directml13bPatchNeeded, ltxCoordinatePatchNeeded } from './local-video-installer.mjs';

const BACKENDS = new Set(['directml', 'cpu']);
const ENDPOINT = 'http://127.0.0.1:8188';
// ComfyUI core's VRAM mode flags are one mutually exclusive argparse group (comfy/cli_args.py),
// so only one of them may appear on a launch command line.
const VRAM_MODES = new Set(['--gpu-only', '--highvram', '--normalvram', '--lowvram', '--novram', '--cpu']);

// EXPERIMENTAL VRAM offload presets for CONTENT_ENGINE_COMFY_VRAM_PROFILE
// ('' | 'speed' | 'balanced' | 'quality'). Returns ONLY the extra launch flags the profile wants,
// never duplicating a flag or a mutually exclusive VRAM mode already chosen in existingArgs.
// Flag construction is validated by tests/vram_profile.test.mjs and a syntax check only —
// this preset has not been verified on real GPU hardware yet. See AMD-SETUP.md
// "VRAM & speed profiles" for the trade-offs.
export function vramProfileArgs(profile, existingArgs = []) {
  const plan = {
    balanced: ['--lowvram'], // Standard ComfyUI flag: split the UNet and offload idle parts to RAM.
    // --novram matches ComfyUI's standard --novram flag ("when lowvram isn't enough"). It cannot be
    // combined with --lowvram (same mutually exclusive VRAM-mode group), so quality is --novram
    // *instead of* --lowvram, plus --disable-smart-memory to push weights back to regular RAM.
    quality: ['--novram', '--disable-smart-memory'],
  }[String(profile ?? '').trim().toLowerCase()];
  if (!plan) return []; // '', 'speed' and unknown values keep today's launch untouched.
  const current = existingArgs.map((arg) => String(arg).toLowerCase());
  const modeTaken = current.some((arg) => VRAM_MODES.has(arg));
  return plan.filter((flag) => !current.includes(flag) && !(modeTaken && VRAM_MODES.has(flag)));
}

export const CONTENT_ENGINE_LTX_NODES = [
  'ContentEngineLTXVDecodeCPU',
  'ContentEngineLTXVImgToVideoCPU',
  'ContentEngineLTXVMultiReferenceCPU',
  'ContentEngineLTXVStructureGuideCPU',
  'ContentEngineLTXDistilledSigmas',
  'ContentEngineLTXDistilledGuider',
  'ContentEngineLTXDirectMLFP32',
];

// True when an API-format workflow graph references ANY node shipped by comfy_extensions/content_engine_ltx.
// Checking only ContentEngineLTXVDecodeCPU missed workflows that use other extension nodes (e.g. distilled
// LTX-2.3/2.5 graphs or guide nodes), which then skipped the extension sync and failed with HTTP 400.
export function workflowUsesContentEngineNodes(content) {
  const text = String(content ?? '');
  if (!text) return false;
  try {
    const workflow = JSON.parse(text);
    if (workflow && typeof workflow === 'object' && !Array.isArray(workflow)) {
      return Object.values(workflow).some((node) => node && typeof node === 'object'
        && typeof node.class_type === 'string'
        && (CONTENT_ENGINE_LTX_NODES.includes(node.class_type) || node.class_type.startsWith('ContentEngine')));
    }
  } catch { /* Fall back to a textual check for fragmentary or non-JSON workflow files. */ }
  return CONTENT_ENGINE_LTX_NODES.some((name) => text.includes(name));
}

export async function syncRequiredLtxExtension({ engineRoot, current, ltxCompatibilityRequired }) {
  if (!ltxCompatibilityRequired) return null;
  const target = path.join(current.comfyRoot, 'custom_nodes', 'content_engine_ltx');
  await cp(path.join(engineRoot, 'comfy_extensions', 'content_engine_ltx'), target, { recursive: true, force: true });
  return target;
}

const normalizeCommandLine = (value) => String(value ?? '').toLowerCase().replace(/\//g, '\\');

// True when a process command line was launched by our manager: it runs one of the managed
// venv Python executables. A hand-managed external ComfyUI uses its own interpreter and never
// matches, so reclaiming an orphaned managed process can never kill an external runtime.
export function isManagedComfyCommandLine(commandLine, managedPythonPaths) {
  const text = normalizeCommandLine(commandLine);
  return managedPythonPaths.some((candidate) => text.includes(normalizeCommandLine(candidate)));
}

function managedComfyProcessId(endpoint, managedPythonPaths) {
  if (process.platform !== 'win32') return null;
  let port = 8188;
  try { port = Number(new URL(endpoint).port || 8188); } catch { /* default port */ }
  const script = [
    `$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1;`,
    'if (-not $c) { exit 0 };',
    '$processId = [int]$c.OwningProcess;',
    '$p = Get-CimInstance Win32_Process -Filter "ProcessId=$processId";',
    '$exe = "";',
    'try { $exe = (Get-Process -Id $processId -ErrorAction Stop).Path } catch {}',
    'if ($p -or $exe) { $cmd = if ($p) { $p.CommandLine } else { "" }; Write-Output ("{0}|{1}|{2}" -f $processId, $exe, $cmd) }',
  ].join(' ');
  try {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', timeout: 15000, windowsHide: true,
    }).trim();
    if (!output) return null;
    const first = output.indexOf('|');
    const second = output.indexOf('|', first + 1);
    if (first < 1 || second < 0) return null;
    const pid = Number(output.slice(0, first));
    const executablePath = output.slice(first + 1, second);
    const commandLine = output.slice(second + 1);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    // A venv's Scripts\python.exe can either be the copied interpreter itself (process Path is
    // the managed python) or a launcher stub that spawns the base interpreter (the base
    // process's CommandLine keeps the managed python path). Accept either proof of ownership.
    const matchesCommand = isManagedComfyCommandLine(commandLine, managedPythonPaths);
    const matchesExecutable = isManagedComfyCommandLine(executablePath, managedPythonPaths);
    return matchesCommand || matchesExecutable ? pid : null;
  } catch {
    return null;
  }
}

export function createLocalComfyManager({ engineRoot, dataRoot }) {
  let child = null;
  let runningBackend = null;
  let runningVideoProfile = 'default';
  let running = false;
  let managed = false;
  let starting = false;
  let log = '';
  let lastError = '';
  let installations = {};
  let checkpoints = [];

  function selectedBackend() {
    return BACKENDS.has(process.env.CONTENT_ENGINE_COMFY_DEVICE) ? process.env.CONTENT_ENGINE_COMFY_DEVICE : 'directml';
  }

  function roots() {
    return [...new Set([
      process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT,
      path.join(dataRoot, 'local-services'),
      path.join(engineRoot, '.local-services'),
    ].filter(Boolean).map((root) => path.resolve(root)))];
  }

  function layout(backend, root) {
    const directml = backend === 'directml';
    const comfyRoot = path.join(root, directml ? 'ComfyUI-DirectML' : 'ComfyUI');
    return {
      root,
      comfyRoot,
      python: path.join(root, directml ? 'comfyui-directml-venv' : 'comfyui-venv', 'Scripts', 'python.exe'),
      entry: path.join(comfyRoot, 'main.py'),
      sharedModels: path.join(root, 'ComfyUI', 'models'),
    };
  }

  async function initialize() {
    installations = {};
    for (const backend of BACKENDS) {
      const installation = roots().map((root) => layout(backend, root)).find((candidate) => existsSync(candidate.python) && existsSync(candidate.entry));
      installations[backend] = installation ? { available: true, root: installation.root } : { available: false, root: null };
    }
    const names = new Set();
    for (const [backend, installation] of Object.entries(installations)) {
      if (!installation.available) continue;
      const current = layout(backend, installation.root);
      for (const models of [current.sharedModels, path.join(current.comfyRoot, 'models')]) {
        try {
          const files = await readdir(path.join(models, 'checkpoints'));
          for (const file of files) if (/\.(safetensors|ckpt)$/i.test(file)) names.add(file);
        } catch { /* A backend can use a custom workflow without a built-in checkpoint. */ }
      }
    }
    checkpoints = [...names].sort();
  }

  function state() {
    return {
      selectedBackend: selectedBackend(),
      running,
      starting,
      managed,
      external: running && !managed,
      runningBackend: runningBackend && runningVideoProfile === 'wan22' ? 'cuda' : runningBackend,
      runningVideoProfile,
      endpoint: ENDPOINT,
      installations,
      checkpoints,
      defaultCheckpoint: checkpoints.includes('DreamShaper8_LCM.safetensors') ? 'DreamShaper8_LCM.safetensors' : checkpoints[0] || '',
      error: lastError || null,
      logTail: log.slice(-3000),
    };
  }

  async function endpointReady() {
    const endpoint = String(process.env.CONTENT_ENGINE_COMFY_BASE_URL || ENDPOINT).replace(/\/+$/, '');
    try {
      const response = await fetch(`${endpoint}/system_stats`, { signal: AbortSignal.timeout(1500) });
      return response.ok;
    } catch {
      return false;
    }
  }

  async function checkLtxCompatibility() {
    const node = 'ContentEngineLTXVDecodeCPU';
    const endpoint = String(process.env.CONTENT_ENGINE_COMFY_BASE_URL || ENDPOINT).replace(/\/+$/, '');
    const report = { registered: false, endpoint, node, httpStatus: null, logTail: log.slice(-12000) };
    try {
      const response = await fetch(`${endpoint}/object_info/${node}`, { signal: AbortSignal.timeout(6000) });
      report.httpStatus = response.status;
      const text = await response.text();
      let payload = null;
      try { payload = JSON.parse(text); } catch { /* Error pages are reported by status below. */ }
      report.registered = response.ok && Boolean(payload?.[node]);
      report.message = report.registered
        ? `${node} is registered at ${endpoint}. The LTX compatibility extension loaded successfully.`
        : `ComfyUI responded at ${endpoint}, but ${node} is not registered (HTTP ${response.status}${text.trim() === '{}' ? ', empty object' : ''}). This is the exact cause of an invalid_prompt HTTP 400. Install/reload content_engine_ltx on this runtime and check the startup log below. If ComfyUI was already running from an earlier launch, close it completely and start again from Content Engine: custom nodes register only at ComfyUI startup.`;
      if (!report.registered && !response.ok) report.detail = text.slice(0, 1200);
    } catch (error) {
      report.httpStatus = 0;
      report.message = `No ComfyUI endpoint is reachable at ${endpoint}: ${error.message}. Start ComfyUI, then check again. If it exits on startup, the log below should show the import or backend failure.`;
    }
    const backend = selectedBackend();
    const installation = installations[backend];
    if (backend === 'directml' && installation?.available) {
      const comfyRoot = layout(backend, installation.root).comfyRoot;
      const version = await readComfyUiVersion(comfyRoot);
      if (version && version !== PINNED_COMFY_VERSION) {
        report.comfyVersionMismatch = { found: version, pinned: PINNED_COMFY_VERSION };
        report.message += ` The managed DirectML ComfyUI source is version ${version}, but Content Engine is pinned to ComfyUI ${PINNED_COMFY_VERSION}: newer ComfyUI releases (such as 0.48.2) removed the --directml backend, and torch-directml 0.2.5 only supports torch 2.4.1. Click Verify DirectML installation (or Install DirectML + model) to move this source aside as a backup and install the pinned runtime automatically; downloaded models are kept.`;
      } else if (await ltxCoordinatePatchNeeded(comfyRoot)) {
        report.directmlPatchPending = true;
        report.message += ' The managed DirectML LTX coordinate compatibility patch is not applied yet; Content Engine repairs the file and relaunches its own managed runtime the next time ComfyUI is started for LTX.';
      }
    }
    return report;
  }

  async function assertLtxCompatibility() {
    const report = await checkLtxCompatibility();
    if (!report.registered) throw new Error(`${report.message} Startup log: ${report.logTail.slice(-2000)}`);
    return report;
  }

  // A ComfyUI started by an earlier Content Engine launch can survive a crash or forced exit and
  // keep port 8188 busy. It loaded custom nodes before the extension was synced, so adopting it
  // would keep failing with the same HTTP 400 forever. Stop it ONLY when its command line proves
  // it is our own managed runtime (managed venv Python); external services stay untouched.
  async function stopOrphanedManagedComfy() {
    const endpoint = String(process.env.CONTENT_ENGINE_COMFY_BASE_URL || ENDPOINT).replace(/\/+$/, '');
    const managedPythonPaths = [];
    for (const root of roots()) for (const backend of BACKENDS) managedPythonPaths.push(layout(backend, root).python);
    const pid = managedComfyProcessId(endpoint, managedPythonPaths);
    if (!pid) return false;
    capture(`Stopping orphaned managed ComfyUI process ${pid} on ${endpoint} so the synced LTX extension loads on relaunch.`);
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    for (let attempt = 0; attempt < 60 && await endpointReady(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return !(await endpointReady());
  }

  // "Check LTX compatibility" self-heals our own stale managed runtime: if the responding
  // process is the managed venv ComfyUI without the extension (started before it was synced, or
  // by an earlier app version), reclaim and relaunch it through the synced managed path. A truly
  // external runtime is left untouched and simply reported as-is.
  async function repairLtxCompatibility() {
    const initial = await checkLtxCompatibility();
    const backend = selectedBackend();
    const installation = installations[backend];
    const current = installation?.available ? layout(backend, installation.root) : null;
    const patchesNeeded = Boolean(current) && backend === 'directml'
      && (await ltxCoordinatePatchNeeded(current.comfyRoot));
    if (initial.registered && !patchesNeeded) return initial;
    if (!(await endpointReady())) return initial;
    if (!current) return initial;
    if (managed && child) {
      await stop();
    } else if (!(await stopOrphanedManagedComfy())) {
      return initial; // Genuine external runtime: never killed or modified.
    }
    try {
      await start(backend, 'auto', { ensureLtx: true });
    } catch (error) {
      const failed = await checkLtxCompatibility();
      failed.detail = error.message;
      return failed;
    }
    return checkLtxCompatibility();
  }

  async function requiresLtxCompatibility(videoModel) {
    if (['ltx2b', 'ltx13b'].includes(videoModel)) return true;
    const workflow = process.env.CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW;
    if (!workflow) return false;
    try {
      // Only require our extension for workflows that actually use any of its nodes;
      // unrelated third-party graphs (including vendor LTX-2.3/2.5 graphs) must not be blocked.
      return workflowUsesContentEngineNodes(await readFile(workflow, 'utf8'));
    } catch {
      return false;
    }
  }

  function capture(chunk) {
    log = `${log}${chunk}`.slice(-40000);
  }

  function portListening() {
    return new Promise((resolve) => {
      const socket = net.createConnection({ host: '127.0.0.1', port: 8188 });
      socket.setTimeout(250);
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('timeout', () => { socket.destroy(); resolve(false); });
      socket.once('error', () => resolve(false));
    });
  }

  async function stop() {
    const current = child;
    if (current) {
      if (current.exitCode === null) {
        const exited = new Promise((resolve) => current.once('exit', resolve));
        let signalled = true;
        if (process.platform === 'win32') signalled = spawnSync('taskkill', ['/pid', String(current.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).status === 0;
        else signalled = current.kill('SIGTERM');
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
        if (current.exitCode === null) {
          // Keep the child handle and running state: a zombie still holds port 8188,
          // so never claim 'stopped' when the kill did not take.
          lastError = signalled
            ? `ComfyUI (PID ${current.pid}) did not exit within 5 seconds; it may still hold port 8188.`
            : `ComfyUI (PID ${current.pid}) could not be stopped.`;
          throw new Error(lastError);
        }
      }
      child = null;
    }
    // HTTP can reject requests while the Windows listener is still closing.
    // Backend changes must wait for the socket itself, not only /system_stats.
    for (let attempt = 0; managed && attempt < 50 && await portListening(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    running = false;
    managed = false;
    runningBackend = null;
    runningVideoProfile = 'default';
    starting = false;
    return state();
  }

  // Concurrent start() calls share one in-flight launch instead of each spawning a
  // server that would collide on port 8188.
  let launching = null;
  function start(backend = selectedBackend(), videoModel = 'auto', options = {}) {
    if (launching) return launching;
    launching = startService(backend, videoModel, options).finally(() => { launching = null; });
    return launching;
  }

  async function startService(backend, videoModel, options = {}) {
    if (!BACKENDS.has(backend)) throw new Error('Choose DirectML or CPU for the local ComfyUI backend.');
    if (!['auto', 'ltx2b', 'ltx13b', 'wan22'].includes(videoModel)) throw new Error('Unknown local video model.');
    const wan = videoModel === 'wan22';
    if (wan) backend = 'directml'; // Use the managed ComfyUI installation with an isolated CUDA torch stack.
    const videoProfile = wan || videoModel === 'ltx13b' ? videoModel : 'default';
    const ltxCompatibilityRequired = !wan && await requiresLtxCompatibility(videoModel);
    // The manual Start button passes ensureLtx so the managed runtime is repaired/installed with
    // our extension even though 'auto' cannot know whether an LTX production will follow.
    const verifyLtx = ltxCompatibilityRequired || (!wan && options.ensureLtx === true);
    const installation = installations[backend];
    const current = installation?.available ? layout(backend, installation.root) : null;
    // The managed DirectML runtime is pinned to one ComfyUI release: its DirectML compatibility
    // patches and torch-directml 0.2.5 are only tested against it. A manually upgraded ComfyUI
    // source (e.g. 0.48.2) must be replaced by the installer instead of launched half-working.
    if (!wan && backend === 'directml' && current) {
      const installedVersion = await readComfyUiVersion(current.comfyRoot);
      if (installedVersion && installedVersion !== PINNED_COMFY_VERSION) {
        throw new Error(`ComfyUI at ${current.comfyRoot} is version ${installedVersion}, but Content Engine's managed DirectML runtime is pinned to ComfyUI ${PINNED_COMFY_VERSION}: newer ComfyUI releases (for example 0.48.2) removed the --directml backend and torch-directml 0.2.5 only supports torch 2.4.1, so the DirectML compatibility patches target only the pinned build. Open AI provider setup and click "Verify DirectML installation" (or "Install DirectML + model") — the installer moves this ${installedVersion} source and its venv aside as timestamped backups, installs the pinned ${PINNED_COMFY_VERSION} runtime and rebuilds its isolated Python environment, keeping your downloaded models.`);
      }
    }
    const endpoint = String(process.env.CONTENT_ENGINE_COMFY_BASE_URL || ENDPOINT).replace(/\/+$/, '');
    const managedEndpoint = endpoint === ENDPOINT;
    const unconfirmedPatchError = () => new Error(`The managed DirectML runtime at ${current?.comfyRoot} is missing the LTX 5D-coordinate compatibility patch, and the ComfyUI answering at ${endpoint} could not be identified as Content Engine's own managed process, so it was not stopped. Close that ComfyUI completely (end the python.exe listening on port 8188 in Task Manager), then start again from Content Engine so the patched runtime is launched; otherwise sampling will fail with "the dimesion of at::Tensor must be 4 or lower, but got 5".`);
    // An already-running managed ComfyUI keeps whatever modules it imported at startup. If this
    // installation's DirectML compatibility patches are still missing on disk (an older app
    // version provisioned it, or it was adopted before a patch existed), the running process
    // cannot pick them up until relaunched. Detect that before deciding to reuse the endpoint.
    const patchesNeedRestart = Boolean(current) && managedEndpoint && !wan && backend === 'directml' && (
      await ltxCoordinatePatchNeeded(current.comfyRoot)
      || (videoProfile === 'ltx13b' && await directml13bPatchNeeded(current.comfyRoot))
    );
    if (running && runningBackend === backend && runningVideoProfile === videoProfile) {
      let proceed = false;
      if (patchesNeedRestart) {
        if (managed && child) {
          proceed = true;
        } else {
          const reclaimed = await stopOrphanedManagedComfy();
          if (!reclaimed) throw unconfirmedPatchError();
          if (running) await stop();
          proceed = true;
        }
      }
      if (verifyLtx) {
        // A ComfyUI started earlier without this requirement (an older build, or a runtime that
        // booted before the extension existed) or an adopted endpoint may be missing our
        // extension. Verify before reusing it; otherwise stop only our own managed runtime and
        // relaunch below, which syncs it first.
        const report = await checkLtxCompatibility();
        if (!report.registered) {
          if (managed && child) {
            proceed = true;
          } else {
            const reclaimed = await stopOrphanedManagedComfy();
            if (!reclaimed) {
              if (ltxCompatibilityRequired) throw new Error(`${report.message} Startup log: ${report.logTail.slice(-2000)}`);
              return state(); // A genuine external endpoint is never killed; report it untouched.
            }
            if (running) await stop();
            proceed = true;
          }
        }
      }
      if (!proceed) return state();
    }
    if (child || running) await stop();
    if (await endpointReady()) {
      let reclaimed = false;
      let missingReport = null;
      if (verifyLtx) {
        const report = await checkLtxCompatibility();
        if (!report.registered) missingReport = report;
      }
      if (missingReport || patchesNeedRestart) {
        reclaimed = await stopOrphanedManagedComfy();
        if (!reclaimed && missingReport && ltxCompatibilityRequired) throw new Error(`${missingReport.message} Startup log: ${missingReport.logTail.slice(-2000)}`);
        if (!reclaimed && patchesNeedRestart) throw unconfirmedPatchError();
      }
      if (!reclaimed) {
        running = true;
        managed = false;
        runningBackend = null;
        runningVideoProfile = videoProfile;
        lastError = '';
        // Preserve the external endpoint we just adopted. Overwriting it with the managed
        // default would make diagnostics and subsequent productions contact another runtime.
        return state();
      }
    }

    if (!installation?.available || !current) {
      throw new Error(`${backend === 'directml' ? 'DirectML' : 'CPU'} ComfyUI is not installed in a recognized local-services folder. Install it there, set the local installation folder, or connect an external ComfyUI endpoint.`);
    }
    // Every managed DirectML/CPU runtime we launch carries the bundled extension, so the manual
    // Start button and image-only productions leave ComfyUI ready for LTX instead of starting a
    // runtime that can never satisfy an LTX prompt until it is restarted. The requirement flag
    // above still controls the strict startup assertion; unrelated external graphs stay untouched.
    await syncRequiredLtxExtension({ engineRoot, current, ltxCompatibilityRequired: !wan });
    const output = path.join(dataRoot, 'comfy-output');
    await mkdir(output, { recursive: true });
    const args = wan ? [
      '-c', 'import sys,runpy; sys.path[:0]=[sys.argv.pop(1),"."]; sys.argv[0]="main.py"; runpy.run_path("main.py",run_name="__main__")',
      path.join(current.root, 'wan-cuda'), '--fp16-unet', '--disable-smart-memory',
    ] : ['main.py', backend === 'directml' ? '--directml' : '--cpu'];
    const adapter = process.env.CONTENT_ENGINE_DIRECTML_ADAPTER;
    if (wan && process.env.CONTENT_ENGINE_WAN_CPU_VAE === '1') args.push('--cpu-vae');
    if (!wan && backend === 'directml' && /^\d+$/.test(adapter)) args.push(adapter);
    if (!wan && backend === 'directml') args.push('--use-split-cross-attention');
    if (backend === 'directml' && videoProfile === 'ltx13b') args.push('--lowvram', '--fp32-unet');
    if (backend === 'directml' && existsSync(current.sharedModels)) {
      const modelConfiguration = path.join(dataRoot, 'comfy-directml-models.yaml');
      const modelPath = current.sharedModels.replace(/\\/g, '/').replace(/'/g, "''");
      await writeFile(modelConfiguration, `content_engine:\n  base_path: '${modelPath}'\n  checkpoints: checkpoints\n  text_encoders: text_encoders\n  diffusion_models: diffusion_models\n  vae: vae\n`);
      args.push('--extra-model-paths-config', modelConfiguration);
    }
    // EXPERIMENTAL VRAM offload preset — see AMD-SETUP.md "VRAM & speed profiles". Unverified on
    // real hardware; the default '' / 'speed' values change nothing below.
    args.push(...vramProfileArgs(process.env.CONTENT_ENGINE_COMFY_VRAM_PROFILE, args));
    args.push('--listen', '127.0.0.1', '--port', '8188', '--output-directory', output);

    log = '';
    lastError = '';
    starting = true;
    managed = true;
    runningBackend = backend;
    runningVideoProfile = videoProfile;
    if (!wan && backend === 'directml') {
      // Managed DirectML installs created before a compatibility patch existed (or outside the
      // installer) would fail mid-sampling with "the dimesion of at::Tensor must be 4 or lower,
      // but got 5". Re-check and repair the same pinned patches the LTX installer applies before
      // every managed DirectML launch; an unexpected ComfyUI build is logged, never blocked here.
      try {
        const coordinates = await applyLtxCoordinatePatch(current.comfyRoot, capture);
        if (coordinates === 'missing' || coordinates === 'unrecognized') capture(`DirectML LTX coordinate patch could not be applied (${coordinates}); this ComfyUI build differs from the pinned 0.3.57 runtime, so 5D tensor operations may still fail on DirectML.`);
      } catch (error) {
        capture(`DirectML LTX coordinate patch failed: ${error.message}`);
      }
      if (videoProfile === 'ltx13b') {
        try {
          const distilled = await applyDirectml13bPatch(current.comfyRoot, capture);
          if (distilled === 'missing' || distilled === 'unrecognized') capture(`DirectML 13B compatibility patch could not be applied (${distilled}).`);
        } catch (error) {
          capture(`DirectML 13B compatibility patch failed: ${error.message}`);
        }
      }
    }
    const launched = spawn(current.python, args, { cwd: current.comfyRoot, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child = launched;
    launched.stdout.on('data', capture);
    launched.stderr.on('data', capture);
    launched.on('error', (error) => { lastError = error.message; });
    launched.on('exit', (code) => {
      if (child !== launched) return;
      child = null;
      running = false;
      starting = false;
      managed = false;
      runningBackend = null;
      runningVideoProfile = 'default';
      if (code) lastError = `ComfyUI stopped with code ${code}. ${log.slice(-1200)}`;
    });

    try {
      let ready = false;
      for (let attempt = 0; attempt < 360; attempt += 1) {
        if (launched.exitCode !== null) throw new Error(lastError || `ComfyUI stopped with code ${launched.exitCode}.\n${log.slice(-2500)}`);
        if (await endpointReady()) { ready = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!ready) throw new Error(`ComfyUI did not become ready.\n${log.slice(-2500)}`);
      const cleanLog = log.replace(/\u001b\[[0-9;]*m/g, '');
      const expectedDevice = wan ? 'Device: cuda' : backend === 'directml' ? 'Device: privateuseone' : 'Device: cpu';
      if (!cleanLog.includes(expectedDevice)) throw new Error(`ComfyUI did not confirm ${expectedDevice}.\n${cleanLog.slice(-2500)}\n${wan ? 'Wan 2.2 needs an NVIDIA CUDA device; on AMD Radeon hardware use LTX AI video or a ROCm/Vulkan ComfyUI endpoint instead.' : ''}`);
      if (ltxCompatibilityRequired) await assertLtxCompatibility();
      running = true;
      starting = false;
      if (!wan) process.env.CONTENT_ENGINE_COMFY_DEVICE = backend;
      process.env.CONTENT_ENGINE_COMFY_BASE_URL = ENDPOINT;
      if (!process.env.CONTENT_ENGINE_COMFY_CHECKPOINT && state().defaultCheckpoint) process.env.CONTENT_ENGINE_COMFY_CHECKPOINT = state().defaultCheckpoint;
      return state();
    } catch (error) {
      // The startup failure must surface even if cleanup also fails.
      await stop().catch(() => {});
      lastError = error.message;
      throw error;
    }
  }

  return { initialize, start, stop, state, checkLtxCompatibility, repairLtxCompatibility };
}
