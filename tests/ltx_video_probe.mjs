import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, link, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const services = path.join(root, '.local-services');
const comfy = path.join(services, 'ComfyUI-DirectML');
const output = path.join(root, 'diagnostics', 'ltx-probe-output');
const workflow = JSON.parse(await readFile(path.join(root, 'workflows', 'ltx-video-api.json'), 'utf8'));
const replacements = {
  '{{prompt}}': 'Cinematic live-action footage of a small red sailboat moving across a turquoise ocean. White waves roll and splash around the hull. The camera tracks smoothly sideways at water level. Warm late-afternoon sunlight, detailed water, natural realistic motion, no text.',
  '{{negative_prompt}}': 'low quality, worst quality, deformed, distorted, disfigured, motion smear, motion artifacts, bad anatomy, ugly, text, watermark, static image',
  '{{width}}': Number(process.env.LTX_WIDTH || 384),
  '{{height}}': Number(process.env.LTX_HEIGHT || 256),
  '{{frames}}': Number(process.env.LTX_FRAMES || 25),
  '{{fps}}': 24,
  '{{seed}}': 481516,
  '{{filename_prefix}}': 'ContentEngineLTXProbe',
};
function substitute(value) {
  if (Array.isArray(value)) return value.map(substitute);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item)]));
  if (typeof value === 'string' && value in replacements) return replacements[value];
  return value;
}
workflow['7'].inputs.steps = Number(process.env.LTX_STEPS || 8);
const rendered = substitute(workflow);
let child;
let stopping = false;
let logs = '';
async function stop() {
  if (!child || child.exitCode !== null || stopping) return;
  stopping = true;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else child.kill('SIGTERM');
}
async function install(source, target) {
  await mkdir(path.dirname(target), { recursive: true });
  if (!existsSync(target)) await link(source, target);
}
try {
  await install(path.join(services, 'downloads', 'ltx-video-2b-v0.9.5.safetensors'), path.join(services, 'ComfyUI', 'models', 'checkpoints', 'ltx-video-2b-v0.9.5.safetensors'));
  await install(path.join(services, 'downloads', 't5xxl_fp16.safetensors'), path.join(services, 'ComfyUI', 'models', 'text_encoders', 't5xxl_fp16.safetensors'));
  await mkdir(output, { recursive: true });
  const modelPaths = path.join(root, 'diagnostics', 'ltx-probe-models.yaml');
  const modelRoot = path.join(services, 'ComfyUI', 'models').replace(/\\/g, '/');
  await writeFile(modelPaths, `content_engine:\n  base_path: '${modelRoot}'\n  checkpoints: checkpoints\n  text_encoders: text_encoders\n`);
  const args = ['main.py', '--directml', '--use-split-cross-attention', '--extra-model-paths-config', modelPaths, '--listen', '127.0.0.1', '--port', '8188', '--output-directory', output];
  child = spawn(path.join(services, 'comfyui-directml-venv', 'Scripts', 'python.exe'), args, { cwd: comfy, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });
  const deadline = Date.now() + 270000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`ComfyUI exited with code ${child.exitCode}.\n${logs}`);
    try { if ((await fetch('http://127.0.0.1:8188/system_stats', { signal: AbortSignal.timeout(1000) })).ok) { ready = true; break; } } catch { /* Starting. */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!ready) throw new Error(`ComfyUI did not start.\n${logs}`);
  console.log('ComfyUI ready; submitting native LTX video graph.');
  const started = Date.now();
  const response = await fetch('http://127.0.0.1:8188/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: rendered }) });
  const created = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(created));
  console.log(`Prompt ${created.prompt_id}`);
  let record;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`ComfyUI exited during generation.\n${logs}`);
    const history = await (await fetch(`http://127.0.0.1:8188/history/${created.prompt_id}`)).json();
    record = history[created.prompt_id];
    if (record) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  await writeFile(path.join(root, 'diagnostics', 'ltx-probe.log'), logs);
  if (!record) throw new Error(`Generation exceeded the probe deadline.\n${logs}`);
  await writeFile(path.join(root, 'diagnostics', 'ltx-probe-history.json'), JSON.stringify(record, null, 2));
  if (record.status?.status_str === 'error') throw new Error(JSON.stringify(record.status));
  const items = Object.values(record.outputs || {}).flatMap((item) => [...(item.videos || []), ...(item.gifs || []), ...(item.images || [])]);
  if (!items.length) throw new Error(`No video output: ${JSON.stringify(record)}`);
  const item = items[0];
  const source = path.join(output, item.subfolder || '', item.filename);
  const target = path.join(root, 'diagnostics', 'ltx-native-generated.mp4');
  await copyFile(source, target);
  console.log(JSON.stringify({ status: 'passed', output: target, elapsedSeconds: Math.round((Date.now() - started) / 1000), item }, null, 2));
} catch (error) {
  await writeFile(path.join(root, 'diagnostics', 'ltx-probe-error.txt'), `${error.stack || error}\n\n${logs}`);
  console.error(error);
  process.exitCode = 1;
} finally {
  await stop();
}
