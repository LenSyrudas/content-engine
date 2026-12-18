import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = 7199;
const server = spawn(process.execPath, ['dev.mjs', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
let logs = '';
server.stdout.on('data', (chunk) => { logs += chunk; });
server.stderr.on('data', (chunk) => { logs += chunk; });
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (server.exitCode !== null) throw new Error(logs);
    try {
      const page = await fetch(`http://127.0.0.1:${port}/`);
      const html = await page.text();
      const health = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (page.ok && html.includes('Content Engine') && health.ok) {
        ready = true;
        break;
      }
    } catch { /* Wait for Vite and the API. */ }
    await delay(250);
  }
  if (!ready) throw new Error(`Development app did not start: ${logs}`);
  console.log(`Development app and forwarded API proxy are ready on port ${port}.`);
} finally {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  await delay(300);
}
