import { spawn } from 'node:child_process';
import path from 'node:path';
import { stopProcessTree } from './local-service-utils.mjs';

export function createLocalHttpServiceManager({
  name, endpoint, healthPath, dataRoot, engineRoot, folder,
  discover, launch, configure, readyTimeoutSeconds = 180,
}) {
  let child = null;
  let running = false;
  let managed = false;
  let starting = false;
  let log = '';
  let lastError = '';
  let installation = { available: false, root: null };

  function roots() {
    return [...new Set([
      process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT,
      path.join(dataRoot, 'local-services'),
      path.join(engineRoot, '.local-services'),
    ].filter(Boolean).map((root) => path.resolve(root)))];
  }

  async function initialize() {
    installation = { available: false, root: null };
    for (const root of roots()) {
      const candidate = await discover(path.join(root, folder));
      if (candidate) {
        installation = { available: true, root, ...candidate };
        break;
      }
    }
    return state();
  }

  function capture(chunk) {
    log = `${log}${chunk}`.slice(-40000);
  }

  async function endpointReady() {
    try {
      const response = await fetch(`${endpoint}${healthPath}`, { signal: AbortSignal.timeout(2000) });
      return response.ok;
    } catch {
      return false;
    }
  }

  function state() {
    return {
      running, starting, managed,
      external: running && !managed,
      processId: child?.pid || null,
      processExitCode: child?.exitCode ?? null,
      endpoint,
      installations: { managed: installation },
      installation,
      error: lastError || null,
      logTail: log.slice(-3000),
    };
  }

  async function stop() {
    const current = child;
    if (current) capture(`Stop requested for ${name} PID ${current.pid}; exit code ${current.exitCode}.`);
    child = null;
    if (current && current.exitCode === null) {
      const exited = new Promise((resolve) => current.once('exit', resolve));
      const termination = stopProcessTree(current);
      if (termination?.status !== undefined) capture(`Stop ${name} PID ${current.pid}: status ${termination.status} ${termination.stdout || ''} ${termination.stderr || ''}`);
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
      for (let attempt = 0; attempt < 50 && await endpointReady(); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    running = false;
    managed = false;
    starting = false;
    return state();
  }

  // Concurrent start() calls share one in-flight launch instead of each spawning a
  // second service on the same port.
  let launching = null;
  function start() {
    if (launching) return launching;
    launching = startService().finally(() => { launching = null; });
    return launching;
  }

  async function startService() {
    if (running) return state();
    if (await endpointReady()) {
      running = true;
      managed = false;
      lastError = '';
      configure(installation, true);
      return state();
    }
    if (!installation.available) {
      await initialize();
      if (!installation.available) throw new Error(`${name} is not installed in a recognized local-services folder. Use its one-click setup first.`);
    }
    const command = await launch(installation);
    log = '';
    lastError = '';
    starting = true;
    managed = true;
    const launched = spawn(command.executable, command.args, {
      cwd: command.cwd,
      env: { ...process.env, ...command.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child = launched;
    launched.stdout.on('data', capture);
    launched.stderr.on('data', capture);
    launched.on('error', (error) => { lastError = error.message; });
    launched.on('exit', (code) => {
      if (child !== launched) return;
      child = null;
      running = false;
      managed = false;
      starting = false;
      if (code) lastError = `${name} stopped with code ${code}. ${log.slice(-1200)}`;
    });

    try {
      let ready = false;
      const attempts = Math.max(1, readyTimeoutSeconds * 2);
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (launched.exitCode !== null) throw new Error(lastError || `${name} stopped with code ${launched.exitCode}.\n${log.slice(-2500)}`);
        if (await endpointReady()) { ready = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!ready) throw new Error(`${name} did not become ready.\n${log.slice(-2500)}`);
      running = true;
      starting = false;
      configure(installation, false);
      return state();
    } catch (error) {
      await stop();
      lastError = error.message;
      throw error;
    }
  }

  return { initialize, start, stop, state, endpointReady };
}
