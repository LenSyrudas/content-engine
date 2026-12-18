import { spawn } from 'node:child_process';
import process from 'node:process';

const api = spawn(process.execPath, ['server/index.mjs'], { stdio: 'inherit' });
const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', ...process.argv.slice(2)], { stdio: 'inherit' });
let stopping = false;

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  api.kill();
  vite.kill();
  setTimeout(() => process.exit(code), 150).unref();
}

api.on('exit', (code) => { if (!stopping && code) stop(code); });
vite.on('exit', (code) => { if (!stopping) stop(code ?? 0); });
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());
