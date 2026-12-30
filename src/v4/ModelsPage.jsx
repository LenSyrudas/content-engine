import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle, CheckCircle2, Cpu, Download, HardDrive, KeyRound, Loader2, RefreshCw, ShieldCheck, Trash2,
} from 'lucide-react';
import { apiJson, deleteJson, postJson } from './api';
import { STAGE_LABELS, formatBytes } from './format';

function useTrackedJob(onSettled) {
  const [tracked, setTracked] = useState(null);
  const settledRef = useRef(onSettled);
  settledRef.current = onSettled;
  const contextRef = useRef(null);
  if (tracked?.context) contextRef.current = tracked.context;
  useEffect(() => {
    if (!tracked?.job?.id || tracked.job.status !== 'working') return undefined;
    let cancelled = false;
    const timer = setInterval(async () => {
      try {
        const { job } = await apiJson(`/api/v4/jobs/${tracked.job.id}`);
        if (cancelled) return;
        setTracked((previous) => (previous && previous.job.id === job.id ? { ...previous, job } : previous));
        if (job.status !== 'working') {
          clearInterval(timer);
          settledRef.current?.(job, contextRef.current || tracked.context);
        }
      } catch {
        if (!cancelled) clearInterval(timer);
      }
    }, 1000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [tracked?.job?.id, tracked?.job?.status]);
  return [tracked, setTracked];
}

function Notice({ notice, onDismiss }) {
  if (!notice) return null;
  const Icon = notice.type === 'error' ? AlertCircle : CheckCircle2;
  return (
    <div className={`banner ${notice.type}`} role="status">
      <Icon size={18} />
      <span>{notice.text}</span>
      <button className="icon-button" onClick={onDismiss} aria-label="Dismiss">×</button>
    </div>
  );
}

function ProgressBar({ job }) {
  const percent = Math.max(0, Math.min(100, Number(job?.percent) || 0));
  return (
    <div className="job-progress">
      <div className="job-progress-head">
        <span><Loader2 size={15} className="spin" /> {STAGE_LABELS[job?.stage] || job?.stage || 'Working'}{job?.stage?.startsWith('shot') && job?.shotIndex !== undefined ? ` · shot ${job.shotIndex + 1}` : ''}</span>
        <strong>{percent}%</strong>
      </div>
      <div className="progress-track"><div className="progress-fill" style={{ width: `${percent}%` }} /></div>
      {job?.message ? <p className="job-message">{job.message}</p> : null}
    </div>
  );
}

function StatusPill({ tone, children }) {
  return <span className={`pill ${tone}`}>{children}</span>;
}

function PackCard({
  pack, state, jobs, installJob, onInstall, onAcceptLicense, onVerify, onRemove, token, onToken, verifyResult,
  otherInstallRunning, offlinePack, bulkRunning,
}) {
  const workingJob = installJob?.context?.packId === pack.id && installJob.job.status === 'working'
    ? installJob.job
    : jobs.find((job) => job.kind === 'model-install' && job.status === 'working' && job.label === `Install ${pack.id}`) || null;
  const installedFiles = pack.files.filter((file) => file.installed).length;
  const missingDeps = (pack.dependsOn || []).filter((id) => !state?.models?.find((item) => item.id === id)?.installed);
  const needsLicense = Boolean(pack.license?.requireAcceptance && !pack.licenseAccepted);
  const canInstall = !needsLicense && missingDeps.length === 0 && !workingJob && !otherInstallRunning && !bulkRunning && !pack.installed;
  const percent = pack.totalBytes ? Math.round((pack.installedBytes / pack.totalBytes) * 100) : 0;
  return (
    <article className={`card pack-card ${pack.installed ? 'is-installed' : ''}`} data-model-pack={pack.id}>
      <div className="pack-head">
        <div>
          <span className="eyebrow">{pack.role || 'model'}{pack.required ? ' · required' : ' · optional'}</span>
          <h3>{pack.label}</h3>
        </div>
        {pack.installed
          ? <StatusPill tone="ok"><CheckCircle2 size={13} /> Installed</StatusPill>
          : installedFiles > 0
            ? <StatusPill tone="warn">Partial {percent}%</StatusPill>
            : <StatusPill tone="muted">Not installed</StatusPill>}
      </div>
      <div className="pack-meta">
        <span><HardDrive size={14} /> {formatBytes(pack.totalBytes)}</span>
        <span><Download size={14} /> {installedFiles}/{pack.files.length} files</span>
        {pack.gated ? <span className="tag"><KeyRound size={12} /> gated repo</span> : null}
        {pack.license ? (
          <a className="tag link" href={pack.license.url} target="_blank" rel="noreferrer" title={pack.license.summary || ''}>
            <ShieldCheck size={12} /> {pack.license.id} licence
          </a>
        ) : null}
      </div>
      {pack.license?.summary ? <p className="pack-note">{pack.license.summary}</p> : null}
      {missingDeps.length ? <p className="pack-warning">Install the dependency pack first: {missingDeps.join(', ')}.</p> : null}
      {needsLicense ? (
        <div className="license-box">
          <p>This model requires accepting the <strong>{pack.license.id}</strong> licence before download. Read it at <a href={pack.license.url} target="_blank" rel="noreferrer">{pack.license.url}</a>.</p>
          <button className="secondary" onClick={() => onAcceptLicense(pack)}><ShieldCheck size={15} /> Accept licence</button>
        </div>
      ) : null}
      {offlinePack && !pack.installed ? (
        <p className="offline-pack-note"><Download size={14} /> Available in the offline bundle — installs locally, no token or internet needed.</p>
      ) : null}
      {pack.gated && !pack.installed && !offlinePack ? (
        <label className="token-field">
          <span>HuggingFace read token (HF_TOKEN)</span>
          <input type="password" autoComplete="off" placeholder="hf_..." value={token || ''} onChange={(event) => onToken(event.target.value)} />
          <small>Sent only with the download request for this gated repository. Not stored.</small>
        </label>
      ) : null}
      <details className="file-list">
        <summary>{installedFiles} of {pack.files.length} files · {formatBytes(pack.installedBytes)} of {formatBytes(pack.totalBytes)}</summary>
        <ul>
          {pack.files.map((file) => (
            <li key={file.path} className={file.installed ? 'file-ok' : ''}>
              {file.installed ? <CheckCircle2 size={13} /> : <Download size={13} />}
              <span className="file-path">{file.path}</span>
              <span className="file-size">{formatBytes(file.bytes)}</span>
            </li>
          ))}
        </ul>
      </details>
      {workingJob ? <ProgressBar job={workingJob} /> : null}
      {verifyResult ? (
        <p className={`verify-result ${verifyResult.ok ? 'ok' : 'error'}`}>
          {verifyResult.ok ? 'Verification passed' : 'Verification failed'} · {verifyResult.files?.filter((file) => file.ok).length || 0}/{verifyResult.files?.length || 0} files OK
        </p>
      ) : null}
      <div className="pack-actions">
        {!pack.installed ? (
          <button className="primary" disabled={!canInstall} onClick={() => onInstall(pack)}>
            {workingJob ? <><Loader2 size={15} className="spin" /> Installing…</> : <><Download size={15} /> {installedFiles > 0 ? `Resume (${percent}%)` : offlinePack ? 'Install from bundle' : 'Install'}</>}
          </button>
        ) : null}
        {installedFiles > 0 ? (
          <button className="secondary" disabled={Boolean(workingJob) || bulkRunning} onClick={() => onVerify(pack)}><ShieldCheck size={15} /> Verify</button>
        ) : null}
        {installedFiles > 0 ? (
          <button className="danger-ghost" disabled={Boolean(workingJob) || bulkRunning} onClick={() => onRemove(pack)}><Trash2 size={15} /> Remove</button>
        ) : null}
      </div>
    </article>
  );
}

export default function ModelsPage({ state, refreshState }) {
  const [notice, setNotice] = useState(null);
  const [tokens, setTokens] = useState({});
  const [verifyResults, setVerifyResults] = useState({});
  const [engineBusy, setEngineBusy] = useState(false);
  const [bulkRunning, setBulkRunning] = useState(false);
  const [bulkCurrent, setBulkCurrent] = useState(null);

  const [installTracked, setInstallTracked] = useTrackedJob((job, context) => {
    refreshState();
    if (job.status === 'error') setNotice({ type: 'error', text: `${context?.label || 'Model'} install failed: ${job.error || 'unknown error'}` });
    else setNotice({ type: 'ok', text: `${context?.label || 'Model'} installed and verified.` });
  });
  const [runtimeTracked, setRuntimeTracked] = useTrackedJob((job) => {
    refreshState();
    if (job.status === 'error') setNotice({ type: 'error', text: `Engine runtime install failed: ${job.error || 'unknown error'}` });
    else setNotice({ type: 'ok', text: 'GPU engine runtime is installed and verified.' });
  });
  const packs = state?.models || [];
  const runtime = state?.runtime;
  const engine = state?.engine;
  const jobs = state?.jobs || [];
  const offline = state?.offline;
  const offlinePacks = offline?.available ? (offline.packs || []) : [];
  const offlineToInstall = packs.filter((pack) => offlinePacks.includes(pack.id) && !pack.installed);

  const runtimeWorking = runtimeTracked?.job?.status === 'working' ? runtimeTracked.job : jobs.find((job) => job.kind === 'runtime-install' && job.status === 'working') || null;
  const installWorking = installTracked?.job?.status === 'working' ? installTracked.job : jobs.find((job) => job.kind === 'model-install' && job.status === 'working') || null;

  async function waitForJob(jobId, onProgress) {
    for (;;) {
      const { job: current } = await apiJson(`/api/v4/jobs/${jobId}`);
      onProgress?.(current);
      if (current.status !== 'working') return current;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  async function installAllOffline() {
    if (bulkRunning || !offlineToInstall.length) return;
    setNotice(null);
    setBulkRunning(true);
    let ok = true;
    try {
      for (const pack of offlineToInstall) {
        if (pack.license?.requireAcceptance && !pack.licenseAccepted) {
          setNotice({ type: 'error', text: `Accept the ${pack.license.id} licence for ${pack.label} first, then click “Install all from offline bundle” again.` });
          ok = false;
          break;
        }
        const { job: created } = await postJson(`/api/v4/models/${pack.id}/install`, {});
        setBulkCurrent({ packId: pack.id, label: pack.label, job: created });
        const finished = await waitForJob(created.id, (current) => setBulkCurrent((previous) => (previous && previous.packId === pack.id ? { ...previous, job: current } : previous)));
        if (finished.status !== 'done') {
          setNotice({ type: 'error', text: `${pack.label} install from offline bundle failed: ${finished.error || 'unknown error'}` });
          ok = false;
          break;
        }
        await refreshState();
      }
      if (ok) setNotice({ type: 'ok', text: `Offline bundle install finished (${offlineToInstall.length} pack${offlineToInstall.length > 1 ? 's' : ''}).` });
    } catch (error) {
      setNotice({ type: 'error', text: error.message });
    } finally {
      setBulkRunning(false);
      setBulkCurrent(null);
      refreshState();
    }
  }

  async function installPack(pack) {
    setNotice(null);
    try {
      const { job } = await postJson(`/api/v4/models/${pack.id}/install`, { token: tokens[pack.id]?.trim() || undefined });
      setInstallTracked({ job, context: { packId: pack.id, label: pack.label } });
      refreshState();
    } catch (error) {
      setNotice({ type: 'error', text: error.message });
    }
  }
  async function acceptLicense(pack) {
    setNotice(null);
    try {
      await postJson(`/api/v4/models/${pack.id}/license`);
      refreshState();
      setNotice({ type: 'ok', text: `Licence accepted for ${pack.label}.` });
    } catch (error) { setNotice({ type: 'error', text: error.message }); }
  }
  async function verifyPack(pack) {
    setNotice(null);
    try {
      const result = await postJson(`/api/v4/models/${pack.id}/verify`);
      setVerifyResults((previous) => ({ ...previous, [pack.id]: result }));
      refreshState();
      if (!result.ok) setNotice({ type: 'error', text: `${pack.label} failed verification.` });
      else setNotice({ type: 'ok', text: `${pack.label} verified.` });
    } catch (error) { setNotice({ type: 'error', text: error.message }); }
  }
  async function removePack(pack) {
    if (!window.confirm(`Remove ${pack.label} files? They can be downloaded again later.`)) return;
    setNotice(null);
    try {
      await deleteJson(`/api/v4/models/${pack.id}`);
      setVerifyResults((previous) => { const next = { ...previous }; delete next[pack.id]; return next; });
      refreshState();
      setNotice({ type: 'ok', text: `Removed ${pack.label}.` });
    } catch (error) { setNotice({ type: 'error', text: error.message }); }
  }
  async function installRuntime(force) {
    if (force && !window.confirm(`Force reinstall the ${runtime?.label || 'GPU'} PyTorch runtime? This re-downloads several GB of wheels.`)) return;
    setNotice(null);
    try {
      const { job } = await postJson('/api/v4/runtime/install', { force });
      setRuntimeTracked({ job, context: { force } });
      refreshState();
    } catch (error) { setNotice({ type: 'error', text: error.message }); }
  }
  async function engineAction(action) {
    setNotice(null);
    setEngineBusy(true);
    try {
      await postJson(`/api/v4/engine/${action}`, {});
      await refreshState();
    } catch (error) {
      setNotice({ type: 'error', text: error.message });
      refreshState();
    } finally {
      setEngineBusy(false);
    }
  }
  async function setLowVram(enabled) {
    setNotice(null);
    setEngineBusy(true);
    try {
      await postJson('/api/v4/engine/config', { lowVram: enabled });
      await refreshState();
      setNotice({ type: 'ok', text: enabled ? 'Low-VRAM mode enabled (engine restarts with --lowvram).' : 'Low-VRAM mode disabled.' });
    } catch (error) {
      setNotice({ type: 'error', text: error.message });
      refreshState();
    } finally {
      setEngineBusy(false);
    }
  }

  const runtimeTone = runtime?.installed ? (runtime.verified ? 'ok' : 'error') : 'muted';
  const runtimeLabel = runtime?.installed ? (runtime.verified ? 'Installed & verified' : 'Verification failed') : (runtime?.envReady ? 'Incomplete' : 'Not installed');

  return (
    <div className="page models-page">
      <div className="page-head">
        <div>
          <h1>Models &amp; Engine</h1>
          <p className="lede">Everything runs locally on the bundled engine. Downloads are one-time, resumable and stored in the app-owned data folder — nothing to configure.</p>
        </div>
        <button className="ghost" onClick={refreshState}><RefreshCw size={15} /> Refresh</button>
      </div>
      <Notice notice={notice} onDismiss={() => setNotice(null)} />

      {offline?.available ? (
        <section className="card offline-card" data-offline-bundle>
          <div className="pack-head">
            <div>
              <span className="eyebrow">Offline bundle · no internet required</span>
              <h3><HardDrive size={20} /> Offline bundle detected</h3>
            </div>
            <StatusPill tone="ok"><CheckCircle2 size={13} /> Available</StatusPill>
          </div>
          <p className="muted">Folder: <span className="mono">{offline.dir}</span></p>
          <p className="muted">
            {offlinePacks.length} model pack{offlinePacks.length === 1 ? '' : 's'} ({formatBytes(offline.totalBytes)}) · runtime wheelhouses: {(offline.wheels?.backends || []).map((name) => `${name === 'cuda' ? 'NVIDIA CUDA' : 'AMD ROCm'} ${formatBytes(offline.wheelsByBackend?.[name]?.bytes || 0)}`).join(' + ') || 'none'} · engine archive {offline.engineZip || 'missing'}
          </p>
          <p className="muted">Installs copy from the local bundle instead of downloading. Model licences still need to be accepted below; no HuggingFace token is needed for bundled packs.</p>
          {(offline.warnings || []).map((warning) => <p className="pack-warning" key={warning}>{warning}</p>)}
          {runtime?.backend && offline.available && ((offline.wheels?.backends || []).length ? !(offline.wheels.backends || []).includes(runtime.backend) : (offline.runtimeId && runtime.runtimeId && offline.runtimeId !== runtime.runtimeId)) ? (
            <p className="pack-warning">This offline bundle has runtime wheels for {(offline.wheels?.backends || []).join(', ') || 'another GPU vendor'}, but this PC uses {runtime.backend === 'cuda' ? 'NVIDIA CUDA' : 'AMD ROCm'}. Re-export the kit with --backend all (or --backend {runtime.backend}) to install the runtime offline on this PC — model files are shared and still usable.</p>
          ) : null}
          {bulkCurrent?.job ? (
            <div>
              <p className="job-stage">Installing {bulkCurrent.label} from the offline bundle…</p>
              <ProgressBar job={bulkCurrent.job} />
            </div>
          ) : null}
          <div className="pack-actions">
            <button
              className="primary" disabled={bulkRunning || !offlineToInstall.length || Boolean(installWorking) || Boolean(runtimeWorking)}
              onClick={installAllOffline}
            >
              {bulkRunning ? <><Loader2 size={15} className="spin" /> Installing from bundle…</> : <><Download size={15} /> {offlineToInstall.length ? `Install all from offline bundle (${offlineToInstall.length} pack${offlineToInstall.length > 1 ? 's' : ''} · ${formatBytes(offlineToInstall.reduce((sum, pack) => sum + Math.max(0, pack.totalBytes - pack.installedBytes), 0))})` : 'All offline packs installed'}</>}
            </button>
            {offlineToInstall.some((pack) => pack.license?.requireAcceptance && !pack.licenseAccepted) ? (
              <span className="muted">Accept the gated model licences on their cards first.</span>
            ) : null}
          </div>
        </section>
      ) : null}

      <section className="card runtime-card">
        <div className="pack-head">
          <div>
            <span className="eyebrow">Bundled runtime · {runtime?.label || 'GPU runtime'} · Python 3.12</span>
            <h3><Cpu size={20} /> Hidden engine runtime{state?.engine?.running ? ' — running' : ''}</h3>
          </div>
          <StatusPill tone={runtimeTone}>{runtimeLabel}</StatusPill>
        </div>
        <div className="runtime-grid">
          <div><span>GPU backend</span><strong>{runtime?.backend === 'cuda' ? 'NVIDIA CUDA 12.8' : 'AMD ROCm 7.2.1'}{runtime?.gpuDetected?.source ? ` · detected via ${runtime.gpuDetected.source}` : ''}</strong></div>
          <div><span>Engine version</span><strong>{runtime?.engineVersion || runtime?.expectedEngineVersion || '0.48.2'}</strong></div>
          <div><span>GPU verification</span><strong>{runtime?.verification?.output?.replace(/\s+/g, ' ').slice(0, 120) || 'Not verified yet'}</strong></div>
          <div><span>Engine state</span><strong>{engine?.running ? 'Running on loopback' : engine?.starting ? 'Starting…' : 'Stopped (starts automatically when needed)'}</strong></div>
          <div><span>Data folder</span><strong className="mono" title={runtime?.envDir || ''}>{runtime?.envDir || '—'}</strong></div>
        </div>
        {runtime?.requirementsChanged ? (
          <p className="pack-warning">New pinned Python dependencies are pending from this build — click “Update dependencies” (or just render a film; they install automatically).</p>
        ) : null}
        {offline?.available && offline.wheels?.available ? (
          <p className="offline-pack-note"><Download size={14} /> Runtime install will use the offline wheelhouse ({offline.wheels.count} files, {formatBytes(offline.wheels.bytes)}){offline.engineZip ? ' and the local engine archive' : ''} — no internet needed.</p>
        ) : null}
        <label className="check low-vram-toggle" title="Starts the hidden engine with --lowvram for 8-12 GB GPUs">
          <input type="checkbox" checked={Boolean(engine?.lowVram)} disabled={engineBusy} onChange={(event) => setLowVram(event.target.checked)} />
          Low-VRAM mode (--lowvram) — for 8–12 GB GPUs; slower, uses less VRAM
        </label>
        {runtimeWorking ? <ProgressBar job={runtimeWorking} /> : null}
        <div className="pack-actions">
          {!runtime?.installed ? (
            <button className="primary" disabled={Boolean(runtimeWorking)} onClick={() => installRuntime(false)}>
              {runtimeWorking ? <><Loader2 size={15} className="spin" /> Installing runtime…</> : <><Download size={15} /> Install engine runtime</>}
            </button>
          ) : (
            <button className="secondary" disabled={Boolean(runtimeWorking)} onClick={() => installRuntime(false)}><RefreshCw size={15} /> Update dependencies</button>
          )}
          <button className="ghost" disabled={Boolean(runtimeWorking)} onClick={() => installRuntime(true)}><RefreshCw size={15} /> Force reinstall</button>
          {engine?.running
            ? <button className="ghost" disabled={engineBusy} onClick={() => engineAction('stop')}>{engineBusy ? <Loader2 size={15} className="spin" /> : null} Stop engine</button>
            : <button className="ghost" disabled={engineBusy || !runtime?.installed} onClick={() => engineAction('start')}>{engineBusy ? <Loader2 size={15} className="spin" /> : null} Start engine</button>}
        </div>
      </section>

      <div className="pack-grid">
        {packs.map((pack) => (
          <PackCard
            key={pack.id} pack={pack} state={state} jobs={jobs}
            installJob={bulkCurrent ? { job: bulkCurrent.job, context: { packId: bulkCurrent.packId } } : installTracked}
            otherInstallRunning={(Boolean(installWorking) && installWorking.label !== `Install ${pack.id}`) || bulkRunning}
            offlinePack={offlinePacks.includes(pack.id)} bulkRunning={bulkRunning}
            token={tokens[pack.id] || ''} onToken={(value) => setTokens((previous) => ({ ...previous, [pack.id]: value }))}
            onInstall={installPack} onAcceptLicense={acceptLicense} onVerify={verifyPack} onRemove={removePack}
            verifyResult={verifyResults[pack.id]}
          />
        ))}
        {!packs.length ? <div className="card empty-card"><Loader2 className="spin" size={18} /> Loading model manifest…</div> : null}
      </div>
    </div>
  );
}
