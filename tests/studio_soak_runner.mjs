import { spawn, spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { appendFile, copyFile, mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [command = 'start', ...argv] = process.argv.slice(2);
const options = {};
for (let index = 0; index < argv.length; index += 1) {
  const key = argv[index];
  if (!key.startsWith('--')) throw new Error(`Unexpected argument: ${key}`);
  options[key.slice(2)] = argv[index + 1]?.startsWith('--') || argv[index + 1] === undefined ? true : argv[++index];
}
if (!options['run-root']) throw new Error('Use --run-root <directory> for every soak command.');
const runRoot = path.resolve(root, String(options['run-root']));
const statePath = path.join(runRoot, 'soak-state.json');
const telemetryPath = path.join(runRoot, 'telemetry.jsonl');
const reportJsonPath = path.join(runRoot, 'soak-report.json');
const reportMarkdownPath = path.join(runRoot, 'soak-report.md');
const dataDir = path.join(runRoot, 'data');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => new Date().toISOString();

function positiveNumber(value, fallback, name) {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be a positive number.`);
  return parsed;
}

function positiveInteger(value, fallback, name) {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive whole number.`);
  return parsed;
}

async function exists(target) {
  try { await stat(target); return true; } catch { return false; }
}

async function readJson(target) {
  return JSON.parse(await readFile(target, 'utf8'));
}

async function atomicJson(target, value) {
  const temporary = `${target}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2));
  await rename(temporary, target);
}

function newConfig() {
  const model = String(options.model || 'ltx2b');
  if (!['ltx2b', 'ltx13b'].includes(model)) throw new Error('Model must be ltx2b or ltx13b.');
  return {
    model,
    minutes: positiveNumber(options.minutes, model === 'ltx13b' ? 240 : 30, 'Minutes'),
    maxJobs: options['max-jobs'] === undefined ? null : positiveInteger(options['max-jobs'], 1, 'Maximum jobs'),
    productionSeconds: positiveInteger(options['production-seconds'], 2, 'Production seconds'),
    quality: String(options.quality || (model === 'ltx13b' ? 'cinema' : 'draft')),
    port: positiveInteger(options.port, 7497, 'Port'),
    telemetrySeconds: positiveNumber(options['telemetry-seconds'], 5, 'Telemetry seconds'),
    warmupSeconds: positiveNumber(options['warmup-seconds'], 60, 'Warm-up seconds'),
    maxRetriesPerJob: positiveInteger(options['max-retries'], 3, 'Maximum retries'),
    requireThermal: options['require-thermal'] === true,
    maxGpuTemperatureCelsius: options['max-gpu-temperature'] === undefined ? null : positiveNumber(options['max-gpu-temperature'], 85, 'Maximum GPU temperature'),
  };
}

async function loadState(resume) {
  if (resume) return readJson(statePath);
  if (await exists(statePath)) throw new Error(`A soak state already exists at ${statePath}. Use the resume command or a new run root.`);
  const config = newConfig();
  if (!['draft', 'cinema'].includes(config.quality)) throw new Error('Quality must be draft or cinema.');
  return {
    schema: 'content-engine/soak-state-v1', runId: randomUUID(), createdAt: now(), updatedAt: now(),
    status: 'initialized', config, accumulatedActiveSeconds: 0, sessionStartedAt: null,
    activeProjectId: null, modelInstallation: null, jobs: [], failures: [], retries: {}, events: [],
    resumeCount: 0, thermalProbe: null, cleanup: null,
  };
}

async function saveState(state) {
  state.updatedAt = now();
  await atomicJson(statePath, state);
}

function recordEvent(state, type, details = {}) {
  state.events.push({ at: now(), type, ...details });
  if (state.events.length > 2000) state.events.splice(0, state.events.length - 2000);
}

function elapsedSeconds(state) {
  return state.accumulatedActiveSeconds + (state.sessionStartedAt ? (Date.now() - Date.parse(state.sessionStartedAt)) / 1000 : 0);
}

function checkpointElapsed(state) {
  state.accumulatedActiveSeconds = elapsedSeconds(state);
  state.sessionStartedAt = state.status === 'running' ? now() : null;
}

function goalReached(state) {
  const elapsedGoal = elapsedSeconds(state) >= state.config.minutes * 60;
  const jobGoal = state.config.maxJobs !== null && state.jobs.length >= state.config.maxJobs;
  return elapsedGoal || jobGoal;
}

function listening(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(400);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
  });
}

function thermalProbe() {
  const errors = [];
  const nvapi = spawnSync('python', [path.join(root, 'tests', 'nvidia_thermal_probe.py')], {
    encoding: 'utf8', timeout: 10000, windowsHide: true,
  });
  if (nvapi.status === 0) {
    try {
      const probe = JSON.parse(nvapi.stdout);
      if (probe.available === true && Number.isFinite(probe.temperatureCelsius)) return probe;
      errors.push(`NVAPI: ${probe.error || 'no readable temperature sensors'}`);
    } catch (error) {
      errors.push(`NVAPI: invalid JSON output (${error.message})`);
    }
  } else {
    errors.push(`NVAPI: ${(nvapi.stderr || nvapi.error?.message || `probe exited with ${nvapi.status}`).trim()}`);
  }

  const result = spawnSync('nvidia-smi', ['--query-gpu=name,temperature.gpu,utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'], {
    encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  if (result.status === 0) {
    const adapters = result.stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => {
      const [name, temperature, utilization, memoryUsed, memoryTotal] = line.split(',').map((value) => value.trim());
      return {
        name, temperatureCelsius: Number(temperature), utilizationPercent: Number(utilization),
        memoryUsedMiB: Number(memoryUsed), memoryTotalMiB: Number(memoryTotal),
      };
    }).filter((adapter) => Number.isFinite(adapter.temperatureCelsius));
    if (adapters.length) {
      return {
        available: true, source: 'nvidia-smi', adapters,
        temperatureCelsius: Math.max(...adapters.map((adapter) => adapter.temperatureCelsius)),
        nvapiError: errors[0] || null,
      };
    }
    errors.push('nvidia-smi: no readable temperature sensors');
  } else {
    errors.push(`nvidia-smi: ${(result.stderr || result.error?.message || `exited with ${result.status}`).trim()}`);
  }
  return {
    available: false, source: null, temperatureCelsius: null, errors,
    error: errors.join(' | '),
    note: 'DirectML counters remain available but are not thermal evidence. Thermal approval requires supported workstation telemetry and studio review.',
  };
}

const telemetryScript = String.raw`
$rootPid = [int]$env:CONTENT_ENGINE_SOAK_ROOT_PID
$drive = $env:CONTENT_ENGINE_SOAK_DRIVE
$all = @(Get-CimInstance Win32_Process)
$ids = New-Object 'System.Collections.Generic.List[int]'
$ids.Add($rootPid)
do {
  $added = $false
  foreach ($process in $all) {
    $pidValue = [int]$process.ProcessId
    if ($ids.Contains([int]$process.ParentProcessId) -and -not $ids.Contains($pidValue)) {
      $ids.Add($pidValue)
      $added = $true
    }
  }
} while ($added)
$running = @(Get-Process -Id $ids.ToArray() -ErrorAction SilentlyContinue)
function Samples($name) {
  try { return @(Get-Counter -Counter $name -ErrorAction Stop).CounterSamples } catch { return @() }
}
$util = @(Samples '\GPU Engine(*)\Utilization Percentage')
$dedicated = @(Samples '\GPU Process Memory(*)\Dedicated Usage')
$shared = @(Samples '\GPU Process Memory(*)\Shared Usage')
function AppTotal($samples) {
  $total = 0.0
  foreach ($sample in $samples) {
    if ($sample.InstanceName -match '^pid_(\d+)_' -and $ids.Contains([int]$Matches[1])) { $total += [double]$sample.CookedValue }
  }
  return $total
}
$utilValues = @($util | ForEach-Object { [double]$_.CookedValue })
$disk = Get-PSDrive -Name $drive
$operatingSystem = Get-CimInstance Win32_OperatingSystem
[pscustomobject]@{
  processCount = $running.Count
  appWorkingSetBytes = ($running | Measure-Object WorkingSet64 -Sum).Sum
  appPrivateMemoryBytes = ($running | Measure-Object PrivateMemorySize64 -Sum).Sum
  appHandleCount = ($running | Measure-Object HandleCount -Sum).Sum
  systemTotalCommitBytes = [double]$operatingSystem.TotalVirtualMemorySize * 1024
  systemFreeCommitBytes = [double]$operatingSystem.FreeVirtualMemory * 1024
  gpuEngineUtilizationPercent = ($utilValues | Measure-Object -Sum).Sum
  gpuEngineMaxPercent = ($utilValues | Measure-Object -Maximum).Maximum
  appGpuEngineUtilizationPercent = AppTotal $util
  gpuDedicatedUsageBytes = ($dedicated | Measure-Object CookedValue -Sum).Sum
  gpuSharedUsageBytes = ($shared | Measure-Object CookedValue -Sum).Sum
  appGpuDedicatedUsageBytes = AppTotal $dedicated
  appGpuSharedUsageBytes = AppTotal $shared
  diskFreeBytes = $disk.Free
  diskUsedBytes = $disk.Used
  adapters = @(Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion)
} | ConvertTo-Json -Depth 4 -Compress
`;

async function sampleTelemetry(state) {
  const sample = {
    at: now(), elapsedActiveSeconds: elapsedSeconds(state),
    systemTotalMemoryBytes: os.totalmem(), systemFreeMemoryBytes: os.freemem(),
    systemLoadAverage: os.loadavg()[0], cpuCount: os.cpus().length,
  };
  if (state.serverPid) {
    const result = spawnSync('powershell', ['-NoProfile', '-Command', telemetryScript], {
      encoding: 'utf8', timeout: 20000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
      env: {
        ...process.env,
        CONTENT_ENGINE_SOAK_ROOT_PID: String(state.serverPid),
        CONTENT_ENGINE_SOAK_DRIVE: path.parse(runRoot).root.replace(/[:\\]/g, ''),
      },
    });
    if (result.status === 0) {
      try { Object.assign(sample, JSON.parse(result.stdout)); }
      catch (error) { sample.telemetryError = `Invalid PowerShell telemetry: ${error.message}`; }
    } else {
      sample.telemetryError = (result.stderr || result.error?.message || `PowerShell exited with ${result.status}`).trim().slice(-1200);
    }
  }
  const thermal = thermalProbe();
  state.thermalProbe = thermal;
  sample.gpuTemperatureCelsius = thermal.available ? thermal.temperatureCelsius : null;
  sample.gpuThermalSource = thermal.available ? thermal.source : null;
  sample.gpuThermalAdapters = thermal.available ? thermal.adapters || [] : [];
  if (!thermal.available) sample.thermalProbeError = thermal.error || 'No supported GPU temperature source is available.';
  await appendFile(telemetryPath, `${JSON.stringify(sample)}\n`);
  return sample;
}

async function readTelemetry() {
  try {
    return (await readFile(telemetryPath, 'utf8')).split(/\r?\n/).filter(Boolean).flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  } catch { return []; }
}

function numbers(samples, key) {
  return samples.map((sample) => sample[key]).filter((value) => Number.isFinite(value));
}

function metricSummary(samples, key) {
  const values = numbers(samples, key);
  if (!values.length) return null;
  return {
    minimum: Math.min(...values), maximum: Math.max(...values),
    average: values.reduce((sum, value) => sum + value, 0) / values.length,
    first: values[0], last: values.at(-1), samples: values.length,
  };
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function memoryTrend(samples, warmupSeconds) {
  const eligible = samples.filter((sample) => sample.elapsedActiveSeconds >= warmupSeconds && Number.isFinite(sample.appWorkingSetBytes));
  if (eligible.length < 4) return { assessed: false, reason: 'At least four post-warm-up process-memory samples are required.' };
  const first = median(eligible.slice(0, Math.min(5, Math.floor(eligible.length / 2))).map((sample) => sample.appWorkingSetBytes));
  const last = median(eligible.slice(-Math.min(5, Math.floor(eligible.length / 2))).map((sample) => sample.appWorkingSetBytes));
  const growthRatio = first > 0 ? (last - first) / first : null;
  return { assessed: true, baselineBytes: first, finalBytes: last, growthRatio, warning: growthRatio !== null && growthRatio > 0.10, note: 'A trend warning requires investigation; it is not proof of a leak.' };
}

function formatBytes(value) {
  return Number.isFinite(value) ? `${(value / 1024 ** 3).toFixed(2)} GiB` : 'Unavailable';
}

function thermalEvidence(samples, config) {
  const temperatureCelsius = metricSummary(samples, 'gpuTemperatureCelsius');
  const observedSamples = samples.filter((sample) => Number.isFinite(sample.gpuTemperatureCelsius));
  const limit = Number.isFinite(config.maxGpuTemperatureCelsius) ? config.maxGpuTemperatureCelsius : null;
  const required = config.requireThermal === true || limit !== null;
  const withinLimit = limit === null || !temperatureCelsius ? null : temperatureCelsius.maximum <= limit;
  const accepted = required ? Boolean(temperatureCelsius) && withinLimit !== false : null;
  const latest = observedSamples.at(-1);
  return {
    required,
    accepted,
    status: !temperatureCelsius
      ? 'not-assessed-unavailable-thermal-telemetry'
      : accepted === false
        ? 'failed-configured-thermal-acceptance'
        : 'telemetry-available-review-required',
    samples: observedSamples.length,
    temperatureCelsius,
    sources: [...new Set(observedSamples.map((sample) => sample.gpuThermalSource).filter(Boolean))],
    adapters: latest?.gpuThermalAdapters || [],
    configuredMaximumCelsius: limit,
    withinConfiguredLimit: withinLimit,
    errors: samples.filter((sample) => sample.thermalProbeError).map((sample) => ({ at: sample.at, error: sample.thermalProbeError })).slice(-20),
    approvalLimitations: 'An engineering temperature limit is not manufacturer or studio thermal authorization. Sustained target-model testing and workstation review remain required.',
  };
}

async function generateReport(state) {
  const samples = await readTelemetry();
  const thermal = thermalEvidence(samples, state.config);
  const telemetry = {
    samples: samples.length,
    systemFreeMemoryBytes: metricSummary(samples, 'systemFreeMemoryBytes'),
    systemFreeCommitBytes: metricSummary(samples, 'systemFreeCommitBytes'),
    appWorkingSetBytes: metricSummary(samples, 'appWorkingSetBytes'),
    appPrivateMemoryBytes: metricSummary(samples, 'appPrivateMemoryBytes'),
    appHandleCount: metricSummary(samples, 'appHandleCount'),
    gpuTemperatureCelsius: thermal.temperatureCelsius,
    appGpuEngineUtilizationPercent: metricSummary(samples, 'appGpuEngineUtilizationPercent'),
    appGpuDedicatedUsageBytes: metricSummary(samples, 'appGpuDedicatedUsageBytes'),
    appGpuSharedUsageBytes: metricSummary(samples, 'appGpuSharedUsageBytes'),
    diskFreeBytes: metricSummary(samples, 'diskFreeBytes'),
    memoryTrend: memoryTrend(samples, state.config.warmupSeconds),
    telemetryErrors: samples.filter((sample) => sample.telemetryError).map((sample) => ({ at: sample.at, error: sample.telemetryError })).slice(-20),
  };
  const goal = goalReached(state);
  const report = {
    schema: 'content-engine/soak-report-v1', runId: state.runId, generatedAt: now(),
    status: state.status, goalReached: goal, elapsedActiveSeconds: elapsedSeconds(state),
    configuration: state.config,
    workload: {
      attemptedJobs: state.jobs.length + state.failures.length,
      completedJobs: state.jobs.length, failedJobs: state.failures.length,
      completedShots: state.jobs.reduce((sum, job) => sum + job.shots, 0),
      completedNativeFrames: state.jobs.reduce((sum, job) => sum + job.nativeFrames, 0),
      resumeCount: state.resumeCount,
      retries: state.retries,
      continuityReviewJobs: state.jobs.filter((job) => job.continuityStatus === 'review').length,
      firstMaster: state.jobs[0]?.masterCopy || null,
      lastMaster: state.jobs.at(-1)?.masterCopy || null,
    },
    telemetry,
    thermalAssessment: thermal.status,
    thermalEvidence: thermal,
    thermalProbe: state.thermalProbe,
    creativeApprovalStatus: 'not-assessed-human-frame-and-motion-review-required',
    nativeLongFormCoverage: state.config.productionSeconds >= 300 && state.jobs.length > 0,
    failures: state.failures,
    cleanup: state.cleanup,
    jobs: state.jobs,
  };
  await writeFile(reportJsonPath, JSON.stringify(report, null, 2));
  const memory = telemetry.memoryTrend;
  const temperature = thermal.temperatureCelsius;
  const formatTemperature = (value) => Number.isFinite(value) ? `${value.toFixed(1)} °C` : 'Unavailable';
  const markdown = `# Content Engine native GPU soak report\n\n` +
    `**Run:** ${state.runId}  \n**Status:** ${state.status}  \n**Goal reached:** ${goal ? 'yes' : 'no'}  \n` +
    `**Model:** ${state.config.model}  \n**Active soak time:** ${(elapsedSeconds(state) / 60).toFixed(1)} / ${state.config.minutes} minutes  \n` +
    `**Production length:** ${state.config.productionSeconds} seconds at ${state.config.quality} quality\n\n` +
    `This report measures technical workload behavior. It is not creative approval or proof of long-form quality.\n\n` +
    `## Workload\n\n| Metric | Value |\n|---|---:|\n` +
    `| Completed jobs | ${state.jobs.length} |\n| Failed jobs | ${state.failures.length} |\n| Completed shots | ${report.workload.completedShots} |\n` +
    `| Native frames | ${report.workload.completedNativeFrames} |\n| Resumes | ${state.resumeCount} |\n| Continuity-review jobs | ${report.workload.continuityReviewJobs} |\n\n` +
    `## Telemetry\n\n| Metric | First | Maximum | Last |\n|---|---:|---:|---:|\n` +
    `| Application working set | ${formatBytes(telemetry.appWorkingSetBytes?.first)} | ${formatBytes(telemetry.appWorkingSetBytes?.maximum)} | ${formatBytes(telemetry.appWorkingSetBytes?.last)} |\n` +
    `| Application private commit | ${formatBytes(telemetry.appPrivateMemoryBytes?.first)} | ${formatBytes(telemetry.appPrivateMemoryBytes?.maximum)} | ${formatBytes(telemetry.appPrivateMemoryBytes?.last)} |\n` +
    `| Application handles | ${telemetry.appHandleCount?.first ?? 'Unavailable'} | ${telemetry.appHandleCount?.maximum ?? 'Unavailable'} | ${telemetry.appHandleCount?.last ?? 'Unavailable'} |\n` +
    `| Free physical RAM | ${formatBytes(telemetry.systemFreeMemoryBytes?.first)} | ${formatBytes(telemetry.systemFreeMemoryBytes?.maximum)} | ${formatBytes(telemetry.systemFreeMemoryBytes?.last)} |\n` +
    `| Free system commit | ${formatBytes(telemetry.systemFreeCommitBytes?.first)} | ${formatBytes(telemetry.systemFreeCommitBytes?.maximum)} | ${formatBytes(telemetry.systemFreeCommitBytes?.last)} |\n` +
    `| Application dedicated GPU memory | ${formatBytes(telemetry.appGpuDedicatedUsageBytes?.first)} | ${formatBytes(telemetry.appGpuDedicatedUsageBytes?.maximum)} | ${formatBytes(telemetry.appGpuDedicatedUsageBytes?.last)} |\n` +
    `| Free disk | ${formatBytes(telemetry.diskFreeBytes?.first)} | ${formatBytes(telemetry.diskFreeBytes?.maximum)} | ${formatBytes(telemetry.diskFreeBytes?.last)} |\n` +
    `| Telemetry samples | ${samples.length} |  |  |\n\n` +
    `**Memory trend:** ${memory.assessed ? `${(memory.growthRatio * 100).toFixed(1)}%; ${memory.warning ? 'investigation warning' : 'no 10% trend warning'}` : memory.reason}  \n` +
    `**Thermal assessment:** ${thermal.status}.  \n` +
    `**Observed GPU temperature:** ${formatTemperature(temperature?.minimum)} to ${formatTemperature(temperature?.maximum)} across ${thermal.samples} samples.  \n` +
    `**Thermal source:** ${thermal.sources.join(', ') || 'Unavailable'}.  \n` +
    `**Configured engineering maximum:** ${thermal.configuredMaximumCelsius === null ? 'None' : `${thermal.configuredMaximumCelsius} °C`}; within limit: ${thermal.withinConfiguredLimit === null ? 'not assessed' : thermal.withinConfiguredLimit ? 'yes' : 'no'}.  \n` +
    `**Approval limitation:** ${thermal.approvalLimitations}\n\n` +
    `## Limits and required review\n\n` +
    `- Human frame and motion review is still required. Automated continuity screening is not identity or cinema-quality certification.\n` +
    `- Five-minute native coverage: ${report.nativeLongFormCoverage ? 'performed by at least one completed long-form job' : 'not performed by this run'}.\n` +
    `- Managed service cleanup: ${state.cleanup?.servicesStopped ? 'verified' : 'not verified'}.\n` +
    `- A memory-trend warning requires investigation and is not, by itself, proof of a leak.\n`;
  await writeFile(reportMarkdownPath, markdown);
  return report;
}

let server;
const api = () => `http://127.0.0.1:${state.config.port}`;
let state;

async function request(route, method = 'GET', body) {
  const response = await fetch(`${api()}${route}`, {
    method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${method} ${route}: ${JSON.stringify(data)}`);
  return data;
}

async function waitForApi() {
  for (let attempt = 0; attempt < 160; attempt += 1) {
    try { return await request('/api/content-engine/providers'); } catch { await delay(250); }
  }
  throw new Error('Content Engine API did not start. See server.log in the soak directory.');
}

async function launchServer() {
  const servicesRoot = path.join(root, '.local-services');
  const output = await open(path.join(runRoot, 'server.log'), 'a');
  server = spawn(process.execPath, ['server/index.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      CONTENT_ENGINE_DATA_DIR: dataDir,
      CONTENT_ENGINE_API_PORT: String(state.config.port),
      CONTENT_ENGINE_PYTHON: path.join(root, '.runtime', 'python', 'python.exe'),
      CONTENT_ENGINE_LOCAL_SERVICES_ROOT: servicesRoot,
      CONTENT_ENGINE_INSTALLER_CACHE: path.join(servicesRoot, 'downloads'),
      CONTENT_ENGINE_COMFY_BASE_URL: 'http://127.0.0.1:8188',
      CONTENT_ENGINE_COMFY_CHECKPOINT: 'DreamShaper8_LCM.safetensors',
      CONTENT_ENGINE_COMFY_DEVICE: 'directml',
      CONTENT_ENGINE_COMFY_IMAGE_WORKFLOW: '',
      CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW: '',
      CONTENT_ENGINE_COMFY_POLL_INTERVAL: '0.25',
      CONTENT_MACHINE_LLM_BASE_URL: 'https://api.openai.com/v1',
      CONTENT_MACHINE_LLM_API_KEY: '', CONTENT_MACHINE_IMAGE_API_KEY: '',
      CONTENT_ENGINE_VIDEO_API_KEY: '', CONTENT_ENGINE_AUDIO_API_KEY: '', RUNWAYML_API_SECRET: '',
      CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  server.stdout.on('data', async (chunk) => { await output.write(chunk.toString()); });
  server.stderr.on('data', async (chunk) => { await output.write(chunk.toString()); });
  server.on('close', () => { output.close().catch(() => {}); });
  state.serverPid = server.pid;
  await saveState(state);
  await waitForApi();
}

async function stopServer() {
  try { await request('/api/content-engine/local-comfy/stop', 'POST', {}); } catch { /* Active jobs or an unavailable server are handled by process-tree shutdown. */ }
  if (server && server.exitCode === null) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else server.kill('SIGTERM');
  }
  await delay(1000);
  state.cleanup = {
    checkedAt: now(),
    apiPort: state.config.port,
    apiStopped: !(await listening(state.config.port)),
    comfyStopped: !(await listening(8188)),
    servicesStopped: !(await listening(state.config.port)) && !(await listening(8188)),
  };
}

async function restartServer(reason) {
  state.resumeCount += 1;
  recordEvent(state, 'server-restart', { reason });
  await saveState(state);
  await stopServer();
  await launchServer();
}

async function readInstallation() {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try { return await request('/api/content-engine/local-video/install'); }
    catch (error) {
      lastError = error;
      if (attempt < 3) await delay(250 * (attempt + 1));
    }
  }
  throw new Error(`Could not read local model installation state: ${lastError.message}`, { cause: lastError });
}

async function ensureInstallation() {
  if (state.modelInstallation?.status === 'ready') return;
  let installation = await readInstallation();
  if (installation.status !== 'ready' || installation.videoModel !== state.config.model) {
    installation = await request('/api/content-engine/local-video/install', 'POST', { videoModel: state.config.model });
  }
  while (!['ready', 'error', 'cancelled'].includes(installation.status)) {
    await sampleTelemetry(state);
    await delay(Math.max(1000, state.config.telemetrySeconds * 1000));
    installation = await readInstallation();
  }
  if (installation.status !== 'ready' || installation.files.some((file) => file.status !== 'verified' || file.receivedBytes !== file.totalBytes)) {
    throw new Error(`Model installation failed: ${JSON.stringify(installation)}`);
  }
  state.modelInstallation = installation;
  recordEvent(state, 'model-ready', { model: state.config.model });
  await saveState(state);
}

async function createProject() {
  const jobNumber = state.jobs.length + 1;
  const created = await request('/api/content-projects', 'POST', {
    prompt: `Native GPU soak ${state.runId}, production ${jobNumber}: a crimson sailing yacht with coherent rigging travels across turquoise water at golden dawn, realistic live-action motion, no text.`,
    contentType: 'short-film', aspectRatio: '16:9', duration: state.config.productionSeconds,
    quality: state.config.quality, reviewMode: false, useAiImages: false,
    imageProvider: 'comfy', videoMode: 'ai-video', videoProvider: 'comfy', videoModel: state.config.model,
    providerFallback: false, referenceStrength: 0.85, subjectAnchorStrength: 0.20, seamBlending: false,
  });
  state.activeProjectId = created.id;
  state.activeProjectStartedAt = now();
  recordEvent(state, 'job-started', { productionId: created.id, jobNumber });
  await saveState(state);
  return created;
}

async function sha256File(target) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(target)) hash.update(chunk);
  return hash.digest('hex');
}

async function validateCompleted(project) {
  const expectedModel = state.config.model === 'ltx13b' ? 'LTX Video 13B 0.9.8 distilled' : 'LTX Video 2B 0.9.5';
  const shots = project.media?.aiVideoShots || [];
  if (project.media?.videoGenerationMode !== 'ComfyUI AI video' || project.media?.aiVideoWarnings?.length || !shots.length || shots.length !== project.package?.shots?.length) {
    throw new Error(`Native generation validation failed for ${project.id}.`);
  }
  for (const shot of shots) {
    if (shot.provider !== 'ComfyUI' || shot.model !== expectedModel || !shot.workflowIdentity || !/^[a-f0-9]{64}$/.test(shot.workflowSha256 || '') || !shot.checkpointName || !Number.isSafeInteger(shot.generationSeed) || !shot.cameraDirection || !/^[a-f0-9]{64}$/.test(shot.directionSha256 || '')) {
      throw new Error(`Provider or provenance mismatch for ${project.id}, shot ${shot.shot}.`);
    }
  }
  if (shots.length > 1 && shots.slice(1).some((shot) => !shot.referenceGuided || shot.referenceSource !== 'previous-shot-final-frame' || !shot.subjectAnchorGuided)) {
    throw new Error(`Continuity guidance missing for ${project.id}.`);
  }
  if (Math.abs(project.media.durationSeconds - state.config.productionSeconds) > 0.2) throw new Error(`Duration mismatch for ${project.id}.`);
  const projectRoot = path.join(dataDir, 'content_engine', 'projects', project.id);
  const master = path.join(projectRoot, 'master.mp4');
  const cleanMaster = path.join(projectRoot, 'clean-master.mp4');
  for (const target of [master, cleanMaster]) {
    const info = await stat(target);
    const handle = await open(target, 'r');
    const signature = Buffer.alloc(8);
    await handle.read(signature, 0, 8, 0);
    await handle.close();
    if (info.size < 1000 || signature.subarray(4, 8).toString() !== 'ftyp') throw new Error(`Invalid master: ${target}`);
  }
  const artifacts = path.join(runRoot, 'artifacts');
  await mkdir(artifacts, { recursive: true });
  const masterCopy = path.join(artifacts, `${state.jobs.length === 0 ? 'first' : 'latest'}-master.mp4`);
  await copyFile(master, masterCopy);
  return {
    productionId: project.id, startedAt: state.activeProjectStartedAt, completedAt: now(),
    status: project.status, shots: shots.length,
    nativeFrames: shots.reduce((sum, shot) => sum + (shot.generationFrames || 0), 0),
    durationSeconds: project.media.durationSeconds,
    masterBytes: (await stat(master)).size, cleanMasterBytes: (await stat(cleanMaster)).size,
    masterSha256: await sha256File(master), cleanMasterSha256: await sha256File(cleanMaster),
    masterCopy,
    continuityStatus: project.media.continuity?.status || null,
    continuityWarnings: project.media.continuityWarnings || [],
    models: [...new Set(shots.map((shot) => shot.model))],
    workflowHashes: [...new Set(shots.map((shot) => shot.workflowSha256))],
  };
}

async function runSoak(resume) {
  state = await loadState(resume);
  await mkdir(runRoot, { recursive: true });
  state.status = 'running';
  state.sessionStartedAt = now();
  state.cleanup = null;
  if (resume) {
    state.resumeCount += 1;
    recordEvent(state, 'runner-resumed');
  } else {
    state.thermalProbe = thermalProbe();
    recordEvent(state, 'runner-started');
  }
  await saveState(state);
  let restarts = 0;
  try {
    if (await listening(state.config.port) || await listening(8188)) throw new Error(`Ports ${state.config.port} and 8188 must be free before starting the soak.`);
    await launchServer();
    await ensureInstallation();
    await sampleTelemetry(state);
    let lastReport = 0;
    while (!goalReached(state) || state.activeProjectId) {
      let project;
      if (state.activeProjectId) {
        try {
          project = await request(`/api/content-projects/${state.activeProjectId}`);
          restarts = 0;
        } catch (error) {
          restarts += 1;
          if (restarts > state.config.maxRetriesPerJob) throw error;
          await restartServer(error.message);
          continue;
        }
      } else {
        project = await createProject();
      }
      if (project.status === 'completed') {
        const completed = await validateCompleted(project);
        state.jobs.push(completed);
        recordEvent(state, 'job-completed', { productionId: project.id, shots: completed.shots });
        state.activeProjectId = null;
        state.activeProjectStartedAt = null;
        delete state.retries[project.id];
        await saveState(state);
        continue;
      }
      if (project.status === 'failed' || project.status === 'cancelled') {
        const retries = state.retries[project.id] || 0;
        if (retries >= state.config.maxRetriesPerJob) throw new Error(`Production ${project.id} exceeded retry limit: ${project.error}`);
        state.retries[project.id] = retries + 1;
        recordEvent(state, 'job-retried', { productionId: project.id, reason: project.error, retry: retries + 1 });
        await request(`/api/content-projects/${project.id}/retry`, 'POST', {});
        await saveState(state);
      }
      checkpointElapsed(state);
      await saveState(state);
      if (Date.now() - lastReport > 30000) {
        await generateReport(state);
        lastReport = Date.now();
      }
      const sample = await sampleTelemetry(state);
      if (Number.isFinite(state.config.maxGpuTemperatureCelsius) && Number.isFinite(sample.gpuTemperatureCelsius) && sample.gpuTemperatureCelsius > state.config.maxGpuTemperatureCelsius) {
        throw new Error(`GPU temperature ${sample.gpuTemperatureCelsius} °C exceeded the configured ${state.config.maxGpuTemperatureCelsius} °C engineering limit.`);
      }
      console.log(`${state.config.model} · ${(elapsedSeconds(state) / 60).toFixed(1)} min · ${state.jobs.length} completed · ${project.status} · ${project.progress?.message || ''}`);
      await delay(state.config.telemetrySeconds * 1000);
    }
    checkpointElapsed(state);
    const thermal = thermalEvidence(await readTelemetry(), state.config);
    if (thermal.required && thermal.accepted !== true) {
      const observed = thermal.temperatureCelsius?.maximum;
      throw new Error(thermal.samples
        ? `Thermal acceptance failed: observed maximum ${observed} °C, configured maximum ${thermal.configuredMaximumCelsius} °C.`
        : 'Thermal acceptance failed: no valid GPU temperature samples were collected.');
    }
    state.status = state.failures.length ? 'failed' : 'passed';
    state.sessionStartedAt = null;
    recordEvent(state, 'soak-finished', { status: state.status, thermalAssessment: thermal.status });
  } catch (error) {
    checkpointElapsed(state);
    state.status = 'failed';
    state.sessionStartedAt = null;
    state.failures.push({ at: now(), message: error.stack || String(error), activeProjectId: state.activeProjectId });
    recordEvent(state, 'soak-failed', { message: error.message });
    console.error(error.stack || error);
  } finally {
    if (state) {
      await stopServer();
      await saveState(state);
      const report = await generateReport(state);
      console.log(JSON.stringify({ status: report.status, goalReached: report.goalReached, elapsedActiveSeconds: report.elapsedActiveSeconds, completedJobs: report.workload.completedJobs, failedJobs: report.workload.failedJobs, resumeCount: report.workload.resumeCount, memoryTrend: report.telemetry.memoryTrend, thermalAssessment: report.thermalAssessment, cleanup: report.cleanup, reportJsonPath, reportMarkdownPath }, null, 2));
    }
  }
}

if (command === 'start') {
  await runSoak(false);
} else if (command === 'resume') {
  await runSoak(true);
} else if (command === 'report' || command === 'status') {
  state = await loadState(true);
  const report = await generateReport(state);
  console.log(JSON.stringify(report, null, 2));
} else if (command === 'pause') {
  state = await loadState(true);
  if (state.status === 'running') {
    checkpointElapsed(state);
    state.status = 'interrupted';
    state.sessionStartedAt = null;
    recordEvent(state, 'runner-interrupted');
    await saveState(state);
  }
  const report = await generateReport(state);
  console.log(JSON.stringify({ status: report.status, goalReached: report.goalReached, completedJobs: report.workload.completedJobs, reportJsonPath, reportMarkdownPath }, null, 2));
} else {
  throw new Error('Command must be start, resume, pause, status, or report.');
}
