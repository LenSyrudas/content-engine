import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const childMode = process.argv.includes('--child');
const runRootArg = process.argv[process.argv.indexOf('--run-root') + 1];
if (!runRootArg) throw new Error('Use --run-root <directory>.');
const runRoot = path.resolve(root, runRootArg);
const dataDir = path.join(runRoot, 'data');
const port = 7495;
const api = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (childMode) {
  const { mock } = await import('node:test');
  const fsPromises = await import('node:fs/promises');
  const freeBytes = 256 * 1024 ** 2;
  mock.module('node:fs/promises', {
    namedExports: {
      ...fsPromises,
      statfs: async () => ({ bavail: freeBytes, bsize: 1, blocks: 1024 ** 3 }),
    },
  });
  await import('../server/index.mjs');
} else {
  let child;
  const report = {
    schema: 'content-engine/disk-pressure-acceptance-v1', startedAt: new Date().toISOString(),
    method: 'Fault injection at the node:fs/promises statfs boundary; no physical volume was filled.',
    simulatedFreeBytes: 256 * 1024 ** 2, status: 'running', cleanup: null,
  };
  const reportPath = path.join(runRoot, 'disk-pressure-report.json');
  await mkdir(runRoot, { recursive: true });
  try {
    child = spawn(process.execPath, ['--experimental-test-module-mocks', fileURLToPath(import.meta.url), '--child', '--run-root', String(runRoot)], {
      cwd: root,
      env: {
        ...process.env,
        CONTENT_ENGINE_DATA_DIR: dataDir,
        CONTENT_ENGINE_API_PORT: String(port),
        CONTENT_ENGINE_PYTHON: path.join(root, '.runtime', 'python', 'python.exe'),
        CONTENT_MACHINE_LLM_API_KEY: '', CONTENT_MACHINE_IMAGE_API_KEY: '',
        CONTENT_ENGINE_VIDEO_API_KEY: '', CONTENT_ENGINE_AUDIO_API_KEY: '', RUNWAYML_API_SECRET: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let logs = '';
    child.stdout.on('data', (chunk) => { logs = `${logs}${chunk}`.slice(-20000); });
    child.stderr.on('data', (chunk) => { logs = `${logs}${chunk}`.slice(-20000); });
    let ready = false;
    for (let attempt = 0; attempt < 240; attempt += 1) {
      try { if ((await fetch(`${api}/api/content-engine/status`)).ok) { ready = true; break; } } catch { /* Starting. */ }
      await delay(100);
    }
    if (!ready) throw new Error(`Fault-injected API did not start: ${logs}`);
    const response = await fetch(`${api}/api/content-projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Disposable low-disk acceptance production', contentType: 'short-film', aspectRatio: '16:9', duration: 2, quality: 'draft', reviewMode: false }),
    });
    let project = await response.json();
    for (let attempt = 0; attempt < 100 && project.status !== 'failed'; attempt += 1) {
      await delay(100);
      project = await (await fetch(`${api}/api/content-projects/${project.id}`)).json();
    }
    if (project.status !== 'failed') throw new Error(`Low-disk production did not fail: ${JSON.stringify(project)}`);
    if (!/free workspace|free space/i.test(project.error || '')) throw new Error(`Failure was not actionable: ${project.error}`);
    const projectRoot = path.join(dataDir, 'content_engine', 'projects', project.id);
    const missingArtifacts = ['master.mp4', 'clean-master.mp4', 'delivery.zip'].filter((name) => !existsSync(path.join(projectRoot, name)));
    if (missingArtifacts.length !== 3) throw new Error('A low-disk production left a master or delivery artifact.');
    const health = await (await fetch(`${api}/api/content-engine/health`)).json();
    if (health.disk.freeBytes !== report.simulatedFreeBytes) throw new Error(`Health did not report injected free space: ${JSON.stringify(health.disk)}`);
    Object.assign(report, {
      status: 'passed', productionId: project.id, productionStatus: project.status,
      actionableError: project.error, missingArtifacts,
      noSilentTruncation: true, noDeliveryArchiveCreated: true,
      healthReportedFreeBytes: health.disk.freeBytes,
      limitation: 'This proves preflight failure behavior through the real API with simulated low space. A physical full-volume test remains a separate studio option.',
    });
  } catch (error) {
    report.status = 'failed';
    report.error = error.stack || String(error);
  } finally {
    if (child && child.exitCode === null) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else child.kill('SIGKILL');
    }
    await delay(500);
    let apiStopped = false;
    try { await fetch(`${api}/api/content-engine/status`, { signal: AbortSignal.timeout(500) }); }
    catch { apiStopped = true; }
    report.cleanup = { apiStopped, checkedAt: new Date().toISOString() };
    if (!apiStopped) report.status = 'failed';
    report.finishedAt = new Date().toISOString();
    await writeFile(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    if (report.status !== 'passed') process.exitCode = 1;
  }
}
