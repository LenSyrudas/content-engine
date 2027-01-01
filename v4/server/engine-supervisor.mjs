import { spawn, spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

function describeExecutionError(status) {
  const details = [];
  for (const message of status?.messages || []) {
    if (!Array.isArray(message) || message.length < 2 || message[0] !== 'execution_error') continue;
    const data = message[1] || {};
    const node = data.node_type || data.node_id || '';
    const header = `${data.exception_type || 'Error'}${node ? ` in ${node}` : ''}: ${String(data.exception_message || '').trim()}`;
    const traceback = (data.traceback || []).map(String).join('').slice(-1800);
    details.push(`${header}\n${traceback}`.trim());
  }
  return details.length ? details.join('\n') : JSON.stringify(status?.messages ?? status).slice(0, 1200);
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Hidden engine supervisor: starts the bundled ComfyUI 0.48.x engine headless on an app-owned
 * loopback port, with app-owned model paths and input/output/temp folders. Never exposed as a
 * user-configurable service.
 */
export function createEngineSupervisor({
  dataRoot, runtime, fetchImpl = (...args) => fetch(...args), spawnImpl = spawn,
  readyTimeoutMs = 300000, pollMs = 500, lowVram = process.env.CONTENT_ENGINE_LOW_VRAM === '1',
}) {
  if (!dataRoot) throw new Error('createEngineSupervisor requires dataRoot.');
  if (!runtime) throw new Error('createEngineSupervisor requires a runtime.');
  let lowVramMode = Boolean(lowVram);
  const v4Root = path.join(dataRoot, 'v4');
  const workspace = path.join(v4Root, 'engine', 'workspace');
  const inputDir = path.join(workspace, 'input');
  const outputDir = path.join(workspace, 'output');
  const tempDir = path.join(workspace, 'temp');
  const modelRoot = path.join(v4Root, 'models');
  const modelConfigPath = path.join(workspace, 'extra_model_paths.yaml');

  let child = null;
  let port = null;
  let running = false;
  let starting = false;
  let log = '';
  let lastError = '';
  let startingPromise = null;

  function capture(chunk) {
    log = `${log}${chunk}`.slice(-40000);
  }

  async function prepare() {
    await mkdir(inputDir, { recursive: true });
    await mkdir(outputDir, { recursive: true });
    await mkdir(tempDir, { recursive: true });
    const basePath = modelRoot.replace(/\\/g, '/').replace(/'/g, "''");
    await writeFile(modelConfigPath, [
      'content_engine_v4:',
      `  base_path: '${basePath}'`,
      '  checkpoints: checkpoints',
      '  diffusion_models: diffusion_models',
      '  text_encoders: text_encoders',
      '  vae: vae',
      '  loras: loras',
      '  latent_upscale_models: latent_upscale_models',
      '  model_patches: model_patches',
      '  audio_encoders: audio_encoders',
      '  clip_vision: clip_vision',
      '  controlnet: controlnet',
      '  embeddings: embeddings',
      '  upscale_models: upscale_models',
      '',
    ].join('\n'));
  }

  function state() {
    let python = null;
    try { python = runtime.launchInfo().python; } catch { /* runtime has no launch info yet */ }
    return {
      running, starting, port, endpoint: port ? `http://127.0.0.1:${port}` : null,
      pid: child?.pid || null, logTail: log.slice(-4000), error: lastError || null,
      inputDir, outputDir, tempDir, modelConfigPath, python, lowVram: lowVramMode,
    };
  }

  function setLowVram(enabled) {
    lowVramMode = Boolean(enabled);
    return lowVramMode;
  }

  async function endpointReady() {
    if (!port) return false;
    try {
      const response = await fetchImpl(`http://127.0.0.1:${port}/system_stats`, { signal: AbortSignal.timeout(1500) });
      return response.ok;
    } catch {
      return false;
    }
  }

  async function start(options = {}) {
    if (typeof options?.lowVram === 'boolean' && options.lowVram !== lowVramMode) {
      lowVramMode = options.lowVram;
      if (running || child) await stop();
    }
    if (running && child) return state();
    if (startingPromise) return startingPromise;
    startingPromise = (async () => {
      starting = true;
      lastError = '';
      try {
        await runtime.ensureReady();
        const { python, engineDir } = runtime.launchInfo();
        await prepare();
        port = await freePort();
        log = '';
        const args = [
          'main.py', '--listen', '127.0.0.1', '--port', String(port),
          '--input-directory', inputDir, '--output-directory', outputDir, '--temp-directory', tempDir,
          '--extra-model-paths-config', modelConfigPath,
          '--disable-auto-launch', '--disable-all-custom-nodes', '--dont-print-server',
          ...(lowVramMode ? ['--lowvram'] : []),
        ];
        const launched = spawnImpl(python, args, {
          cwd: engineDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
          env: { ...process.env, PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' },
        });
        child = launched;
        launched.stdout?.on('data', capture);
        launched.stderr?.on('data', capture);
        launched.on('error', (error) => { lastError = error.message; });
        launched.on('exit', (code) => {
          if (child !== launched) return;
          child = null; running = false; starting = false;
          if (code) lastError = `Engine stopped with code ${code}. ${log.slice(-1200)}`;
        });
        const deadline = Date.now() + readyTimeoutMs;
        let ready = false;
        while (Date.now() < deadline) {
          if (launched.exitCode !== null) throw new Error(lastError || `Engine exited with code ${launched.exitCode}.\n${log.slice(-2500)}`);
          if (await endpointReady()) { ready = true; break; }
          await sleep(pollMs);
        }
        if (!ready) throw new Error(`Engine did not become ready within ${Math.round(readyTimeoutMs / 1000)}s.\n${log.slice(-2500)}`);
        running = true;
        starting = false;
        return state();
      } catch (error) {
        await stop().catch(() => {});
        lastError = error.message;
        starting = false;
        throw error;
      } finally {
        startingPromise = null;
      }
    })();
    return startingPromise;
  }

  async function stop() {
    const current = child;
    if (current && current.exitCode === null) {
      const exited = new Promise((resolve) => current.once('exit', resolve));
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(current.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else current.kill('SIGTERM');
      await Promise.race([exited, sleep(5000)]);
      if (current.exitCode === null) throw new Error(`Engine (PID ${current.pid}) did not exit within 5 seconds.`);
    }
    if (child === current) child = null;
    running = false; starting = false; port = null;
    return state();
  }

  async function submitPrompt(prompt) {
    if (!running || !port) throw new Error('The v4 engine is not running.');
    const response = await fetchImpl(`http://127.0.0.1:${port}/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt }),
    });
    const text = await response.text();
    let payload = null;
    try { payload = JSON.parse(text); } catch { /* reported below */ }
    if (!response.ok) throw new Error(`Engine rejected the workflow (HTTP ${response.status}): ${text.slice(0, 1800)}`);
    if (!payload?.prompt_id) throw new Error(`Engine did not return a prompt id: ${text.slice(0, 600)}`);
    return payload.prompt_id;
  }

  // Ask ComfyUI to stop the currently executing prompt. Used when a shot times out or is
  // cancelled so the GPU is freed and a Resume render is not queued behind an orphaned workflow.
  async function interrupt() {
    if (!running || !port) return { interrupted: false };
    try {
      const response = await fetchImpl(`http://127.0.0.1:${port}/interrupt`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      return { interrupted: response.ok };
    } catch {
      return { interrupted: false };
    }
  }

  async function waitForPrompt(promptId, { timeoutMs = 30 * 60 * 1000, intervalMs = 1000, signal } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        await interrupt();
        throw Object.assign(new Error('Generation cancelled.'), { name: 'AbortError' });
      }
      const response = await fetchImpl(`http://127.0.0.1:${port}/history/${encodeURIComponent(promptId)}`);
      if (response.ok) {
        const history = await response.json();
        const record = history?.[promptId];
        if (record) {
          const status = record.status || {};
          if (status.status_str === 'error') {
            throw new Error(`Engine workflow failed: ${describeExecutionError(status)}`);
          }
          if (status.status_str === 'success' || status.completed) return record;
        }
      }
      await sleep(intervalMs);
    }
    await interrupt();
    throw new Error(`Generation timed out after ${Math.round(timeoutMs / 1000)}s (prompt ${promptId}). The engine prompt was interrupted so Resume render can retry this shot.`);
  }

  async function runPrompt(prompt, options = {}) {
    const promptId = await submitPrompt(prompt);
    const record = await waitForPrompt(promptId, options);
    return { promptId, record };
  }

  return { start, stop, state, setLowVram, submitPrompt, waitForPrompt, runPrompt, interrupt, endpointReady };
}
