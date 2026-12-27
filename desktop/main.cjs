const { app, BrowserWindow, dialog, ipcMain, session, shell } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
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

function findPython() {
  const engineRoot = app.isPackaged ? path.join(process.resourcesPath, 'engine') : path.resolve(__dirname, '..');
  const bundled = path.join(engineRoot, 'runtime', 'python', 'python.exe');
  const candidates = [...new Set([process.env.CONTENT_ENGINE_PYTHON, bundled, 'python', 'py'].filter(Boolean))];
  for (const candidate of candidates) {
    const check = spawnSync(candidate, ['-c', 'import sys, numpy, PIL; print(sys.version_info.major)'], {
      encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    if (check.status === 0 && check.stdout.trim() === '3') return candidate;
  }
  throw new Error('Content Engine’s bundled Python runtime could not start. Reinstall the application or set CONTENT_ENGINE_PYTHON to a compatible Python 3 runtime.');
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
  const python = findPython();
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
      CONTENT_ENGINE_PYTHON: python,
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
  throw new Error(`The Content Engine server could not start.${apiLog ? `\n\n${apiLog}` : ''}\n\nLast health check (http://127.0.0.1:${apiPort}/api/health): ${lastHealthCheck}\n\nIf the bundled Python check keeps failing: make sure the C: drive has free space for the portable extractor, check that antivirus did not quarantine the extracted runtime, and try the installer build (ContentEngine-Setup) — it runs from a stable install folder instead of extracting to a new temporary folder on every launch.`);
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

function configureLocalServicesFolderPicker() {
  // One explicit channel, one purpose: the renderer can only request the native
  // folder dialog for the models install location and receives a single path (or
  // null) back. Nothing else is reachable from the sandboxed preload bridge.
  ipcMain.handle('content-engine:select-local-services-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose where Content Engine installs models and local services',
      defaultPath: path.join(app.getPath('userData'), 'workspace', 'local-services'),
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? null : result.filePaths[0] || null;
  });
}

async function runSmokeTest() {
  const result = await mainWindow.webContents.executeJavaScript(`(async () => {
    const response = await fetch('/api/health');
    const health = await response.json();
    return {
      title: document.title,
      heading: document.querySelector('h1')?.textContent || '',
      health,
      hasContentEngine: document.body.textContent.includes('Your production team'),
      hasEditor: document.body.textContent.includes('Edit footage'),
      hasPrompt: Boolean(document.querySelector('textarea'))
    };
  })()`);
  if (!result.health?.ready || !result.hasContentEngine || result.hasEditor || !result.hasPrompt || result.title !== 'Content Engine') {
    throw new Error(`Standalone desktop validation failed: ${JSON.stringify(result)}`);
  }
  result.localCompute = await mainWindow.webContents.executeJavaScript(`(async () => {
    [...document.querySelectorAll('button')].find((button) => button.textContent.includes('AI provider setup'))?.click();
    let providers;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        providers = await (await fetch('/api/content-engine/providers')).json();
        if (document.body.textContent.includes('DirectML · GPU (default)')) break;
      } catch { /* Provider setup is loading. */ }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // The checks above match static panel text; the install-location line renders the
    // fetched resolved path, so wait for the UI to commit it before scraping the DOM.
    for (let attempt = 0; attempt < 50 && providers?.resolvedLocalServicesRoot && !document.body.textContent.includes(providers.resolvedLocalServicesRoot); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return {
      defaultBackend: providers?.settings?.CONTENT_ENGINE_COMFY_DEVICE,
      hasSelector: document.body.textContent.includes('DirectML · GPU (default)'),
      hasInstaller: document.body.textContent.includes('Install DirectML + model') || document.body.textContent.includes('Verify DirectML installation'),
      hasInstallerProgress: Boolean(document.querySelector('.local-installer progress')),
      hasVideoInstaller: document.body.textContent.includes('Install LTX AI video'),
      hasOllamaInstaller: Boolean(document.querySelector('[data-managed-service="ollama"] progress')) && document.body.textContent.includes('Install local writing (Ollama)'),
      hasKokoroInstaller: Boolean(document.querySelector('[data-managed-service="kokoro"] progress')) && document.body.textContent.includes('Install local narration (Kokoro)'),
      installLocationShown: Boolean(providers?.resolvedLocalServicesRoot) && document.body.textContent.includes(providers.resolvedLocalServicesRoot),
      folderPickerBridge: typeof window.contentEngine?.selectLocalServicesFolder === 'function',
      aiImagesEnabled: Boolean(document.querySelector('.ai-frame-toggle input')?.checked),
      selectedVideoModel: [...document.querySelectorAll('select')].find(select => [...select.options].some(option => option.value === 'wan22'))?.value,
      selectedWriter: [...document.querySelectorAll('select')].find(select => [...select.options].some(option => option.value === 'qwen3.8:27b'))?.value,
      autoRetake: [...document.querySelectorAll('label')].find(label => label.textContent.includes('Automatic quality check'))?.querySelector('input')?.checked,
      visionModel: providers?.engine?.visionModel,
      videoMode: [...document.querySelectorAll('select')].find((select) => [...select.options].some((option) => option.value === 'ai-video'))?.value || null
    };
  })()`);
  if (result.localCompute.defaultBackend !== 'directml' || !result.localCompute.hasSelector || !result.localCompute.hasInstaller || !result.localCompute.hasInstallerProgress || !result.localCompute.hasVideoInstaller || !result.localCompute.hasOllamaInstaller || !result.localCompute.hasKokoroInstaller || !result.localCompute.installLocationShown || !result.localCompute.folderPickerBridge) throw new Error(`Local compute or installer validation failed: ${JSON.stringify(result.localCompute)}`);
  if (process.env.CONTENT_ENGINE_DESKTOP_COMFY_SMOKE === '1' && !result.localCompute.aiImagesEnabled) throw new Error(`ComfyUI keyframes are not the default desktop image generator: ${JSON.stringify(result.localCompute)}`);
  if (process.env.CONTENT_ENGINE_DESKTOP_QWEN_WAN_SMOKE === '1') {
    const { selectedWriter, selectedVideoModel, autoRetake, visionModel, videoMode } = result.localCompute;
    if (selectedWriter !== 'qwen3.8:27b' || visionModel !== selectedWriter || selectedVideoModel !== 'wan22' ||
        videoMode !== 'ai-video' || !autoRetake) {
      throw new Error(`Unexpected Qwen/Wan defaults: ${JSON.stringify(result.localCompute)}`);
    }
  }
  if (process.env.CONTENT_ENGINE_DESKTOP_VIDEO_SMOKE === '1') {
    result.videoInstallation = await mainWindow.webContents.executeJavaScript(`(async () => {
      const installButton = [...document.querySelectorAll('button')].find((button) => button.textContent.includes('LTX model') && !button.disabled);
      if (!installButton) throw new Error('The LTX installer button is unavailable.');
      installButton.click();
      let installation;
      for (let attempt = 0; attempt < 560; attempt += 1) {
        installation = await (await fetch('/api/content-engine/local-video/install')).json();
        if (['ready', 'error', 'cancelled'].includes(installation.status)) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (installation.status !== 'ready') throw new Error(JSON.stringify(installation));
      return { status: installation.status, model: installation.model, files: installation.files };
    })()`);
    result.localCompute = await mainWindow.webContents.executeJavaScript(`(async () => {
      let selection;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const aiImagesEnabled = Boolean(document.querySelector('.ai-frame-toggle input')?.checked);
        const videoMode = [...document.querySelectorAll('select')].find((select) => [...select.options].some((option) => option.value === 'ai-video'))?.value || null;
        selection = { ...${JSON.stringify(result.localCompute)}, aiImagesEnabled, videoMode };
        if (!aiImagesEnabled && videoMode === 'ai-video') break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return selection;
    })()`);
    if (result.localCompute.aiImagesEnabled || result.localCompute.videoMode !== 'ai-video') throw new Error(`LTX did not become the default desktop video generator after installation: ${JSON.stringify(result.localCompute)}`);
  }
  if (process.env.CONTENT_ENGINE_DESKTOP_AUTONOMOUS_SMOKE === '1') {
    result.autonomousControls = await mainWindow.webContents.executeJavaScript(`(async () => {
      const pause = () => new Promise((resolve) => setTimeout(resolve, 150));
      const toggle = document.querySelector('#autonomous-mode');
      const brief = document.querySelector('#creative-brief');
      const ordinaryPrompt = brief.value;
      [...document.querySelectorAll('button')].find((button) => button.textContent.includes('Hide AI provider setup'))?.click();
      toggle.click();
      await pause();
      const enabled = toggle.checked;
      const blankDirection = brief.value === '';
      const buttonLabel = document.querySelector('.generate-button')?.textContent || '';
      const contentType = [...document.querySelectorAll('select')].find((select) => [...select.options].some((option) => option.value === 'short-film'));
      const aspectRatio = [...document.querySelectorAll('select')].find((select) => [...select.options].some((option) => option.value === '2.39:1'));
      const audience = document.querySelector('.audience-field input');
      const creativeDelegation = contentType?.disabled && audience?.disabled && !aspectRatio?.disabled;
      toggle.click();
      await pause();
      const normalPromptPreserved = brief.value === ordinaryPrompt;
      toggle.click();
      await pause();
      document.querySelector('.brief-card')?.scrollIntoView({ block: 'start' });
      return { enabled, blankDirection, buttonLabel, creativeDelegation, normalPromptPreserved };
    })()`);
    const controls = result.autonomousControls;
    if (!controls.enabled || !controls.blankDirection || !controls.creativeDelegation || !controls.normalPromptPreserved || !controls.buttonLabel.includes('Create autonomously')) throw new Error(`Autonomous desktop controls failed: ${JSON.stringify(controls)}`);
    if (process.env.CONTENT_ENGINE_DESKTOP_SMOKE_SCREENSHOT) {
      const screenshot = await mainWindow.webContents.capturePage();
      const screenshotPath = path.resolve(process.env.CONTENT_ENGINE_DESKTOP_SMOKE_SCREENSHOT).replace(/\.png$/i, '-autonomous-controls.png');
      fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
      fs.writeFileSync(screenshotPath, screenshot.toPNG());
    }
  }
  if (process.env.CONTENT_ENGINE_DESKTOP_SMOKE_SCREENSHOT && process.env.CONTENT_ENGINE_DESKTOP_AUTONOMOUS_SMOKE !== '1') {
    await mainWindow.webContents.executeJavaScript(`document.querySelector('.local-installer')?.scrollIntoView({ block: 'center' })`);
    const screenshot = await mainWindow.webContents.capturePage();
    const screenshotPath = path.resolve(process.env.CONTENT_ENGINE_DESKTOP_SMOKE_SCREENSHOT);
    fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
    fs.writeFileSync(screenshotPath, screenshot.toPNG());
  }
  if (process.env.CONTENT_ENGINE_DESKTOP_CONTENT_SMOKE === '1') {
    const smokeDuration = Number(process.env.CONTENT_ENGINE_DESKTOP_SMOKE_DURATION || 8);
    if (!Number.isSafeInteger(smokeDuration) || smokeDuration < 1) throw new Error('Desktop smoke duration must be a positive whole number of seconds.');
    console.log(`Content Engine smoke: starting five-agent generation at ${smokeDuration} seconds.`);
    result.contentGeneration = await mainWindow.webContents.executeJavaScript(`(async () => {
      const createdResponse = await fetch('/api/content-projects', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: ${process.env.CONTENT_ENGINE_DESKTOP_AUTONOMOUS_SMOKE === '1' ? "''" : JSON.stringify(process.env.CONTENT_ENGINE_DESKTOP_VIDEO_SMOKE === '1' ? 'A red sailboat moves through rolling turquoise waves with white spray, filmed by a smoothly tracking water-level camera in golden sunlight, realistic live-action motion, no text' : 'A moonlit train crosses an ocean of clouds toward a glowing horizon')},
          autonomous: ${process.env.CONTENT_ENGINE_DESKTOP_AUTONOMOUS_SMOKE === '1'}, creativeDirection: '',
          contentType: 'short-film', aspectRatio: '${process.env.CONTENT_ENGINE_DESKTOP_VIDEO_SMOKE === '1' ? '16:9' : '9:16'}', duration: ${smokeDuration},
          style: 'cinematic', quality: 'draft',
          useAiImages: ${process.env.CONTENT_ENGINE_DESKTOP_COMFY_SMOKE === '1'},
          imageProvider: 'comfy', videoMode: '${process.env.CONTENT_ENGINE_DESKTOP_VIDEO_SMOKE === '1' ? 'ai-video' : 'local'}',
          videoProvider: 'comfy',
          providerFallback: false, reviewMode: false, referenceStrength: 0.85, subjectAnchorStrength: 0.20, subjectAnchorAsset: '', seamBlending: false
        })
      });
      let production = await createdResponse.json();
      if (!createdResponse.ok) throw new Error(JSON.stringify(production));
      for (let attempt = 0; attempt < 360 && production.status === 'running'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        production = await (await fetch('/api/content-projects/' + production.id)).json();
      }
      if (production.status !== 'completed') throw new Error(JSON.stringify(production));
      const video = await fetch(production.videoUrl);
      const videoBuffer = await video.arrayBuffer();
      if (!video.ok || videoBuffer.byteLength < 1000 || new TextDecoder().decode(videoBuffer.slice(4, 8)) !== 'ftyp') throw new Error('Standalone master video is invalid: HTTP ' + video.status);
      const continuityResponse = production.media.continuityReportName ? await fetch('/api/content-projects/' + production.id + '/continuity') : null;
      return {
        status: production.status,
        projectId: production.id,
        agents: production.package.agents.length,
        shots: production.package.shots.length,
        durationSeconds: production.media.durationSeconds,
        aiKeyframes: production.media.aiKeyframes,
        aiKeyframeProvider: production.media.aiKeyframeProvider,
        aiVideoShots: production.media.aiVideoShots,
        aiVideoWarnings: production.media.aiVideoWarnings,
        continuityWarnings: production.media.continuityWarnings,
        continuity: production.media.continuity,
        continuityReportStatus: continuityResponse?.status || null,
        continuityReport: continuityResponse?.ok ? await continuityResponse.json() : null,
        seamBlending: production.media.seamBlending,
        seamFrames: production.media.seamFrames,
        videoGenerationMode: production.media.videoGenerationMode,
        videoBytes: videoBuffer.byteLength,
        autonomy: production.package.autonomy || null,
        generatedPrompt: production.spec.prompt,
        studioApproval: production.studioApproval
      };
    })()`);
    if (process.env.CONTENT_ENGINE_DESKTOP_VIDEO_ARTIFACT) {
      const videoResponse = await fetch(`http://127.0.0.1:${apiPort}/api/content-projects/${result.contentGeneration.projectId}/video`);
      if (!videoResponse.ok) throw new Error('Could not preserve the packaged AI-video master.');
      const artifact = path.resolve(process.env.CONTENT_ENGINE_DESKTOP_VIDEO_ARTIFACT);
      fs.mkdirSync(path.dirname(artifact), { recursive: true });
      fs.writeFileSync(artifact, Buffer.from(await videoResponse.arrayBuffer()));
    }
    console.log(`Content Engine smoke: generation finished with ${JSON.stringify(result.contentGeneration)}.`);
  }
  if (process.env.CONTENT_ENGINE_DESKTOP_REVIEW_SMOKE === '1') {
    console.log('Content Engine smoke: exercising the completed-shot review theater.');
    await mainWindow.loadURL(`http://127.0.0.1:${apiPort}`);
    result.reviewTheater = await mainWindow.webContents.executeJavaScript(`(async () => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const recent = document.querySelector('.production-open');
        if (recent) { recent.click(); break; }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const tab = [...document.querySelectorAll('[role="tab"]')].find((button) => button.textContent.trim() === 'Shot review');
        if (tab) { tab.click(); break; }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      for (let attempt = 0; attempt < 100 && !document.querySelector('.review-theater video'); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const video = document.querySelector('.review-theater video');
      if (!video || !video.src.includes('/clips/')) throw new Error('Completed shot video did not render in the review theater.');
      const accept = [...document.querySelectorAll('button')].find((button) => button.textContent.includes('Accept shot'));
      if (!accept) throw new Error('Accept shot control is missing.');
      accept.click();
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (document.querySelector('.review-readiness')?.textContent.includes('Picture review complete')) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return {
        visible: Boolean(document.querySelector('.review-theater')),
        nativeClipPlayback: video.src,
        readiness: document.querySelector('.review-readiness')?.textContent || '',
        complete: document.querySelector('.review-readiness')?.textContent.includes('Picture review complete') || false,
      };
    })()`);
    if (!result.reviewTheater.complete) throw new Error(`Desktop shot review failed: ${JSON.stringify(result.reviewTheater)}`);
  }
  if (process.env.CONTENT_ENGINE_DESKTOP_AUTONOMOUS_SMOKE === '1') {
    await mainWindow.loadURL(`http://127.0.0.1:${apiPort}`);
    result.autonomousResultVisible = await mainWindow.webContents.executeJavaScript(`(async () => {
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const recent = document.querySelector('.production-open');
        if (recent) { recent.click(); break; }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await new Promise((resolve) => setTimeout(resolve, 700));
      const autonomousBrief = document.querySelector('.autonomous-brief');
      if (autonomousBrief) window.scrollTo({ top: autonomousBrief.getBoundingClientRect().top + window.scrollY - 210, behavior: 'instant' });
      await new Promise((resolve) => setTimeout(resolve, 150));
      return Boolean(document.querySelector('.production-result .autonomous-brief')) && document.body.textContent.includes('Human review is still required before release');
    })()`);
    if (!result.autonomousResultVisible) throw new Error('The autonomous creative brief is not visible in the finished desktop production.');
    if (process.env.CONTENT_ENGINE_DESKTOP_SMOKE_SCREENSHOT) {
      const screenshot = await mainWindow.webContents.capturePage();
      const screenshotPath = path.resolve(process.env.CONTENT_ENGINE_DESKTOP_SMOKE_SCREENSHOT).replace(/\.png$/i, '-autonomous-result.png');
      fs.writeFileSync(screenshotPath, screenshot.toPNG());
    }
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
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: path.join(__dirname, 'preload.cjs') },
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => { mainWindow = null; });
  if (smokeTest) mainWindow.webContents.on('console-message', (event) => {
    if (event.level === 'error') browserErrors.push(String(event.message).slice(0, 1000));
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url === `http://127.0.0.1:${apiPort}/finished-films`) {
      shell.openPath(path.join(app.getPath('userData'), 'workspace', 'Finished films'));
    } else if (/^https?:\/\//.test(url)) shell.openExternal(url);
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
      configureLocalServicesFolderPicker();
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
