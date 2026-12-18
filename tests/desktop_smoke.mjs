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
  CONTENT_ENGINE_DESKTOP_SMOKE_REPORT: report,
  CONTENT_MACHINE_LLM_API_KEY: '',
  CONTENT_MACHINE_IMAGE_API_KEY: '',
};
for (const name of ['CONTENT_ENGINE_LOCAL_SERVICES_ROOT', 'CONTENT_ENGINE_DESKTOP_VIDEO_ARTIFACT', 'CONTENT_ENGINE_DESKTOP_SMOKE_SCREENSHOT']) {
  if (env[name]) env[name] = path.resolve(root, env[name]);
}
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
  if (!result.health?.ready || !result.hasContentEngine || result.hasEditor || !result.hasPrompt || result.title !== 'Content Engine') {
    throw new Error(`Unexpected standalone desktop smoke result: ${JSON.stringify(result)}`);
  }
  if (process.env.CONTENT_ENGINE_DESKTOP_CONTENT_SMOKE === '1' && (result.contentGeneration?.status !== 'completed' || result.contentGeneration?.agents !== 5 || result.contentGeneration?.videoBytes < 1000)) {
    throw new Error(`Standalone content generation failed: ${JSON.stringify(result.contentGeneration)}`);
  }
  if (process.env.CONTENT_ENGINE_DESKTOP_AUTONOMOUS_SMOKE === '1' && (!result.autonomousControls?.enabled || !result.autonomousControls?.blankDirection || !result.autonomousControls?.normalPromptPreserved || !result.autonomousControls?.creativeDelegation || !result.autonomousResultVisible || result.contentGeneration?.autonomy?.source !== 'Local intelligence' || result.contentGeneration?.autonomy?.concept?.prompt !== result.contentGeneration?.generatedPrompt || result.contentGeneration?.generatedPrompt?.length < 40 || result.contentGeneration?.studioApproval !== null || result.browserErrors?.length)) {
    throw new Error(`Desktop autonomous creation failed: ${JSON.stringify(result)}`);
  }
  if (process.env.CONTENT_ENGINE_DESKTOP_COMFY_SMOKE === '1' && (!result.localCompute?.aiImagesEnabled || result.localCompute?.imageProvider !== 'comfy' || result.contentGeneration?.aiKeyframes < 1 || result.contentGeneration?.aiKeyframeProvider !== 'comfy')) {
    throw new Error(`Desktop ComfyUI generation did not use the installed model: ${JSON.stringify(result)}`);
  }
  if (process.env.CONTENT_ENGINE_DESKTOP_VIDEO_SMOKE === '1') {
    const shot = result.contentGeneration?.aiVideoShots?.[0];
    if ((process.argv[2] && result.packaged !== true) || result.videoInstallation?.status !== 'ready' || result.videoInstallation?.files?.length !== 2 || result.localCompute?.videoMode !== 'ai-video' || result.localCompute?.videoProvider !== 'comfy' || result.contentGeneration?.status !== 'completed' || result.contentGeneration?.videoGenerationMode !== 'ComfyUI AI video' || result.contentGeneration?.aiVideoWarnings?.length || result.contentGeneration?.aiVideoShots?.length !== result.contentGeneration?.shots || shot?.provider !== 'ComfyUI' || shot?.model !== 'LTX Video 2B 0.9.5' || shot?.generationFrames !== 25 || result.contentGeneration?.videoBytes < 1000) {
      throw new Error(`Desktop LTX generation did not use native AI video: ${JSON.stringify(result)}`);
    }
    if (Number(process.env.CONTENT_ENGINE_DESKTOP_SMOKE_DURATION || 8) > 1) {
      const continued = result.contentGeneration?.aiVideoShots?.[1];
      if (!continued?.referenceGuided || continued.referenceSource !== 'previous-shot-final-frame' || continued.referenceStrength !== 0.85 || !continued?.subjectAnchorGuided || continued.subjectAnchorSource !== 'first-shot-first-frame' || continued.subjectAnchorRole !== 'persistent-secondary-reference' || continued.subjectAnchorStrength !== 0.20 || continued.subjectAnchorMode !== 'separate-end-keyframe') throw new Error(`Desktop LTX continuity was not applied: ${JSON.stringify(result.contentGeneration.aiVideoShots)}`);
      const continuity = result.contentGeneration?.continuity;
      const report = result.contentGeneration?.continuityReport;
      if (result.contentGeneration?.seamBlending || result.contentGeneration?.seamFrames !== 0 || continuity?.referenceStrength !== 0.85 || continuity?.subjectAnchorStrength !== 0.20 || continuity?.seamBlending || continuity?.seamFrames !== 0 || result.contentGeneration?.continuityReportStatus !== 200 || report?.schema !== 'content-engine/continuity-v1' || report?.subjectAnchorStrength !== 0.20 || report?.shots?.length !== result.contentGeneration?.shots || report?.shots?.some((item) => !item.temporal || item.temporal.analyzedPairs < 1) || report?.boundaries?.length !== result.contentGeneration?.shots - 1 || report?.boundaries?.some((item) => !item.temporalMotion)) throw new Error(`Desktop continuity report or clean-cut protection was not applied: ${JSON.stringify(result.contentGeneration)}`);
    }
  }
  console.log(`Content Engine ${result.packaged ? 'packaged' : 'development'} launch passed with no editor dependency.${result.contentGeneration ? ` Five-agent generation passed: ${JSON.stringify(result.contentGeneration)}` : ''}`);
} finally {
  clearTimeout(timeout);
  if (child.exitCode === null) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    else child.kill('SIGTERM');
  }
  if (preserveTestFiles) console.log(`Desktop smoke files: ${testRoot}`);
  else rmSync(testRoot, { recursive: true, force: true });
}
