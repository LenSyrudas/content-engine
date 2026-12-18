import { appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

const SECRET_KEY = /(api.?key|secret|token|password|authorization|cookie|credential)/i;

export function sanitizeOperationalValue(value, depth = 0) {
  if (depth > 8) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => sanitizeOperationalValue(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !SECRET_KEY.test(key)).map(([key, item]) => [key, sanitizeOperationalValue(item, depth + 1)]));
  }
  if (typeof value === 'string') {
    return value
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]')
      .replace(/((?:API.?KEY|SECRET|TOKEN|PASSWORD|AUTHORIZATION)\s*[=:]\s*)\S+/gi, '$1[redacted]')
      .slice(0, 12000);
  }
  return value;
}

export function createOperations({ dataRoot }) {
  const root = path.join(dataRoot, 'content_engine');
  const logRoot = path.join(root, 'logs');
  const logPath = path.join(logRoot, 'operations.jsonl');
  const maximumBytes = 2 * 1024 * 1024;
  const rotations = 4;
  let queue = Promise.resolve();

  async function rotateIfNeeded(incoming) {
    try {
      const current = await stat(logPath);
      if (current.size + incoming < maximumBytes) return;
    } catch { return; }
    for (let index = rotations; index >= 1; index -= 1) {
      const source = index === 1 ? logPath : `${logPath}.${index - 1}`;
      const target = `${logPath}.${index}`;
      if (existsSync(source)) await rename(source, target).catch(() => {});
    }
  }

  function log(level, event, details = {}) {
    const record = JSON.stringify(sanitizeOperationalValue({ timestamp: new Date().toISOString(), level, event, ...details })) + '\n';
    queue = queue.then(async () => {
      await mkdir(logRoot, { recursive: true });
      await rotateIfNeeded(Buffer.byteLength(record));
      await appendFile(logPath, record, { encoding: 'utf8', mode: 0o600 });
    }).catch(() => {});
    return queue;
  }

  async function diagnosticsFiles() {
    const files = [];
    for (const name of ['operations.jsonl', ...Array.from({ length: rotations }, (_, index) => `operations.jsonl.${index + 1}`)]) {
      const source = path.join(logRoot, name);
      if (!existsSync(source)) continue;
      const content = await readFile(source, 'utf8');
      const safe = content.split(/\r?\n/).filter(Boolean).map((line) => {
        try { return JSON.stringify(sanitizeOperationalValue(JSON.parse(line))); }
        catch { return JSON.stringify({ event: 'unparsed-log-line', content: sanitizeOperationalValue(line) }); }
      }).join('\n');
      files.push({ name, content: safe + '\n' });
    }
    return files;
  }

  return { log, diagnosticsFiles, logRoot };
}
