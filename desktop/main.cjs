const { app, BrowserWindow, dialog, session, shell } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

app.setName('Content Engine');

let mainWindow = null;
let apiProcess = null;
let apiPort = null;
let apiLog = '';
let stopping = false;
const browserErrors = [];

const smokeTest = process.env.CONTENT_ENGINE_DESKTOP_SMOKE === '1';
if (process.env.CONTENT_ENGINE_DESKTOP_DATA_DIR) {
  app.setPath('userData', path.resolve(process.env.CONTENT_ENGINE_DESKTOP_DATA_DIR));
}

// Base Python 3.12 (AMD64) copied into the isolated v4 engine runtime on first install. The
// packaged app bundles it under resources/engine/runtime/python. Portable builds extract the app
// into %TEMP%; keep a private copy in the app data folder so a temp cleaner, antivirus or a second
// portable launch cannot remove the interpreter between app start and clicking "Install engine
// runtime". The copy is made once, before the API server starts.
function v4DataRoot() {
  return process.env.CONTENT_ENGINE_V4_DATA_DIR
    ? path.resolve(process.env.CONTENT_ENGINE_V4_DATA_DIR)
    : path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'ContentEngineV4');
}

function ensureCachedBasePython(bundled, cached) {
  if (!app.isPackaged || !fs.existsSync(bundled) || fs.existsSync(cached)) return;
  const cacheDir = path.dirname(cached);
  const staging = `${cacheDir}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
    fs.rmSync(staging, { recursive: true, force: true });
    fs.cpSync(path.dirname(bundled), staging, { recursive: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.renameSync(staging, cacheDir);
  } catch {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* ignore */ }
    // Fall back to the bundled or system Python below; the install error explains what to check.
  }
}

function findBasePython() {
  const engineRoot = app.isPackaged ? path.join(process.resourcesPath, 'engine') : path.resolve(__dirname, '..');
  const bundled = path.join(engineRoot, 'runtime', 'python', 'python.exe');
  const cached = path.join(v4DataRoot(), 'v4', 'base-python', '3.12', 'python.exe');
  ensureCachedBasePython(bundled, cached);
  const candidates = [
    process.env.CONTENT_ENGINE_PYTHON ? { command: process.env.CONTENT_ENGINE_PYTHON, args: [] } : null,
    fs.existsSync(cached) ? { command: cached, args: [] } : null,
    fs.existsSync(bundled) ? { command: bundled, args: [] } : null,
    { command: 'python', args: [] },
    { command: 'py', args: ['-3.12'] },
  ].filter(Boolean);
  for (const candidate of candidates) {
    const check = spawnSync(candidate.command, [...candidate.args, '-c', 'import sys, platform; print(sys.executable); print(sys.version_info[0]); print(sys.version_info[1]); print(platform.machine())'], {
      encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    if (check.status !== 0 || !check.stdout) continue;
    const [exe, major, minor, machine] = check.stdout.trim().split(/\r?\n/).map((line) => line.trim());
    if (Number(major) === 3 && Number(minor) === 12 && machine === 'AMD64' && exe && fs.existsSync(exe)) return exe;
  }
  return null;
}

function configureUpdates() {
  if (!app.isPackaged || smokeTest) return;
  const updateConfiguration = path.join(process.resourcesPath, 'app-update.yml');
  if (!fs.existsSync(updateConfiguration)) return;
  try {
    const { autoUpdater } = require('electron-updater');
    autoUpdater.autoDownload = true;
    autoUpdater.on('error', (error) => { apiLog = `${apiLog}\nUpdate check: ${error.message}`.slice(-8000); });
    autoUpdater.checkForUpdatesAndNotify().catch(() => {});
  } catch { /* Updates remain disabled unless valid update metadata is packaged. */ }
}

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startApi() {
  apiPort = await reservePort();
  const basePython = findBasePython();
  const appRoot = app.getAppPath();
  const engineRoot = app.isPackaged ? path.join(process.resourcesPath, 'engine') : path.resolve(__dirname, '..');
  const serverEntry = path.join(appRoot, 'server', 'index.mjs');
  const dataDir = path.join(app.getPath('userData'), 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });

  apiProcess = spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      CONTENT_ENGINE_API_PORT: String(apiPort),
      CONTENT_ENGINE_DATA_DIR: dataDir,
      CONTENT_ENGINE_ENGINE_ROOT: engineRoot,
      CONTENT_ENGINE_V4_ONLY: '1',
      ...(basePython ? { CONTENT_ENGINE_PYTHON: basePython } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const capture = (chunk) => {
    apiLog = `${apiLog}${chunk}`.slice(-8000);
    if (smokeTest) process.stdout.write(chunk);
  };
  apiProcess.stdout.on('data', capture);
  apiProcess.stderr.on('data', capture);
  apiProcess.on('exit', (code) => {
    if (!stopping && code) showFatalError(`The Content Engine server stopped unexpectedly (code ${code}).`);
  });

  const deadline = Date.now() + 120000;
  let lastHealthCheck = 'no response yet';
  while (Date.now() < deadline) {
    if (apiProcess.exitCode !== null) {
      lastHealthCheck = `API process exited with code ${apiProcess.exitCode} before answering /api/health.`;
      break;
    }
    try {
      const response = await fetch(`http://127.0.0.1:${apiPort}/api/health`);
      if (response.ok) return;
      const body = await response.text().catch(() => '');
      lastHealthCheck = `HTTP ${response.status} ${body.slice(0, 1500)}`;
    } catch (error) {
      lastHealthCheck = error?.message || String(error); /* The standalone server is still starting. */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`The Content Engine server could not start.${apiLog ? `\n\n${apiLog}` : ''}\n\nLast health check (http://127.0.0.1:${apiPort}/api/health): ${lastHealthCheck}\n\nThe v4 engine manifest (resources/engine/v4/models.json) must ship with the app. Reinstall Content Engine if the files are missing, and check that antivirus did not quarantine the extracted app.`);
}

