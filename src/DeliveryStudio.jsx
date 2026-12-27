import { useEffect, useState } from 'react';
import { Archive, Captions, Check, Download, FileUp, Film, LoaderCircle, ShieldCheck, SlidersHorizontal } from 'lucide-react';

const CHECKS = [
  ['picture', 'Picture, camera direction, continuity, and final frame review completed'],
  ['sound', 'Sound, narration, measured loudness, and true peak reviewed'],
  ['accessibility', 'Caption accuracy, timing, readability, and safe margins reviewed'],
  ['rightsConsent', 'Asset licenses, talent/voice consent, and AI disclosure reviewed'],
  ['legal', 'Legal or authorized client release approval completed'],
];
const DEFAULT_DECLARATIONS = { intendedUse: 'Client and public distribution', aiDisclosure: 'ai-assisted', assetTalentConsent: false, rightsReviewStatus: 'pending' };

export default function DeliveryStudio({ project, setProject, onOpenReview }) {
  const current = project.media?.delivery || project.package?.deliverySettings || {};
  const [preset, setPreset] = useState(current.preset || 'social');
  const [picture, setPicture] = useState(current.picture || 'clean');
  const [resolution, setResolution] = useState(current.resolution || 'source');
  const [captions, setCaptions] = useState(current.captions || 'sidecar');
  const [finishingLook, setFinishingLook] = useState(project.package?.finishing?.look || 'filmic');
  const [declarations, setDeclarations] = useState({ ...DEFAULT_DECLARATIONS, ...(project.declarations || {}) });
  const [checklist, setChecklist] = useState({});
  const [approver, setApprover] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [operationsHealth, setOperationsHealth] = useState(null);

  useEffect(() => {
    fetch('/api/content-engine/health').then(async (response) => {
      if (response.ok) setOperationsHealth(await response.json());
    }).catch(() => {});
  }, [project.id, project.status]);

  useEffect(() => {
    setPreset(current.preset || 'social');
    setPicture(current.picture || 'clean');
    setResolution(current.resolution || 'source');
    setCaptions(current.captions || 'sidecar');
    setFinishingLook(project.package?.finishing?.look || 'filmic');
    setDeclarations({ ...DEFAULT_DECLARATIONS, ...(project.declarations || {}) });
    setChecklist({});
    setApprover('');
  }, [project.id, project.updatedAt]);

  async function request(endpoint, body) {
    const response = await fetch(`/api/content-projects/${project.id}/${endpoint}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'The studio operation failed.');
    setProject(data);
  }

  async function run(action) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (caught) { setError(caught.message); }
    finally { setBusy(false); }
  }

  const exportDelivery = () => run(() => request('delivery', { delivery: { preset, picture, resolution, captions } }));
  const applyFinishing = () => run(() => request('finishing', { look: finishingLook }));
  const approveRelease = () => run(() => request('studio-release', { declarations, approver, checklist }));

  async function restoreBackup(file) {
    if (!file) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/content-projects/restore', { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Project restore failed.');
      setProject(data);
    } catch (caught) { setError(caught.message); }
    finally { setBusy(false); }
  }

  const delivery = project.media?.delivery;
  const approved = Boolean(project.studioApproval?.approvedAt);
  const reviewSummary = project.reviewSummary || { total: 0, accepted: 0, unreviewed: 0, rejected: 0, ready: false };
  const audio = project.media?.audio;
  return <div className="delivery-studio">
    <div className="delivery-intro"><div><small>STUDIO DELIVERY</small><h3>Finish once. Deliver with a documented release.</h3><p>Export from the preserved branded or clean master. Clean picture is rendered from unbranded scene plates—not covered up afterward.</p></div><ShieldCheck size={38} /></div>
    <div className="delivery-controls">
      <label>Platform / codec<select value={preset} onChange={(event) => setPreset(event.target.value)}><option value="social">Social · H.264 MP4</option><option value="web">Web · H.264 MP4</option><option value="prores">Editorial · ProRes 422 HQ MOV</option></select></label>
      <label>Picture<select value={picture} onChange={(event) => setPicture(event.target.value)}><option value="clean">Clean master</option><option value="branded">Branded master</option></select></label>
      <label>Resolution<select value={resolution} onChange={(event) => setResolution(event.target.value)}><option value="source">Production resolution</option><option value="4k">4K UHD · Lanczos upscale</option></select></label>
      <label>Captions<select value={captions} onChange={(event) => setCaptions(event.target.value)}><option value="sidecar">SRT + WebVTT sidecars</option><option value="burned">Burned in · 8% safe margins</option></select></label>
      <label>Master finishing<select value={finishingLook} onChange={(event) => setFinishingLook(event.target.value)}><option value="neutral">Neutral · no added grain or vignette</option><option value="filmic">Filmic · subtle grain and vignette</option></select></label>
    </div>
    <div className="delivery-note">48 kHz professional audio · BT.709 color metadata · 24 fps. Measured mix: {Number.isFinite(audio?.measuredIntegratedLUFS) ? `${audio.measuredIntegratedLUFS.toFixed(1)} LUFS integrated${Number.isFinite(audio?.measuredTruePeakDBTP) ? ` · ${audio.measuredTruePeakDBTP.toFixed(1)} dBTP` : ''}` : 'remaster audio to measure LUFS and true peak'}. Measurements support QC; they do not replace listening or picture review.</div>
    {operationsHealth && <div className="delivery-note">Workstation: {(operationsHealth.disk.freeBytes / 1024 ** 3).toFixed(1)} GB free · {operationsHealth.queue.active} active · {operationsHealth.queue.queued} queued · {operationsHealth.recoverable.length} recoverable production{operationsHealth.recoverable.length === 1 ? '' : 's'} · diagnostics exclude provider credentials</div>}
    {finishingLook !== (project.package?.finishing?.look || 'filmic') && <button className="secondary-button" disabled={busy} onClick={applyFinishing}><SlidersHorizontal size={15} /> Apply finishing and rebuild both masters</button>}
    {resolution === '4k' && <div className="delivery-note">4K export scales the preserved master with Lanczos. It does not claim newly generated native 4K provider footage.</div>}

    <section className="studio-release-gate">
      <div><small>HUMAN RELEASE GATE</small><h3>Rights, provenance, and approval</h3><p>These attestations are supplied by a person. Content Engine records them; it cannot grant rights or certify creative or legal approval.</p></div>
      <div className="delivery-controls">
        <label>Intended use<input value={declarations.intendedUse} maxLength={500} onChange={(event) => setDeclarations((value) => ({ ...value, intendedUse: event.target.value }))} /></label>
        <label>AI disclosure<select value={declarations.aiDisclosure} onChange={(event) => setDeclarations((value) => ({ ...value, aiDisclosure: event.target.value }))}><option value="ai-generated">AI-generated content</option><option value="ai-assisted">AI-assisted production</option><option value="no-generative-ai">No generative AI content</option></select></label>
        <label>Rights review<select value={declarations.rightsReviewStatus} onChange={(event) => setDeclarations((value) => ({ ...value, rightsReviewStatus: event.target.value }))}><option value="pending">Pending</option><option value="reviewed">Reviewed by authorized person</option></select></label>
      </div>
      <label className="ducking-control"><input type="checkbox" checked={declarations.assetTalentConsent} onChange={(event) => setDeclarations((value) => ({ ...value, assetTalentConsent: event.target.checked }))} /> Required asset licenses and talent/voice consents have been obtained and verified</label>
      {!reviewSummary.ready && <div className="delivery-note">Shot picture review: {reviewSummary.accepted} / {reviewSummary.total} accepted{reviewSummary.rejected ? ` · ${reviewSummary.rejected} rejected` : ''}. <a href="#" onClick={(event) => { event.preventDefault(); onOpenReview?.(); }}>Open the completed-shot review theater</a> to accept every current shot before picture release.</div>}
      <div className="release-checklist">{CHECKS.map(([key, label]) => <label key={key}><input type="checkbox" disabled={key === 'picture' && !reviewSummary.ready} checked={Boolean(checklist[key])} onChange={(event) => setChecklist((value) => ({ ...value, [key]: event.target.checked }))} /> {label}{key === 'picture' && !reviewSummary.ready ? ' — accept every shot first' : ''}</label>)}</div>
      <label>Approver name<input value={approver} maxLength={160} onChange={(event) => setApprover(event.target.value)} placeholder="Authorized producer or client representative" /></label>

      <button className="secondary-button" disabled={busy || !reviewSummary.ready} onClick={approveRelease}><ShieldCheck size={15} /> Record human studio approval</button>
      {approved && <div className="delivery-ready"><span><Check size={15} /> Approved by {project.studioApproval.approver} · {new Date(project.studioApproval.approvedAt).toLocaleString()}</span></div>}
    </section>

    {error && <div className="error-banner">{error}</div>}
    <button className="primary-button" disabled={busy || project.status === 'running' || !approved} title={approved ? '' : 'Complete the human release gate first'} onClick={exportDelivery}>{busy || project.status === 'running' ? <LoaderCircle className="spin" size={16} /> : <Film size={16} />} Create approved delivery package</button>
    {!approved && <p className="duration-helper">Masters remain available for internal review. Final delivery export requires all five human approvals.</p>}
    {delivery && <div className="delivery-ready"><span><Check size={15} /> {delivery.width} × {delivery.height} · {delivery.videoCodec} · {Math.round(delivery.sizeBytes / 1024 / 1024)} MB</span><div><a className="primary-button" href={project.deliveryZipUrl}><Archive size={16} /> Download delivery ZIP</a><a className="secondary-button" href={project.deliveryUrl}><Download size={16} /> Export file</a></div></div>}
    <div className="delivery-file-links"><a href={project.cleanMasterUrl}><Download size={14} /> Clean master</a><a href={`/api/content-projects/${project.id}/captions`}><Captions size={14} /> SRT captions</a><a href={`/api/content-projects/${project.id}/provenance`}><ShieldCheck size={14} /> Provenance</a><a href={project.backupUrl}><Archive size={14} /> Project backup</a><a href="/api/content-engine/diagnostics" download><FileUp size={14} /> Diagnostics</a><label className="restore-backup"><FileUp size={14} /> Restore backup<input type="file" accept=".zip,application/zip" disabled={busy} onChange={async (event) => { const file = event.target.files?.[0]; try { await restoreBackup(file); } finally { event.target.value = ''; } }} /></label></div>
  </div>;
}
