import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const KOKORO_VOICES = ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse'];

// Packaged builds keep Python scripts outside app.asar under <engineRoot>/v4/engine.
export function kokoroScriptPath() {
  const engineRoot = process.env.CONTENT_ENGINE_ENGINE_ROOT;
  if (engineRoot) {
    const candidate = path.resolve(engineRoot, 'v4', 'engine', 'kokoro_speak.py');
    if (existsSync(candidate)) return candidate;
  }
  return path.resolve(MODULE_DIR, '..', 'engine', 'kokoro_speak.py');
}

export function narrationModelPaths(dataRoot) {
  const base = path.join(dataRoot, 'v4', 'models', 'kokoro');
  return { model: path.join(base, 'kokoro-v1.0.onnx'), voices: path.join(base, 'voices-v1.0.bin') };
}

/**
 * Synthesizes narration segments with Kokoro-82M ONNX in the bundled engine Python (CPU).
 * segments: [{ id, text, voice?, speed?, output }] where output is the destination WAV path.
 */
export function synthesizeNarration({
  python, dataRoot, segments, store = null, scriptPath = null,
  spawnImpl = spawn, timeoutMs = 15 * 60 * 1000, signal,
}) {
  return new Promise((resolve, reject) => {
    (async () => {
      if (!python) throw new Error('The engine runtime Python is required for narration.');
      if (store && !(await store.packInstalled('kokoro-82m'))) throw new Error('Install the kokoro-82m model pack first.');
      const list = (segments || []).filter((segment) => String(segment.text || '').trim());
      if (!list.length) { resolve([]); return; }
      const { model, voices } = narrationModelPaths(dataRoot);
      const payload = JSON.stringify({
        model, voices,
        segments: list.map((segment) => ({
          id: String(segment.id || ''), text: String(segment.text).trim(),
          voice: segment.voice || 'marin', speed: segment.speed ?? 1, output: segment.output,
        })),
      });
      const child = spawnImpl(python, [scriptPath || kokoroScriptPath()], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error); else resolve(value);
      };
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill();
        finish(new Error(`Kokoro narration timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      const onAbort = () => {
        if (child.exitCode === null) child.kill();
        finish(new Error('Kokoro narration was cancelled.'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      child.on('error', (error) => finish(new Error(`Could not start the Kokoro worker: ${error.message}`)));
      child.stdout?.on('data', (chunk) => { stdout = `${stdout}${chunk}`.slice(-400000); });
      child.stderr?.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-8000); });
      child.on('close', (code) => {
        if (code !== 0) {
          finish(new Error(`Kokoro narration failed (exit ${code}): ${stderr.trim().slice(-1200) || stdout.trim().slice(-600)}`));
          return;
        }
        try {
          const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
          const parsed = JSON.parse(line);
          finish(null, parsed.segments || []);
        } catch (error) {
          finish(new Error(`Kokoro returned an unreadable result: ${error.message}. Output: ${stdout.trim().slice(-400)}`));
        }
      });
      child.stdin?.end(payload);
    })().catch(reject);
  });
}
