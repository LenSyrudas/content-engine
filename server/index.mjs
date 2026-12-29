import express from 'express';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerContentEngine } from './content-engine.mjs';
import { registerStudio } from './studio.mjs';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const engineRoot = process.env.CONTENT_ENGINE_ENGINE_ROOT ? path.resolve(process.env.CONTENT_ENGINE_ENGINE_ROOT) : appRoot;
const dataRoot = process.env.CONTENT_ENGINE_DATA_DIR ? path.resolve(process.env.CONTENT_ENGINE_DATA_DIR) : appRoot;
const python = process.env.CONTENT_ENGINE_PYTHON || 'python';
const app = express();
const audioUpload = express.raw({ type: () => true, limit: '200mb' });
app.use('/api/content-projects/:id/audio/:kind', (req, res, next) => req.method === 'PUT' ? audioUpload(req, res, next) : next());
app.use('/api/studio/assets', express.raw({ type: () => true, limit: '250mb' }));
const restoreUploadLimit = `${Math.max(100, Math.min(16384, Number(process.env.CONTENT_ENGINE_RESTORE_UPLOAD_LIMIT_MB || 2048)))}mb`;
app.use('/api/content-projects/restore', express.raw({ type: () => true, limit: restoreUploadLimit }));
app.use(express.json({ limit: '2mb' }));

app.get('/api/health', (_req, res) => {
  const check = spawnSync(python, ['-c', 'import numpy, PIL; from pathlib import Path; from content_engine.ffmpeg import FFmpeg; FFmpeg(Path.cwd()); print("ready")'], {
    cwd: engineRoot, encoding: 'utf8', timeout: 30000, windowsHide: true,
  });
  const ready = check.status === 0;
  res.status(ready ? 200 : 503).json({
    ready,
    engine: 'five-agent standalone content engine',
    // On failure, report exactly why the bundled runtime check failed instead of only "not ready".
    ...(ready ? {} : {
      python, cwd: engineRoot, exitStatus: check.status, signal: check.signal || null,
      spawnError: check.error?.message || null,
      stdout: String(check.stdout || '').slice(-300), stderr: String(check.stderr || '').slice(-800),
    }),
  });
});

await registerStudio(app, { dataRoot });
const contentEngine = await registerContentEngine(app, { dataRoot, engineRoot, python });
// v4 local-model engine routes are registered when the v4 manifest is present (source tree or
// future packages that bundle v4); older packaged apps without v4 keep running unchanged.
const v4ManifestPath = path.join(engineRoot, 'v4', 'models.json');
if (existsSync(v4ManifestPath)) {
  // v4 data (ROCm runtime, models, projects) lives in a space-free folder: ROCm's offload-arch.exe
  // fails on paths containing spaces, and the packaged desktop data dir contains "Content Engine".
  // Default matches the proof/film CLIs (%LOCALAPPDATA%\ContentEngineV4 on Windows).
  const defaultV4DataRoot = path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'ContentEngineV4');
  const v4DataRoot = process.env.CONTENT_ENGINE_V4_DATA_DIR ? path.resolve(process.env.CONTENT_ENGINE_V4_DATA_DIR) : defaultV4DataRoot;
  const { registerV4Routes } = await import('../v4/server/api.mjs');
  await registerV4Routes(app, {
    dataRoot: v4DataRoot, engineRoot, python, manifestPath: v4ManifestPath,
    requirementsPath: path.join(engineRoot, 'v4', 'engine', 'requirements.txt'),
  });
}
if (existsSync(path.join(appRoot, 'dist'))) app.use(express.static(path.join(appRoot, 'dist')));
app.use((error, _req, res, _next) => {
  // Oversized payloads are 413, declared errors keep their status, anything else is a 500.
  let status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
  if (error?.type === 'entity.too.large') status = 413;
  res.status(status).json({ error: error.message || 'Request failed.' });
});

// Last-resort guards: the render queue must survive stray rejections and exceptions
// instead of the desktop process dying silently. Do not exit here.
process.on('unhandledRejection', (error) => {
  contentEngine.operations.log('error', 'unhandled-rejection', { error: error?.message || String(error) });
});
process.on('uncaughtException', (error) => {
  contentEngine.operations.log('error', 'uncaught-exception', { error: error?.message || String(error) });
});

const port = Number(process.env.CONTENT_ENGINE_API_PORT || 7272);
const server = app.listen(port, '127.0.0.1', () => console.log(`Content Engine API ready on http://127.0.0.1:${port}`));
server.requestTimeout = 0;
server.headersTimeout = 0;
server.timeout = 0;

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    contentEngine.localComfyInstaller.cancel();
    contentEngine.localVideoInstaller.cancel();
    contentEngine.localOllamaInstaller.cancel();
    contentEngine.localKokoroInstaller.cancel();
    await Promise.all([
      contentEngine.localComfy.stop().catch(() => {}),
      contentEngine.localOllama.stop().catch(() => {}),
      contentEngine.localKokoro.stop().catch(() => {}),
    ]);
    server.closeAllConnections();
    server.close(() => process.exit(0));
  });
}
