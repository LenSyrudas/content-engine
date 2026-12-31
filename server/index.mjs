import express from 'express';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const engineRoot = process.env.CONTENT_ENGINE_ENGINE_ROOT ? path.resolve(process.env.CONTENT_ENGINE_ENGINE_ROOT) : appRoot;
const dataRoot = process.env.CONTENT_ENGINE_DATA_DIR ? path.resolve(process.env.CONTENT_ENGINE_DATA_DIR) : appRoot;
const python = process.env.CONTENT_ENGINE_PYTHON || 'python';
// The packaged desktop app ships only the v4 engine, schema, UI and nodes; legacy v3 routes and
// modules are excluded from the package. Repo/dev runs keep the legacy API registered so the
// v3 test suite stays runnable during the transition.
const v4Only = process.env.CONTENT_ENGINE_V4_ONLY === '1';
const v4ManifestPath = path.join(engineRoot, 'v4', 'models.json');
const v4Available = existsSync(v4ManifestPath);
const app = express();

if (!v4Only) {
  const audioUpload = express.raw({ type: () => true, limit: '200mb' });
  app.use('/api/content-projects/:id/audio/:kind', (req, res, next) => (req.method === 'PUT' ? audioUpload(req, res, next) : next()));
  app.use('/api/studio/assets', express.raw({ type: () => true, limit: '250mb' }));
  const restoreUploadLimit = `${Math.max(100, Math.min(16384, Number(process.env.CONTENT_ENGINE_RESTORE_UPLOAD_LIMIT_MB || 2048)))}mb`;
  app.use('/api/content-projects/restore', express.raw({ type: () => true, limit: restoreUploadLimit }));
}
app.use(express.json({ limit: '2mb' }));

if (v4Only) {
  app.get('/api/health', (_req, res) => {
    res.status(v4Available ? 200 : 503).json({
      ready: v4Available, engine: 'content-engine-v4', v4: v4Available,
      ...(v4Available ? {} : { error: `The v4 model manifest was not found at ${v4ManifestPath}. Reinstall Content Engine.` }),
    });
  });
} else {
  app.get('/api/health', (_req, res) => {
    const check = spawnSync(python, ['-c', 'import numpy, PIL; from pathlib import Path; from content_engine.ffmpeg import FFmpeg; FFmpeg(Path.cwd()); print("ready")'], {
      cwd: engineRoot, encoding: 'utf8', timeout: 30000, windowsHide: true,
    });
    const ready = check.status === 0;
    res.status(ready ? 200 : 503).json({
      ready,
      engine: 'five-agent standalone content engine',
      ...(ready ? {} : {
        python, cwd: engineRoot, exitStatus: check.status, signal: check.signal || null,
        spawnError: check.error?.message || null,
        stdout: String(check.stdout || '').slice(-300), stderr: String(check.stderr || '').slice(-800),
      }),
    });
  });
}

let contentEngine = null;
let v4Registration = null;

if (!v4Only) {
  const { registerContentEngine } = await import('./content-engine.mjs');
  const { registerStudio } = await import('./studio.mjs');
  await registerStudio(app, { dataRoot });
  contentEngine = await registerContentEngine(app, { dataRoot, engineRoot, python });
}

if (v4Available) {
  // v4 data (ROCm runtime, models, projects) lives in a space-free folder: ROCm's offload-arch.exe
  // fails on paths containing spaces, and the packaged desktop data dir contains "Content Engine".
  // Default matches the proof/film CLIs (%LOCALAPPDATA%\ContentEngineV4 on Windows).
  const defaultV4DataRoot = path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'ContentEngineV4');
  const v4DataRoot = process.env.CONTENT_ENGINE_V4_DATA_DIR ? path.resolve(process.env.CONTENT_ENGINE_V4_DATA_DIR) : defaultV4DataRoot;
  const { registerV4Routes } = await import('../v4/server/api.mjs');
  v4Registration = await registerV4Routes(app, {
    dataRoot: v4DataRoot, engineRoot, python, manifestPath: v4ManifestPath,
    requirementsPath: path.join(engineRoot, 'v4', 'engine', 'requirements.txt'),
  });
} else if (v4Only) {
  console.error(`[content-engine] v4 manifest missing: ${v4ManifestPath}`);
}

if (existsSync(path.join(appRoot, 'dist'))) app.use(express.static(path.join(appRoot, 'dist')));
app.use((error, _req, res, _next) => {
  let status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
  if (error?.type === 'entity.too.large') status = 413;
  res.status(status).json({ error: error.message || 'Request failed.' });
});

function logServerError(kind, error) {
  const payload = { error: error?.message || String(error) };
  if (contentEngine?.operations?.log) contentEngine.operations.log('error', kind, payload);
  else console.error(`[content-engine] ${kind}: ${payload.error}`);
}
process.on('unhandledRejection', (error) => logServerError('unhandled-rejection', error));
process.on('uncaughtException', (error) => logServerError('uncaught-exception', error));

const port = Number(process.env.CONTENT_ENGINE_API_PORT || 7272);
const server = app.listen(port, '127.0.0.1', () => console.log(`Content Engine API ready on http://127.0.0.1:${port}`));
server.requestTimeout = 0;
server.headersTimeout = 0;
server.timeout = 0;

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    contentEngine?.localComfyInstaller?.cancel();
    contentEngine?.localVideoInstaller?.cancel();
    contentEngine?.localOllamaInstaller?.cancel();
    contentEngine?.localKokoroInstaller?.cancel();
    await Promise.all([
      contentEngine?.localComfy?.stop().catch(() => {}),
      contentEngine?.localOllama?.stop().catch(() => {}),
      contentEngine?.localKokoro?.stop().catch(() => {}),
      v4Registration?.supervisor?.stop().catch(() => {}),
      v4Registration?.writer?.stop?.().catch(() => {}),
    ]);
    server.closeAllConnections();
    server.close(() => process.exit(0));
  });
}
