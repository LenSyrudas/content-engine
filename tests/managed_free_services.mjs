import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalHttpServiceManager } from '../server/local-http-service.mjs';
import { downloadVerified } from '../server/local-service-utils.mjs';
import { findFreePort, listenOnFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporary = await mkdtemp(path.join(root, 'diagnostics', 'managed-free-contract-'));
const payload = Buffer.alloc(384 * 1024);
for (let index = 0; index < payload.length; index += 1) payload[index] = index % 251;

let rangedRequests = 0;
const downloads = createServer((req, res) => {
  const range = req.headers.range?.match(/^bytes=(\d+)-$/);
  const start = range ? Number(range[1]) : 0;
  if (range) rangedRequests += 1;
  res.writeHead(range ? 206 : 200, {
    'Content-Length': payload.length - start,
    ...(range ? { 'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}` } : {}),
  });
  let offset = start;
  const write = () => {
    if (offset >= payload.length) { res.end(); return; }
    const end = Math.min(payload.length, offset + 4096);
    res.write(payload.subarray(offset, end));
    offset = end;
    setTimeout(write, 2);
  };
  write();
});
const downloadsPort = await listenOnFreePort(downloads);
const item = { name: 'verified-fixture.bin', url: `http://127.0.0.1:${downloadsPort}/artifact`, bytes: payload.length, sha256: createHash('sha256').update(payload).digest('hex') };

const external = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ready: true }));
});
const externalPort = await listenOnFreePort(external);

async function listening(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(500);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
  });
}

try {
  const firstController = new AbortController();
  let cancelled = false;
  let caught = null;
  try {
    await downloadVerified(item, temporary, {
      controller: firstController,
      assertActive: () => { if (cancelled) throw new Error('Installation cancelled.'); },
      onProgress: ({ phase, received }) => {
        if (phase === 'downloading' && received >= 32768) {
          cancelled = true;
          firstController.abort();
        }
      },
    });
  } catch (error) { caught = error; }
  if (!caught) throw new Error('The cancellation contract did not stop the active download.');
  const partial = path.join(temporary, `${item.name}.part`);
  const partialBytes = (await stat(partial)).size;
  if (partialBytes <= 0 || partialBytes >= item.bytes) throw new Error(`Cancellation did not preserve a resumable partial file: ${partialBytes}`);

  const resumed = await downloadVerified(item, temporary, { controller: new AbortController(), assertActive: () => {} });
  if (rangedRequests < 1 || !(await readFile(resumed)).equals(payload)) throw new Error('The verified download did not resume correctly.');

  const externalManager = createLocalHttpServiceManager({
    name: 'External fixture', endpoint: `http://127.0.0.1:${externalPort}`, healthPath: '/health', dataRoot: temporary, engineRoot: temporary, folder: 'unused',
    discover: async () => null, launch: async () => { throw new Error('External detection must not launch a process.'); }, configure: () => {},
  });
  const detected = await externalManager.start();
  if (!detected.running || !detected.external || detected.managed) throw new Error('External service detection failed.');
  await externalManager.stop();
  if (!await listening(externalPort)) throw new Error('The manager stopped an external service.');

  const managedPort = await findFreePort();
  const managed = createLocalHttpServiceManager({
    name: 'Managed fixture', endpoint: `http://127.0.0.1:${managedPort}`, healthPath: '/health', dataRoot: temporary, engineRoot: temporary, folder: 'fixture',
    discover: async () => ({ available: true }),
    launch: async () => ({
      executable: process.execPath,
      args: ['-e', `require("node:http").createServer((req,res)=>{res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({ready:true,pid:process.pid}))}).listen(${managedPort},"127.0.0.1")`],
      cwd: temporary, env: {},
    }),
    configure: () => {}, readyTimeoutSeconds: 10,
  });
  await managed.initialize();
  const started = await managed.start();
  const health = await (await fetch(`http://127.0.0.1:${managedPort}/health`)).json();
  if (!started.running || !started.managed || started.external || !started.processId || health.pid !== started.processId || !await listening(managedPort)) throw new Error(`Managed service did not start with process ownership: ${JSON.stringify({ started, health })}`);
  await managed.stop();
  const remainingHealth = await fetch(`http://127.0.0.1:${managedPort}/health`).then((response) => response.json()).catch(() => null);
  if (await listening(managedPort)) throw new Error(`Managed service did not stop: started=${JSON.stringify(started)} remaining=${JSON.stringify(remainingHealth)} stopped=${JSON.stringify(managed.state())}`);
  await managed.initialize();
  const restarted = await managed.start();
  if (!restarted.running || !restarted.managed) throw new Error('Managed service did not rediscover and restart.');
  await managed.stop();
  if (await listening(managedPort)) throw new Error('Restarted managed service did not shut down.');

  const report = {
    cancellationPreservedBytes: partialBytes,
    resumableRangeRequests: rangedRequests,
    checksumVerified: true,
    externalServicePreserved: true,
    managedStartStopRestart: true,
    portsClosed: !(await listening(managedPort)),
  };
  await writeFile(path.join(root, 'diagnostics', 'managed-free-services-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await new Promise((resolve) => downloads.close(resolve));
  await new Promise((resolve) => external.close(resolve));
  // Keep the tiny verified fixture for diagnostics; Windows can briefly lock a stopped child's former cwd.
}
