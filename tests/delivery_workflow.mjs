import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreePort } from './free-port.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = await mkdtemp(path.join(root, 'diagnostics', 'delivery-api-'));
const port = await findFreePort();
const api = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: root,
  env: { ...process.env, CONTENT_ENGINE_DATA_DIR: dataDir, CONTENT_ENGINE_API_PORT: String(port), CONTENT_MACHINE_LLM_BASE_URL: '', CONTENT_ENGINE_LOCAL_VOICE_BASE_URL: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (chunk) => { logs += chunk; });
server.stderr.on('data', (chunk) => { logs += chunk; });

async function waitFor(id, expected = 'completed') {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const response = await fetch(`${api}/api/content-projects/${id}`);
    const project = await response.json();
    if (project.status === expected) return project;
    if (project.status === 'failed') throw new Error(JSON.stringify(project));
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${expected}: ${logs}`);
}

async function exportDelivery(id, delivery) {
  const current = await (await fetch(`${api}/api/content-projects/${id}`)).json();
  for (const shot of current.package.shots) {
    const reviewed = await fetch(`${api}/api/content-projects/${id}/shots/${shot.number}/review`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'accepted', note: 'Technical acceptance: current branded and clean clips inspected.', defectTags: [] }),
    });
    if (!reviewed.ok) throw new Error(await reviewed.text());
  }
  const approval = await fetch(`${api}/api/content-projects/${id}/studio-release`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      approver: 'Studio acceptance reviewer',
      declarations: { intendedUse: 'Technical acceptance only', aiDisclosure: 'ai-assisted', assetTalentConsent: true, rightsReviewStatus: 'reviewed' },
      checklist: { picture: true, sound: true, accessibility: true, rightsConsent: true, legal: true },
    }),
  });
  if (!approval.ok) throw new Error(await approval.text());
  const response = await fetch(`${api}/api/content-projects/${id}/delivery`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ delivery }),
  });
  const project = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(project));
  return waitFor(id);
}

try {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { if ((await fetch(`${api}/api/content-engine/status`)).ok) break; } catch { /* Starting. */ }
    await delay(200);
  }
  const created = await fetch(`${api}/api/content-projects`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'A deep-sea library illuminates as a whale passes overhead', contentType: 'short-film', aspectRatio: '16:9', duration: 8, quality: 'draft', reviewMode: false }),
  });
  let project = await created.json();
  if (!created.ok) throw new Error(JSON.stringify(project));
  project = await waitFor(project.id);
  const projectRoot = path.join(dataDir, 'content_engine', 'projects', project.id);
  const branded = await readFile(path.join(projectRoot, 'frames', 'shot-01.png'));
  const clean = await readFile(path.join(projectRoot, 'frames', 'scene-01.png'));
  if (branded.equals(clean)) throw new Error('Clean scene plate is identical to the branded plate.');
  const cleanResponse = await fetch(`${api}${project.cleanMasterUrl}`);
  if (!cleanResponse.ok || (await cleanResponse.arrayBuffer()).byteLength < 1000) throw new Error('Clean master is missing.');

  const unapproved = await fetch(`${api}/api/content-projects/${project.id}/delivery`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ delivery: { preset: 'social' } }),
  });
  if (unapproved.status !== 409) throw new Error('Delivery export bypassed the human release gate.');
  const unreviewedRelease = await fetch(`${api}/api/content-projects/${project.id}/studio-release`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      approver: 'Studio acceptance reviewer',
      declarations: { intendedUse: 'Technical acceptance only', aiDisclosure: 'ai-assisted', assetTalentConsent: true, rightsReviewStatus: 'reviewed' },
      checklist: { picture: true, sound: true, accessibility: true, rightsConsent: true, legal: true },
    }),
  });
  if (unreviewedRelease.status !== 400 || !(await unreviewedRelease.text()).includes('Every shot must be reviewed and accepted')) {
    throw new Error('The release gate accepted unreviewed picture shots.');
  }

  project = await exportDelivery(project.id, { preset: 'social', picture: 'clean', resolution: 'source', captions: 'burned' });
  if (project.media.delivery.width !== 1280 || project.media.delivery.height !== 720 || project.media.delivery.captions !== 'burned') throw new Error('Social delivery metadata is incorrect.');
  if (!existsSync(path.join(projectRoot, 'delivery', 'captions.ass'))) throw new Error('Safe-margin ASS captions are missing.');
  if (project.media.audio.sampleRate !== 48000 || !Number.isFinite(project.media.audio.measuredIntegratedLUFS) || !Number.isFinite(project.media.audio.measuredTruePeakDBTP)) throw new Error('Measured professional audio QC is missing.');
  for (const key of ['master', 'cleanMaster', 'mixedAudio', 'captions']) {
    if (!project.studioApproval?.artifactSha256?.[key]) throw new Error(`Approval is missing its ${key} artifact hash.`);
  }
  // Changing only the clean master must block a clean export even though the branded
  // master is still byte-identical to its approved hash.
  const cleanMasterPath = path.join(projectRoot, 'clean-master.mp4');
  const approvedCleanMaster = await readFile(cleanMasterPath);
  await writeFile(cleanMasterPath, Buffer.concat([approvedCleanMaster, Buffer.from('unapproved-clean-revision')]));
  const changedClean = await fetch(`${api}/api/content-projects/${project.id}/delivery`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ delivery: { preset: 'social', picture: 'clean', resolution: 'source', captions: 'sidecar' } }),
  });
  if (changedClean.status !== 409 || !(await changedClean.text()).includes('requested clean master')) {
    throw new Error('A changed clean master bypassed artifact-specific approval.');
  }
  await writeFile(cleanMasterPath, approvedCleanMaster);
  if (project.media.finishing.look !== 'neutral') throw new Error('New masters should default to neutral finishing.');
  const finishing = await fetch(`${api}/api/content-projects/${project.id}/finishing`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ look: 'filmic' }) });
  if (!finishing.ok) throw new Error(await finishing.text());
  project = await waitFor(project.id);
  if (project.media.finishing.look !== 'filmic' || project.studioApproval !== null) throw new Error('Finishing did not remaster and invalidate approval.');
  const invalidatedPackage = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'));
  const invalidatedProvenance = JSON.parse(await readFile(path.join(projectRoot, 'provenance.json'), 'utf8'));
  if (invalidatedPackage.studioRelease || invalidatedProvenance.humanApproval || existsSync(path.join(projectRoot, 'studio-release.json'))) {
    throw new Error('Approval invalidation left contradictory package, provenance, or release artifacts.');
  }

  project = await exportDelivery(project.id, { preset: 'web', picture: 'branded', resolution: '4k', captions: 'sidecar' });
  if (project.media.delivery.width !== 3840 || project.media.delivery.height !== 2160 || !project.media.delivery.upscaled) throw new Error('4K probe verification failed.');
  const zipResponse = await fetch(`${api}${project.deliveryZipUrl}`);
  const zip = Buffer.from(await zipResponse.arrayBuffer());
  if (!zipResponse.ok || zip.length < 1000) throw new Error('Delivery ZIP is missing.');
  const zipPath = path.join(dataDir, 'delivery-test.zip');
  await writeFile(zipPath, zip);
  const zipCheck = spawnSync('python', ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); required={"web-branded-4k.mp4","captions.srt","captions.vtt","mixed-audio.wav","provenance.json","studio-release.json","delivery-manifest.json","SHA256SUMS.txt"}; missing=required-set(z.namelist()); assert not missing, missing; assert z.testzip() is None; print(len(z.namelist()))', zipPath], { encoding: 'utf8' });
  if (zipCheck.status !== 0) throw new Error(zipCheck.stderr);
  const zipIntegrityScript = [
    'import hashlib,sys,zipfile',
    'from pathlib import Path',
    'z=zipfile.ZipFile(sys.argv[1])',
    'assert z.read("delivery-manifest.json") == Path(sys.argv[2]).read_bytes(), "ZIP and on-disk manifests diverge"',
    'lines=z.read("SHA256SUMS.txt").decode("utf-8").splitlines()',
    'assert lines',
    'for line in lines:',
    '    expected,name=line.split("  ",1)',
    '    actual=hashlib.sha256(z.read(name)).hexdigest()',
    '    assert actual == expected, (name,actual,expected)',
    'print("all ZIP checksums verified")',
  ].join('\n');
  const zipIntegrity = spawnSync('python', ['-c', zipIntegrityScript, zipPath, path.join(projectRoot, 'delivery', 'delivery-manifest.json')], { encoding: 'utf8' });
  if (zipIntegrity.status !== 0) throw new Error(zipIntegrity.stderr);

  project = await exportDelivery(project.id, { preset: 'prores', picture: 'clean', resolution: 'source', captions: 'sidecar' });
  if (project.media.delivery.videoCodec !== 'ProRes 422 HQ' || project.media.delivery.audioCodec !== 'PCM 24-bit') throw new Error('ProRes preset is incorrect.');
  const prores = await stat(path.join(projectRoot, 'delivery', project.media.delivery.fileName));
  if (prores.size < 1000) throw new Error('ProRes file is empty.');
  const pcmSourceScript = [
    'import subprocess,sys',
    'from pathlib import Path',
    'from content_engine.ffmpeg import FFmpeg',
    'f=FFmpeg(Path.cwd()).binary',
    'def decode(path):',
    '    return subprocess.check_output([f,"-v","error","-i",path,"-map","0:a:0","-ac","2","-ar","48000","-f","s16le","pipe:1"])',
    'original=decode(sys.argv[1])',
    'delivered=decode(sys.argv[2])',
    'assert len(original) == len(delivered), (len(original),len(delivered))',
    'assert original == delivered, "ProRes audio is not a bit-exact decode of the preserved PCM mix"',
    'print("PCM source is bit-exact")',
  ].join('\n');
  const pcmSource = spawnSync('python', ['-c', pcmSourceScript, path.join(projectRoot, 'mixed-audio.wav'), path.join(projectRoot, 'delivery', project.media.delivery.fileName)], { cwd: root, encoding: 'utf8' });
  if (pcmSource.status !== 0) throw new Error(pcmSource.stderr);
  const colorCheck = spawnSync('python', ['-c', 'import subprocess,sys; from pathlib import Path; from content_engine.ffmpeg import FFmpeg; f=FFmpeg(Path.cwd()).binary; files=sys.argv[1:]; lines=[]; [(lines.extend([line.strip() for line in subprocess.run([f,"-hide_banner","-i",file],capture_output=True,text=True).stderr.splitlines() if "Stream " in line and "Video:" in line])) for file in files]; assert len(lines)==len(files), lines; assert all("bt709" in line.lower() and "unknown" not in line.lower() for line in lines), lines; print("\\n".join(lines))', path.join(projectRoot, 'master.mp4'), path.join(projectRoot, 'delivery', 'web-branded-4k.mp4'), path.join(projectRoot, 'delivery', project.media.delivery.fileName)], { cwd: root, encoding: 'utf8' });
  if (colorCheck.status !== 0) throw new Error(`Complete BT.709 metadata missing: ${colorCheck.stderr}`);

  // Version snapshots intentionally preserve the prior approved state for comparison.
  // Restoring one must nevertheless invalidate every public approval artifact.
  const versions = await (await fetch(`${api}/api/content-projects/${project.id}/versions`)).json();
  const approvedSnapshot = versions.find((version) => version.reason === 'Before delivery export');
  if (!approvedSnapshot) throw new Error('No approved pre-delivery snapshot was available for restore testing.');
  const restoredVersionResponse = await fetch(`${api}/api/content-projects/${project.id}/versions/${approvedSnapshot.id}/restore`, { method: 'POST' });
  project = await restoredVersionResponse.json();
  if (!restoredVersionResponse.ok) throw new Error(JSON.stringify(project));
  const restoredVersionPackage = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'));
  const restoredVersionProvenance = JSON.parse(await readFile(path.join(projectRoot, 'provenance.json'), 'utf8'));
  if (project.studioApproval || restoredVersionPackage.studioRelease || restoredVersionProvenance.humanApproval || existsSync(path.join(projectRoot, 'studio-release.json'))) {
    throw new Error('Version restore retained stale approval in project, package, provenance, or release artifacts.');
  }

  const backupResponse = await fetch(`${api}${project.backupUrl}`);
  const backup = Buffer.from(await backupResponse.arrayBuffer());
  if (!backupResponse.ok || backup.length < 1000) throw new Error(`Backup failed: ${backup.toString().slice(0, 500)}`);
  const restoreResponse = await fetch(`${api}/api/content-projects/restore`, { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: backup });
  const restored = await restoreResponse.json();
  if (!restoreResponse.ok || restored.id === project.id || restored.status !== 'completed') throw new Error(JSON.stringify(restored));
  const restoredVideo = await fetch(`${api}${restored.videoUrl}`);
  if (!restoredVideo.ok || (await restoredVideo.arrayBuffer()).byteLength < 1000) throw new Error('Restored master cannot be opened.');
  if (restored.studioApproval !== null) throw new Error('Restored production retained stale human approval.');
  const restoredRoot = path.join(dataDir, 'content_engine', 'projects', restored.id);
  const restoredPackage = JSON.parse(await readFile(path.join(restoredRoot, 'package.json'), 'utf8'));
  const restoredProvenance = JSON.parse(await readFile(path.join(restoredRoot, 'provenance.json'), 'utf8'));
  if (restoredPackage.studioRelease || restoredProvenance.humanApproval || existsSync(path.join(restoredRoot, 'studio-release.json'))) {
    throw new Error('Backup restore retained approval in package, provenance, or release artifacts.');
  }

  const healthResponse = await fetch(`${api}/api/content-engine/health`);
  const health = await healthResponse.json();
  if (!health.ready || health.disk.freeBytes <= 0 || !health.managedProviders) throw new Error('Operational health is incomplete.');
  const diagnosticsResponse = await fetch(`${api}/api/content-engine/diagnostics`);
  const diagnostics = Buffer.from(await diagnosticsResponse.arrayBuffer());
  if (!diagnosticsResponse.ok || diagnostics.length < 500) throw new Error('Diagnostics bundle is missing.');
  const diagnosticsPath = path.join(dataDir, 'diagnostics-test.zip');
  await writeFile(diagnosticsPath, diagnostics);
  const diagnosticsCheck = spawnSync('python', ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); names=z.namelist(); assert "health.json" in names and "providers.json" in names and "operations.jsonl" in names; assert not any("provider.env" in n or ".env" in n for n in names); assert z.testzip() is None', diagnosticsPath], { encoding: 'utf8' });
  if (diagnosticsCheck.status !== 0) throw new Error(diagnosticsCheck.stderr);

  const report = {
    cleanScenePlates: true,
    cleanMaster: true,
    burnedCaptionSafeMargins: true,
    socialDimensions: [1280, 720],
    verified4KDimensions: [3840, 2160],
    deliveryZipFiles: Number(zipCheck.stdout.trim()),
    zipChecksumsVerified: true,
    cleanMasterApprovalBinding: true,
    proresPcmSourceBitExact: true,
    versionRestoreInvalidatesApprovalEverywhere: true,
    proresBytes: prores.size,
    backupRestoredAs: restored.id,
  };
  await writeFile(path.join(root, 'diagnostics', 'delivery-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  await delay(300);
  await rm(dataDir, { recursive: true, force: true });
}
