import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
const executable = process.argv[2] ? path.resolve(root, process.argv[2]) : require('electron');
const testRoot = path.join(root, 'tests', `desktop-smoke-${process.pid}`);
const report = path.join(testRoot, 'report.json');
const preserveTestFiles = process.env.CONTENT_ENGINE_DESKTOP_SMOKE_PRESERVE === '1';
const timeoutMs = Number(process.env.CONTENT_ENGINE_DESKTOP_SMOKE_TIMEOUT || 120000);
mkdirSync(testRoot, { recursive: true });
const env = {
  ...process.env,
  CONTENT_ENGINE_DESKTOP_SMOKE: '1',
  CONTENT_ENGINE_DESKTOP_DATA_DIR: path.join(testRoot, 'data'),
  CONTENT_ENGINE_V4_DATA_DIR: path.join(testRoot, 'v4-data'),
  CONTENT_ENGINE_DESKTOP_SMOKE_REPORT: report,
};
if (env.CONTENT_ENGINE_DESKTOP_SMOKE_SCREENSHOT) env.CONTENT_ENGINE_DESKTOP_SMOKE_SCREENSHOT = path.resolve(root, env.CONTENT_ENGINE_DESKTOP_SMOKE_SCREENSHOT);
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(executable, process.argv[2] ? [] : ['.'], {
  cwd: root,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let output = '';
child.stdout.on('data', (chunk) => { output = `${output}${chunk}`.slice(-8000); });
child.stderr.on('data', (chunk) => { output = `${output}${chunk}`.slice(-8000); });

const timeout = setTimeout(() => {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else child.kill('SIGTERM');
}, timeoutMs);

try {
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', resolve);
  });
  if (code !== 0) throw new Error(`Desktop app exited with code ${code}.${output ? `\n${output}` : ''}`);
  const result = JSON.parse(readFileSync(report, 'utf8'));
  if (!result.health?.ready || !result.hasPrompt || result.title !== 'Content Engine' || !result.v4RuntimeId || result.v4Packs?.length < 5) {
    throw new Error(`Unexpected v4 desktop smoke result: ${JSON.stringify(result)}`);
  }
  if (result.modelsPage?.packs?.length < 5 || !result.modelsPage?.hasRuntimeCard || !result.modelsPage?.hasRuntimeButton) {
    throw new Error(`v4 Models page did not render: ${JSON.stringify(result.modelsPage)}`);
  }
  if (result.browserErrors?.length) throw new Error(`Desktop browser errors: ${JSON.stringify(result.browserErrors)}`);
  console.log(`Content Engine v4 ${result.packaged ? 'packaged' : 'development'} launch passed: ${result.v4Packs.length} model packs, runtime ${result.v4RuntimeId}, no browser errors.`);
} finally {
  clearTimeout(timeout);
  if (child.exitCode === null) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    else child.kill('SIGTERM');
  }
  if (preserveTestFiles) console.log(`Desktop smoke files: ${testRoot}`);
  else rmSync(testRoot, { recursive: true, force: true });
}