function stopApi() {
  stopping = true;
  if (!apiProcess || apiProcess.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(apiProcess.pid), '/T', '/F'], { windowsHide: true });
  else apiProcess.kill('SIGTERM');
}

function showFatalError(message) {
  if (smokeTest) {
    console.error(message);
    app.exit(1);
    return;
  }
  dialog.showErrorBox('Content Engine could not start', message);
  app.quit();
}

function configureDownloads() {
  session.defaultSession.on('will-download', (_event, item) => {
    dialog.showSaveDialog(mainWindow, {
      title: 'Save production asset',
      defaultPath: path.join(app.getPath('downloads'), item.getFilename()),
    }).then(({ canceled, filePath }) => {
      if (canceled || !filePath) item.cancel();
      else item.setSavePath(filePath);
    }).catch(() => item.cancel());
  });
}

async function runSmokeTest() {
  const result = await mainWindow.webContents.executeJavaScript(`(async () => {
    const health = await (await fetch('/api/health')).json();
    const state = await (await fetch('/api/v4/state')).json();
    return {
      title: document.title,
      heading: document.querySelector('h1')?.textContent || '',
      health,
      hasPrompt: Boolean(document.querySelector('textarea')),
      tabs: [...document.querySelectorAll('nav.tabs button')].map((button) => button.textContent.trim()),
      v4RuntimeId: state.runtime?.runtimeId || null,
      v4Packs: (state.models || []).map((pack) => pack.id)
    };
  })()`);
  if (!result.health?.ready || !result.hasPrompt || result.title !== 'Content Engine' || !result.v4RuntimeId || result.v4Packs.length < 5) {
    throw new Error(`Desktop v4 validation failed: ${JSON.stringify(result)}`);
  }
  result.modelsPage = await mainWindow.webContents.executeJavaScript(`(async () => {
    [...document.querySelectorAll('nav.tabs button')].find((button) => button.textContent.includes('Models'))?.click();
    for (let attempt = 0; attempt < 50 && !document.querySelector('[data-model-pack]'); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    return {
      packs: [...document.querySelectorAll('[data-model-pack]')].map((node) => node.getAttribute('data-model-pack')),
      hasRuntimeCard: Boolean(document.querySelector('.runtime-card')),
      hasRuntimeButton: [...document.querySelectorAll('.runtime-card button')].some((button) => /runtime|dependencies/i.test(button.textContent))
    };
  })()`);
  if (result.modelsPage.packs.length < 5 || !result.modelsPage.hasRuntimeCard || !result.modelsPage.hasRuntimeButton) {
    throw new Error(`Desktop v4 models page failed: ${JSON.stringify(result.modelsPage)}`);
  }
  if (browserErrors.length) throw new Error(`Desktop browser errors: ${JSON.stringify(browserErrors)}`);
  const report = process.env.CONTENT_ENGINE_DESKTOP_SMOKE_REPORT;
  if (report) fs.writeFileSync(report, JSON.stringify({ packaged: app.isPackaged, apiPort, browserErrors, ...result }, null, 2));
  app.quit();
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 980,
    minHeight: 700,
    show: false,
    title: 'Content Engine',
    backgroundColor: '#0c0c12',
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => { mainWindow = null; });
  if (smokeTest) mainWindow.webContents.on('console-message', (event) => {
    if (event.level === 'error') browserErrors.push(String(event.message).slice(0, 1000));
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  await mainWindow.loadURL(`http://127.0.0.1:${apiPort}`);
  if (smokeTest) await runSmokeTest();
}

const hasLock = app.requestSingleInstanceLock();
if (!hasLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.whenReady().then(async () => {
    try {
      configureDownloads();
      configureUpdates();
      await startApi();
      await createWindow();
    } catch (error) {
      showFatalError(error.message);
    }
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && apiPort) createWindow().catch(showFatalError);
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', stopApi);
}
