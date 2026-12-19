import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'studio-api-'));
const port = await findFreePort();
const api = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const server = spawn(process.execPath, ['server/index.mjs'], { cwd: root, env: { ...process.env, CONTENT_ENGINE_DATA_DIR: dataDir, CONTENT_ENGINE_API_PORT: String(port), CONTENT_MACHINE_LLM_BASE_URL: '', CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
let logs = '';
server.stdout.on('data', (chunk) => { logs += chunk; });
server.stderr.on('data', (chunk) => { logs += chunk; });
async function waitFor(id, expected) {
  for (let attempt = 0; attempt < 180; attempt += 1) {
    const project = await (await fetch(`${api}/api/content-projects/${id}`)).json();
    if (project.status === expected) return project;
    if (project.status === 'failed') throw new Error(JSON.stringify(project));
    await delay(500);
  }
  throw new Error(`Timed out: ${logs}`);
}
async function upload(name, kind) {
  const body = await readFile(path.join(root, 'build', 'icon.png'));
  const response = await fetch(`${api}/api/studio/assets`, { method: 'POST', headers: { 'Content-Type': 'image/png', 'X-File-Name': name, 'X-Asset-Kind': kind, 'X-License': 'Studio test asset', 'X-Provenance': 'Generated application icon', 'X-Rights-Confirmed': 'true' }, body });
  const asset = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(asset));
  return asset;
}
try {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try { if ((await fetch(`${api}/api/health`)).ok) break; } catch { /* Starting. */ }
    await delay(200);
  }
  const image = await upload('reference.png', 'image');
  const logo = await upload('logo.png', 'logo');
  if (!image.sha256 || !image.rightsConfirmed) throw new Error('Asset provenance was not recorded.');
  const kitResponse = await fetch(`${api}/api/studio/brand-kits`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Test Cinema Brand', colors: ['#10131d', '#d8a85c', '#536dfe'], logoAssetId: logo.id, intro: 'A studio presentation', outro: 'Own the moment', safeMarginPercent: 9 }) });
  const kit = await kitResponse.json();
  if (!kitResponse.ok) throw new Error(JSON.stringify(kit));
  const rejectedAnchor = await fetch(`${api}/api/content-projects`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'Reject an unselected persistent anchor', duration: 8, aspectRatio: '16:9', quality: 'draft', subjectAnchorAsset: image.id, assetIds: [] }) });
  if (rejectedAnchor.status !== 400) throw new Error('An unselected subject anchor was accepted.');
  const created = await fetch(`${api}/api/content-projects`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'A golden compass points toward a new world', duration: 8, aspectRatio: '16:9', quality: 'draft', brandKitId: kit.id, subjectAnchorStrength: 0.25, subjectAnchorAsset: image.id, assetIds: [image.id] }) });
  let project = await created.json();
  if (!created.ok) throw new Error(JSON.stringify(project));
  if (project.spec.subjectAnchorStrength !== 0.25 || project.spec.subjectAnchorAsset !== image.id) throw new Error('Persistent subject anchor settings were not preserved.');
  project = await waitFor(project.id, 'awaiting-approval');
  project.package.shots[0].reference_asset = image.id;
  const approved = await fetch(`${api}/api/content-projects/${project.id}/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ package: project.package }) });
  if (!approved.ok) throw new Error(await approved.text());
  project = await waitFor(project.id, 'completed');
  const provenance = await (await fetch(`${api}/api/content-projects/${project.id}/provenance`)).json();
  if (provenance.brandKit.name !== 'Test Cinema Brand' || provenance.userAssets.length !== 2 || !provenance.userAssets.every((asset) => asset.rightsConfirmed)) throw new Error('Production provenance is incomplete.');
  if (!project.package.shots[0].reference_asset || project.package.spec.brandKit.name !== 'Test Cinema Brand') throw new Error('Brand/reference settings were not preserved.');
  console.log(JSON.stringify({ uploadedAssets: 2, brandKit: kit.name, brandedMaster: true, provenanceAssets: provenance.userAssets.length }, null, 2));
} finally {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  await delay(300);
  await rm(dataDir, { recursive: true, force: true });
}
