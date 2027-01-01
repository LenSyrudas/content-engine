import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, CheckCircle2, Clapperboard, Clock, Download, FileText, Film, Loader2, Mic, Music, PenLine, Play,
  RefreshCw, Trash2, Wand2,
} from 'lucide-react';
import { apiJson, deleteJson, postJson } from './api';
import { STAGE_LABELS, STATUS_LABELS, formatBytes, formatClock, formatDuration, formatWhen } from './format';

const DEFAULT_BRIEF = 'A lighthouse stands on a stormy coast at dusk. The keeper climbs the stairs. At the lantern room he whispers "The light must not die." Thunder rolls over the waves.';
const MODE_LABELS = {
  i2v: 'Keyframe → video', continuous: 'Continuous (anchored on previous shot)',
  flf2v: 'First/last frame', t2v: 'Text → video',
};
const DELIVERY_ORDER = ['web.mp4', 'master.mov', 'mixed-audio.wav', 'captions.srt', 'captions.vtt', 'captions.ass', 'poster.jpg', 'delivery-manifest.json', 'SHA256SUMS.txt'];

function statusTone(status) {
  if (status === 'done') return 'ok';
  if (status === 'failed') return 'error';
  if (status === 'generating') return 'warn';
  return 'muted';
}

function estimateProgress(job, totalShots) {
  if (!job) return 0;
  if (job.status === 'done') return 100;
  const stage = String(job.stage || '');
  const shots = Math.max(1, Number(totalShots) || 1);
  const index = Math.max(0, Number(job.shotIndex || 0));
  if (stage === 'shots' || stage.startsWith('shot:')) return Math.min(92, Math.round(((index + 0.5) / shots) * 92));
  if (stage === 'music') return 93;
  if (stage === 'narration') return 95;
  if (stage === 'assembly') return 96;
  if (stage === 'mix') return 98;
  if (stage === 'delivery') return 99;
  return 2;
}

function ProjectDetail({ project, captions, onDelete, onResume, resumeDisabled }) {
  const id = project.id;
  const spec = project.spec;
  const totalSeconds = spec.shots.reduce((sum, shot) => sum + Number(shot.seconds || 0), 0);
  const missingShots = spec.shots.filter((shot) => !project.shots?.[shot.id]?.videoPath).length;
  const delivery = project.delivery;
  const manifestFiles = Object.fromEntries((delivery?.files || []).map((file) => [file.name, file]));
  const deliveryItems = delivery ? DELIVERY_ORDER.filter((name) => manifestFiles[name]
    || ['mixed-audio.wav', 'captions.srt', 'captions.vtt', 'captions.ass', 'delivery-manifest.json', 'SHA256SUMS.txt'].includes(name)
    || (name === 'poster.jpg' && delivery.manifest?.poster)) : [];
  const mix = project.mix;
  return (
    <article className="card project-detail">
      <div className="project-detail-head">
        <div>
          <span className="eyebrow">{spec.aspectRatio} · {spec.shots.length} shots · {totalSeconds}s · {spec.fps || 24} fps</span>
          <h2>{spec.title}</h2>
          <p className="muted">Updated {formatWhen(project.updatedAt)} · files in <span className="mono">{`v4/projects/${id}/`}</span></p>
        </div>
        <div className="detail-actions">
          <span className={`pill ${statusTone(project.status)}`}>{STATUS_LABELS[project.status] || project.status}</span>
          {missingShots > 0 && onResume ? (
            <button className="primary small" onClick={() => onResume(project)} disabled={resumeDisabled}><Play size={14} /> Resume render ({spec.shots.length - missingShots}/{spec.shots.length})</button>
          ) : null}
          <button className="danger-ghost" onClick={() => onDelete(project)}><Trash2 size={15} /> Delete</button>
        </div>
      </div>

      {project.error ? <div className="banner error"><AlertCircle size={18} /><span>{project.error}</span></div> : null}

      {delivery ? (
        <>
          <div className="player-wrap">
            <video className="film-player" controls preload="metadata" poster={`/api/v4/projects/${id}/delivery/poster.jpg`} src={`/api/v4/projects/${id}/delivery/web.mp4`} />
          </div>
          <div className="stat-row">
            <div className="stat"><span>Duration</span><strong>{totalSeconds} s</strong></div>
            <div className="stat"><span>Picture</span><strong>{delivery.width}×{delivery.height} · {(delivery.fps || spec.fps || 24)} fps</strong></div>
            <div className="stat"><span>Web MP4</span><strong>{manifestFiles['web.mp4'] ? formatBytes(manifestFiles['web.mp4'].bytes) : '—'}</strong></div>
            <div className="stat"><span>ProRes master</span><strong>{manifestFiles['master.mov'] ? formatBytes(manifestFiles['master.mov'].bytes) : '—'}</strong></div>
            {mix ? (
              <>
                <div className="stat"><span>Loudness</span><strong>{Number.isFinite(mix.measuredIntegratedLUFS) ? `${mix.measuredIntegratedLUFS} LUFS` : '—'}{mix.loudnessTargetLUFS ? ` (target ${mix.loudnessTargetLUFS})` : ''}</strong></div>
                <div className="stat"><span>True peak</span><strong>{Number.isFinite(mix.measuredTruePeakDBTP) ? `${mix.measuredTruePeakDBTP} dBTP` : '—'}</strong></div>
              </>
            ) : null}
          </div>
          <div className="audio-facts">
            {project.music ? <span><Music size={14} /> Score: {project.music.tags} · {project.music.seconds}s</span> : <span><Music size={14} /> No score</span>}
            {project.narration?.segments?.length
              ? <span><Mic size={14} /> Narration: {project.narration.segments.length} line{project.narration.segments.length > 1 ? 's' : ''} (Kokoro-82M)</span>
              : <span><Mic size={14} /> No narration</span>}
          </div>
          <h3 className="section-title"><Download size={16} /> Deliverables</h3>
          <div className="delivery-grid">
            {deliveryItems.map((name) => (
              <a key={name} className="download-link" href={`/api/v4/projects/${id}/delivery/${name}`} download={name} target="_blank" rel="noreferrer">
                {name === 'web.mp4' || name === 'master.mov' ? <Film size={15} /> : name.startsWith('captions') ? <FileText size={15} /> : <Download size={15} />}
                <span className="download-name">{name}</span>
                <span className="download-size">{manifestFiles[name] ? formatBytes(manifestFiles[name].bytes) : ''}</span>
              </a>
            ))}
          </div>
          {captions ? (
            <details className="captions-box">
              <summary><FileText size={15} /> Captions (SRT)</summary>
              <pre>{captions}</pre>
            </details>
          ) : null}
        </>
      ) : (
        <p className="muted">{project.status === 'generating' ? 'This film is still rendering in another job.' : 'This project has been planned but not rendered yet.'}</p>
      )}

      {project.screenplay?.scriptText ? (
        <details className="screenplay-box">
          <summary><FileText size={15} /> Screenplay ({project.screenplay.scenes?.length || 0} scenes · {project.screenplay.writer?.model || 'local writer'})</summary>
          <pre>{project.screenplay.scriptText}</pre>
        </details>
      ) : null}

      <h3 className="section-title"><Clapperboard size={16} /> Shots</h3>
      <div className="shot-list">
        {spec.shots.map((shot, index) => {
          const rendered = project.shots?.[shot.id];
          const hasClip = Boolean(rendered?.videoPath);
          return (
            <div className="shot-item" key={shot.id}>
              <div className="shot-head">
                <span className="shot-number">{String(index + 1).padStart(2, '0')}</span>
                <strong>{shot.id}</strong>
                <span className="tag">{MODE_LABELS[shot.mode] || shot.mode}</span>
                {shot.quality && shot.quality !== 'standard' ? <span className="tag mode">{shot.quality === 'dfr48' ? 'DFR · 48 fps' : 'DFR high quality'}</span> : null}
                <span className="tag">{shot.seconds} s</span>
                {rendered?.width ? <span className="tag">{rendered.width}×{rendered.height} · {rendered.frames} frames · {rendered.fps || spec.fps || 24} fps</span> : null}
                {rendered?.ms ? <span className="tag"><Clock size={12} /> {formatDuration(rendered.ms / 1000)}</span> : null}
                {rendered?.reused ? <span className="tag">reused</span> : null}
              </div>
              {hasClip ? (
                <video className="shot-player" controls preload="metadata" src={`/api/v4/projects/${id}/shots/${shot.id}/video`} />
              ) : null}
              <p className="shot-prompt">{shot.prompt}</p>
              {shot.dialogue ? <p className="shot-dialogue"><Mic size={13} /> “{shot.dialogue}”</p> : null}
              <p className="shot-meta">
                {shot.keyframePrompt ? `Keyframe: ${shot.keyframePrompt}` : (shot.lastFramePrompt ? `Last frame: ${shot.lastFramePrompt}` : '')}
                {shot.musicMood ? ` · Mood: ${shot.musicMood}` : ''} · Seed {shot.seed}{shot.takes > 1 ? ` · ${shot.takes} takes` : ''}
              </p>
            </div>
          );
        })}
      </div>
    </article>
  );
}

export default function FilmsPage({ state, projects, reloadProjects, refreshState, onOpenModels }) {
  const [brief, setBrief] = useState(DEFAULT_BRIEF);
  const [title, setTitle] = useState('');
  const [aspectRatio, setAspectRatio] = useState('16:9');
  const [targetSeconds, setTargetSeconds] = useState(20);
  const [secondsPerShot, setSecondsPerShot] = useState(5);
  const [seed, setSeed] = useState(42);
  const [takes, setTakes] = useState(1);
  const [loudness, setLoudness] = useState('web');
  const [quality, setQuality] = useState('standard');
  const [continuity, setContinuity] = useState('mixed');
  const [sceneShots, setSceneShots] = useState('auto');
  const [musicEnabled, setMusicEnabled] = useState(true);
  const [narrationEnabled, setNarrationEnabled] = useState(true);

  const [plan, setPlan] = useState(null);
  const [planKey, setPlanKey] = useState('');
  const [planning, setPlanning] = useState(false);
  const [planError, setPlanError] = useState(null);
  const [activeJobId, setActiveJobId] = useState(null);
  const [job, setJob] = useState(null);
  const [jobStartedAt, setJobStartedAt] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [filmError, setFilmError] = useState(null);
  const [selectedProjectId, setSelectedProjectId] = useState(null);
  const [captions, setCaptions] = useState(null);
  const [screenplay, setScreenplay] = useState(null);
  const [writerStatus, setWriterStatus] = useState(null);
  const [writerChecking, setWriterChecking] = useState(false);
  const autoSelected = useRef(false);
  const planKeyAtStart = useRef('');

  const packInstalled = (id) => Boolean(state?.models?.find((pack) => pack.id === id)?.installed);
  const runtimeInstalled = Boolean(state?.runtime?.installed);
  const zImageInstalled = packInstalled('z-image-turbo');
  const ltxInstalled = packInstalled('ltx-2.5');
  const musicAvailable = packInstalled('ace-step-1.5');
  const narrationAvailable = packInstalled('kokoro-82m');
  const refineInstalled = packInstalled('ltx-2.5-refine');
  const canRender = runtimeInstalled && zImageInstalled && ltxInstalled && (quality === 'standard' || refineInstalled);
  const missing = [
    !runtimeInstalled ? 'engine runtime' : null,
    !zImageInstalled ? 'Z-Image-Turbo (keyframes)' : null,
    !ltxInstalled ? 'LTX-2.5 (video + audio)' : null,
    quality !== 'standard' && !refineInstalled ? 'LTX-2.5 DFR quality pack (High quality) or switch Quality to Standard' : null,
  ].filter(Boolean);

  const formBody = {
    brief, title: title.trim() || undefined, aspectRatio, targetSeconds: Number(targetSeconds),
    secondsPerShot: Number(secondsPerShot), seed: Number(seed), takes: Number(takes),
    quality, continuity, sceneShots,
  };
  const optionsKey = useMemo(() => JSON.stringify([brief, title, aspectRatio, targetSeconds, secondsPerShot, seed, takes, quality, continuity, sceneShots]), [brief, title, aspectRatio, targetSeconds, secondsPerShot, seed, takes, quality, continuity, sceneShots]);
  const planStale = Boolean(plan) && planKey !== optionsKey;
  const scriptRunning = Boolean(activeJobId) && job?.kind === 'screenplay';
  const rendering = Boolean(activeJobId) && !scriptRunning;
  const busy = planning || Boolean(activeJobId);

  const refreshWriterStatus = useCallback(async () => {
    setWriterChecking(true);
    try {
      const { writer } = await apiJson('/api/v4/writer/status');
      setWriterStatus(writer);
    } catch (error) {
      setWriterStatus({ available: false, reason: error.message });
    } finally {
      setWriterChecking(false);
    }
  }, []);

  useEffect(() => {
    refreshWriterStatus();
  }, [refreshWriterStatus]);

  useEffect(() => {
    if (autoSelected.current || selectedProjectId) return;
    if (projects.length) { autoSelected.current = true; setSelectedProjectId(projects[0].id); }
  }, [projects, selectedProjectId]);

  useEffect(() => {
    if (selectedProjectId && !rendering && !projects.some((project) => project.id === selectedProjectId)) setSelectedProjectId(null);
  }, [projects, selectedProjectId, rendering]);

  useEffect(() => {
    if (!activeJobId) return undefined;
    let cancelled = false;
    const poll = async () => {
      try {
        const { job: next } = await apiJson(`/api/v4/jobs/${activeJobId}`);
        if (cancelled) return;
        setJob(next);
        if (next.status !== 'working') {
          setActiveJobId(null);
          if (next.status === 'done') {
            if (next.kind === 'screenplay') {
              setScreenplay(next.result.screenplay);
              setPlan(next.result.spec);
              setPlanKey(planKeyAtStart.current);
            } else if (next.result?.id) {
              await reloadProjects();
              setSelectedProjectId(next.result.id);
            }
            refreshState();
          } else {
            const base = next.error || (next.kind === 'screenplay' ? 'Script writing failed.' : 'Film rendering failed.');
            setFilmError(next.kind === 'screenplay' ? base : `${base} Open the failed project below and click Resume render to retry from the last finished shot.`);
            refreshState();
            if (next.kind !== 'screenplay') {
              try {
                const list = await reloadProjects();
                if (Array.isArray(list) && list.length) setSelectedProjectId(list[0].id);
              } catch { /* keep the error banner even if the project list refresh fails */ }
            }
          }
        }
      } catch (error) {
        if (!cancelled) { setFilmError(error.message); setActiveJobId(null); }
      }
    };
    poll();
    const timer = setInterval(poll, 1500);
    return () => { cancelled = true; clearInterval(timer); };
  }, [activeJobId, reloadProjects, refreshState]);

  useEffect(() => {
    if (!activeJobId) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activeJobId]);

  const selected = projects.find((project) => project.id === selectedProjectId) || null;
  useEffect(() => {
    let cancelled = false;
    setCaptions(null);
    if (!selected?.delivery) return undefined;
    fetch(`/api/v4/projects/${selected.id}/delivery/captions.srt`)
      .then((response) => (response.ok ? response.text() : ''))
      .then((text) => { if (!cancelled) setCaptions(text || null); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [selected?.id, selected?.delivery?.files?.length]); // eslint-disable-line react-hooks/exhaustive-deps

  async function handlePlan() {
    setPlanError(null);
    setPlanning(true);
    try {
      const { spec } = await postJson('/api/v4/story/plan', formBody);
      setScreenplay(null);
      setPlan(spec);
      setPlanKey(optionsKey);
    } catch (error) {
      setPlanError(error.message);
    } finally {
      setPlanning(false);
    }
  }

  async function handleWriteScript() {
    if (busy || !brief.trim()) return;
    setFilmError(null);
    setPlanError(null);
    setPlanning(true);
    try {
      const { job: created } = await postJson('/api/v4/screenplay', { ...formBody, critiqueRounds: 1 });
      setJob(created);
      setJobStartedAt(Date.now());
      setNow(Date.now());
      planKeyAtStart.current = optionsKey;
      setActiveJobId(created.id);
    } catch (error) {
      setFilmError(error.message);
    } finally {
      setPlanning(false);
    }
  }

  async function handleRender() {
    if (busy) return;
    setFilmError(null);
    setPlanError(null);
    let spec = plan;
    if (!spec || planStale) {
      setPlanning(true);
      try {
        const screenplayMatchesStory = Boolean(screenplay)
          && String(screenplay.brief || '').trim() === brief.trim()
          && Math.round(Number(targetSeconds) / Number(secondsPerShot)) === (screenplay.shotPlan?.targetShots || screenplay.scenes?.length)
          && (screenplay.scenes || []).every((scene) => Number(scene.durationSeconds) === Number(secondsPerShot));
        if (screenplayMatchesStory) {
          // Same story and length: keep the screenplay and rebuild its cinematic shot list with the
          // new quality / continuity / aspect / scene-shots / takes / seed options.
          const planned = await postJson('/api/v4/screenplay/spec', { screenplay, ...formBody });
          spec = planned.spec;
          setPlan(spec);
          setPlanKey(optionsKey);
        } else {
          const planned = await postJson('/api/v4/story/plan', formBody);
          spec = planned.spec;
          setScreenplay(null);
          setPlan(spec);
          setPlanKey(optionsKey);
        }
      } catch (error) {
        setPlanError(error.message);
        setPlanning(false);
        return;
      }
      setPlanning(false);
    }
    if (spec.shots.some((shot) => shot.quality && shot.quality !== 'standard') && !refineInstalled) {
      setPlanError('This plan uses DFR high quality, which needs the ltx-2.5-refine DFR quality pack. Install it in Models or choose Standard quality.');
      return;
    }
    try {
      const { job: created } = await postJson('/api/v4/film', {
        spec,
        ...(screenplay && !planStale ? { screenplay } : {}),
        options: { loudness, music: musicEnabled && musicAvailable, narration: narrationEnabled && narrationAvailable },
      });
      setJob(created);
      setJobStartedAt(Date.now());
      setNow(Date.now());
      setActiveJobId(created.id);
    } catch (error) {
      setFilmError(error.message);
    }
  }

  async function handleResume(project) {
    if (busy) return;
    setFilmError(null);
    try {
      const { job: created } = await postJson('/api/v4/film', {
        projectId: project.id, resume: true,
        options: { loudness: project.options?.loudness, music: project.options?.music, narration: project.options?.narration },
      });
      setJob(created);
      setJobStartedAt(Date.now());
      setNow(Date.now());
      setActiveJobId(created.id);
    } catch (error) { setFilmError(error.message); }
  }

  async function handleDelete(project) {
    if (!window.confirm(`Delete "${project.spec.title}" and all its renders and deliverables? This cannot be undone.`)) return;
    try {
      await deleteJson(`/api/v4/projects/${project.id}`);
      if (selectedProjectId === project.id) setSelectedProjectId(null);
      await reloadProjects();
      refreshState();
    } catch (error) { setFilmError(error.message); }
  }

  const totalSeconds = plan ? plan.shots.reduce((sum, shot) => sum + Number(shot.seconds || 0), 0) : 0;
  const elapsed = activeJobId ? Math.max(0, now - jobStartedAt) : 0;
  const progress = rendering ? estimateProgress(job, plan?.shots?.length) : 0;

  return (
    <div className="page films-page">
      <div className="page-head">
        <div>
          <h1>Films</h1>
          <p className="lede">Write a brief, review the shot plan, then render a finished short film locally — LTX-2.5 shots with native audio, an ACE-Step original score, Kokoro narration, captions, a web MP4 and a ProRes 422 HQ master.</p>
        </div>
      </div>

      {missing.length ? (
        <div className="banner warn">
          <AlertCircle size={18} />
          <span>Before rendering, install in Models: <strong>{missing.join(', ')}</strong>.</span>
          <button className="secondary small" onClick={onOpenModels}>Open Models</button>
        </div>
      ) : null}

      <div className="films-layout">
        <section className="film-builder">
          <div className="card builder-card">
            <h2><Wand2 size={18} /> New film</h2>
            <label className="field">
              <span>Brief</span>
              <textarea id="film-brief" rows={5} value={brief} onChange={(event) => setBrief(event.target.value)} placeholder="Describe the story: who, where, what happens, mood…" />
              <small><strong>Write script</strong> turns the brief into a screenplay and a cinematic shot plan (each scene becomes an establishing, action and/or reaction shot with per-character Kokoro voices). <strong>Plan shots</strong> skips the writer and uses the deterministic beat planner; "quoted lines" become spoken dialogue.</small>
            </label>
            <label className="field">
              <span>Title <em>optional</em></span>
              <input type="text" value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Derived from the brief when empty" maxLength={80} />
            </label>
            <div className="field-grid">
              <label className="field">
                <span>Aspect ratio</span>
                <select value={aspectRatio} onChange={(event) => setAspectRatio(event.target.value)}>
                  <option value="16:9">16:9 · 1280×704</option>
                  <option value="9:16">9:16 · 704×1280</option>
                  <option value="1:1">1:1 · 768×768</option>
                  <option value="4:5">4:5 · 768×960</option>
                  <option value="2.39:1">2.39:1 · 1344×576</option>
                </select>
              </label>
              <label className="field">
                <span>Total length (s)</span>
                <input type="number" min={4} max={300} step={1} value={targetSeconds} onChange={(event) => setTargetSeconds(event.target.value)} />
              </label>
              <label className="field">
                <span>Seconds per shot</span>
                <select value={secondsPerShot} onChange={(event) => setSecondsPerShot(Number(event.target.value))}>
                  {[4, 5, 6, 8, 10].map((value) => <option key={value} value={value}>{value} s</option>)}
                </select>
              </label>
              <label className="field">
                <span>Script shots per scene</span>
                <select value={sceneShots} onChange={(event) => setSceneShots(event.target.value === 'auto' ? 'auto' : Number(event.target.value))}>
                  <option value="auto">Cinematic — 2–3 shots (establishing, action, reaction)</option>
                  <option value="1">1 — one shot per scene (fastest)</option>
                  <option value="2">2 — setup + action</option>
                  <option value="3">3 — setup + action + reaction</option>
                </select>
              </label>
              <label className="field">
                <span>Seed</span>
                <input type="number" min={0} max={2147483647} step={1} value={seed} onChange={(event) => setSeed(event.target.value)} />
              </label>
              <label className="field">
                <span>Takes per shot</span>
                <select value={takes} onChange={(event) => setTakes(Number(event.target.value))}>
                  {[1, 2, 3].map((value) => <option key={value} value={value}>{value}</option>)}
                </select>
              </label>
              <label className="field">
                <span>Loudness target</span>
                <select value={loudness} onChange={(event) => setLoudness(event.target.value)}>
                  <option value="web">Web · −14 LUFS</option>
                  <option value="film">Cinema · −16 LUFS</option>
                  <option value="broadcast">Broadcast · −23 LUFS</option>
                </select>
              </label>
              <label className="field">
                <span>Clip quality</span>
                <select value={quality} onChange={(event) => setQuality(event.target.value)}>
                  <option value="standard">Standard · two-stage LTX-2.5 (24 fps)</option>
                  <option value="dfr" disabled={!refineInstalled}>High · DFR detailing {refineInstalled ? '(24 fps)' : '— needs DFR quality pack'}</option>
                  <option value="dfr48" disabled={!refineInstalled}>High + smooth · DFR + 48 fps {refineInstalled ? '' : '— needs DFR quality pack'}</option>
                </select>
              </label>
              <label className="field">
                <span>Shot flow</span>
                <select value={continuity} onChange={(event) => setContinuity(event.target.value)}>
                  <option value="mixed">Mixed · cuts &amp; continuous (default)</option>
                  <option value="continuous">Long take · every shot continues from the last frame</option>
                  <option value="cuts">Cuts · fresh keyframe for every shot</option>
                </select>
              </label>
            </div>
            <p className="field-hint">
              Up to 60 shots / 5 minutes per film. Cinematic script mode covers each scene with 2–3 shots (wide setup → action → close-up reaction) within your total length, and gives each cast member a different narration voice. Standard shots take ≈7–9 min each on an RX 9070 XT; DFR high quality takes longer. Failed or interrupted films can be resumed from the project panel without re-rendering finished shots.
            </p>
            <div className="toggle-row">
              <label className={`check ${!musicAvailable ? 'disabled' : ''}`} title={musicAvailable ? '' : 'Install ace-step-1.5 in Models'}>
                <input type="checkbox" checked={musicEnabled && musicAvailable} disabled={!musicAvailable} onChange={(event) => setMusicEnabled(event.target.checked)} />
                <Music size={14} /> ACE-Step 1.5 score {!musicAvailable ? '(not installed)' : ''}
              </label>
              <label className={`check ${!narrationAvailable ? 'disabled' : ''}`} title={narrationAvailable ? '' : 'Install kokoro-82m in Models'}>
                <input type="checkbox" checked={narrationEnabled && narrationAvailable} disabled={!narrationAvailable} onChange={(event) => setNarrationEnabled(event.target.checked)} />
                <Mic size={14} /> Kokoro narration {!narrationAvailable ? '(not installed)' : ''}
              </label>
            </div>
            <div className="pack-chips">
              {[['z-image-turbo', 'Z-Image-Turbo'], ['ltx-2.5', 'LTX-2.5'], ['ltx-2.5-refine', 'DFR quality pack'], ['ace-step-1.5', 'ACE-Step 1.5'], ['kokoro-82m', 'Kokoro-82M']].map(([id, label]) => (
                <span key={id} className={`chip ${packInstalled(id) ? 'ok' : 'missing'}`}>{packInstalled(id) ? <CheckCircle2 size={12} /> : <AlertCircle size={12} />} {label}</span>
              ))}
            </div>
            <div className={`writer-status ${writerStatus?.available ? 'ok' : 'missing'}`}>
              <PenLine size={14} />
              <span>
                {writerStatus === null ? 'Checking for a local writer model…'
                  : writerStatus.available
                    ? writerStatus.managed
                      ? `Bundled script writer ready: ${writerStatus.model} (llama.cpp) — runs on your GPU, no Ollama needed.`
                      : `Local writer ready: ${writerStatus.model} (${writerStatus.provider}) — writes a full screenplay on its own.`
                    : 'No writer model yet — install Qwen3 8B script writer on the Models page, or start Ollama / LM Studio / llama-server, or use Plan shots.'}
              </span>
              <button className="ghost small" onClick={refreshWriterStatus} disabled={writerChecking || busy}>{writerChecking ? 'Checking…' : 'Check again'}</button>
            </div>
            {planError ? <div className="banner error"><AlertCircle size={16} /><span>{planError}</span></div> : null}
            {filmError ? <div className="banner error"><AlertCircle size={16} /><span>{filmError}</span></div> : null}
            <div className="builder-actions">
              <button className="secondary" onClick={handlePlan} disabled={busy || !brief.trim()}><Wand2 size={15} /> {planning && !scriptRunning ? 'Planning…' : 'Plan shots'}</button>
              <button
                className="secondary" onClick={handleWriteScript}
                disabled={busy || !brief.trim() || !writerStatus?.available || !canRender}
                title={writerStatus?.available ? `Write a screenplay and shot plan with ${writerStatus.model}` : writerStatus?.reason || 'No local writer model detected'}
              >
                {scriptRunning ? <><Loader2 size={15} className="spin" /> Writing script…</> : <><PenLine size={15} /> Write script</>}
              </button>
              <button className="primary" onClick={handleRender} disabled={busy || !canRender || !brief.trim()}>
                {rendering ? <><Loader2 size={16} className="spin" /> Rendering…</> : <><Play size={16} /> Render film</>}
              </button>
            </div>
          </div>

          {screenplay ? (
            <div className="card screenplay-card">
              <div className="plan-head">
                <h2><FileText size={18} /> Screenplay</h2>
                <span className="tag">{screenplay.scenes.length} scenes · {plan?.shots?.length || screenplay.shotPlan?.shots || screenplay.scenes.length} shots · {screenplay.durationSeconds} s</span>
                {screenplay.writer?.model ? <span className="tag">writer: {screenplay.writer.model}</span> : null}
              </div>
              <p className="screenplay-logline">{screenplay.logline}</p>
              <p className="shot-meta">
                {screenplay.genre}{screenplay.theme ? ` · ${screenplay.theme}` : ''} · Cast: {screenplay.characters.map((character) => character.name).join(', ')}
                {screenplay.revisions?.length ? ` · ${screenplay.revisions.length} critic rewrite${screenplay.revisions.length > 1 ? 's' : ''}` : ''}
                {screenplay.fixReport?.fixed?.length ? ` · ${screenplay.fixReport.fixed.length} continuity fix${screenplay.fixReport.fixed.length > 1 ? 'es' : ''}` : ''}
              </p>
              <details className="screenplay-box">
                <summary><FileText size={15} /> Full screenplay</summary>
                <pre>{screenplay.scriptText}</pre>
              </details>
              <ol className="plan-list">
                {screenplay.scenes.map((scene) => (
                  <li key={scene.id} className="plan-shot">
                    <div className="plan-shot-head">
                      <span className="shot-number">{String(scene.number).padStart(2, '0')}</span>
                      <span className="tag mode">{scene.intExt}. {scene.location} · {scene.timeOfDay}</span>
                      <span className="tag">{scene.durationSeconds} s</span>
                      {scene.score !== null && scene.score !== undefined ? <span className="tag">critic {scene.score}/10</span> : null}
                      {scene.rewriteCount ? <span className="tag">rewritten ×{scene.rewriteCount}</span> : null}
                    </div>
                    <p className="shot-prompt">{scene.action}</p>
                    {scene.dialogue.length ? (
                      <p className="shot-dialogue"><Mic size={13} /> {scene.dialogue.map((line) => `${line.speaker ? `${line.speaker}: ` : ''}${line.line}`).join(' / ')}</p>
                    ) : null}
                    <p className="shot-meta">Camera: {scene.camera} · Sound: {scene.sound.ambience}; {scene.sound.sfx}; {scene.sound.music}</p>
                  </li>
                ))}
              </ol>
            </div>
          ) : null}

          {plan ? (
            <div className="card plan-card">
              <div className="plan-head">
                <h2><Clapperboard size={18} /> Shot plan</h2>
                <span className="tag">{plan.shots.length} shots · {totalSeconds} s · {plan.aspectRatio} · {plan.fps || 24} fps</span>
                <span className="tag">≈ {Math.round(plan.shots.length * (quality === 'standard' ? 7.5 : quality === 'dfr' ? 11 : 14))} min GPU</span>
                {planStale ? <span className="pill warn">Options changed — re-plan or render to refresh</span> : null}
              </div>
              <ol className="plan-list">
                {plan.shots.map((shot, index) => (
                  <li key={shot.id} className="plan-shot">
                    <div className="plan-shot-head">
                      <span className="shot-number">{String(index + 1).padStart(2, '0')}</span>
                      <span className="tag mode">{MODE_LABELS[shot.mode] || shot.mode}</span>
                      {shot.quality && shot.quality !== 'standard' ? <span className="tag mode">{shot.quality === 'dfr48' ? 'DFR · 48 fps' : 'DFR high quality'}</span> : null}
                      <span className="tag">{shot.seconds} s</span>
                      <span className="tag">{shot.width}×{shot.height}</span>
                    </div>
                    <p className="shot-prompt">{shot.prompt}</p>
                    {shot.dialogue ? <p className="shot-dialogue"><Mic size={13} /> “{shot.dialogue}”</p> : null}
                    {shot.keyframePrompt ? <p className="shot-meta">Keyframe: {shot.keyframePrompt}</p> : null}
                    {shot.lastFramePrompt ? <p className="shot-meta">Last frame: {shot.lastFramePrompt}</p> : null}
                    <p className="shot-meta">Mood: {shot.musicMood || '—'} · Seed {shot.seed}</p>
                  </li>
                ))}
              </ol>
            </div>
          ) : null}
        </section>

        <section className="film-library">
          {activeJobId ? (
            <div className="card render-card">
              <div className="render-head">
                <h2>{scriptRunning ? <PenLine size={18} /> : <Loader2 size={18} className="spin" />} {scriptRunning ? 'Writing screenplay' : 'Rendering film'}</h2>
                <span className="mono"><Clock size={14} /> {formatClock(elapsed)} · {scriptRunning ? Math.round(job?.percent || 0) : progress}%</span>
              </div>
              <div className="progress-track"><div className="progress-fill" style={{ width: `${scriptRunning ? Math.round(job?.percent || 0) : progress}%` }} /></div>
              <p className="job-stage">
                {STAGE_LABELS[job?.stage] || job?.stage || 'Starting'}
                {scriptRunning && job?.sceneIndex !== undefined && job?.sceneTotal ? ` · scene ${Number(job.sceneIndex) + 1} of ${job.sceneTotal}` : ''}
                {!scriptRunning && job?.shotIndex !== undefined && plan?.shots?.length ? ` · shot ${Number(job.shotIndex) + 1} of ${plan.shots.length}` : ''}
              </p>
              {job?.message ? <p className="job-message">{job.message}</p> : null}
              <p className="muted">
                {scriptRunning
                  ? 'The local writer is outlining the story, designing the cast and world, writing each scene, then critiquing and continuity-checking the script before producing the shot plan.'
                  : 'Shots render sequentially on the GPU. You can switch to Models while this runs; keep the app open. A 20 s film takes roughly 30+ minutes on an RX 9070 XT.'}
              </p>
            </div>
          ) : null}

          <div className="card projects-card">
            <div className="library-head">
              <h2><Film size={18} /> Projects</h2>
              <button className="icon-button" onClick={reloadProjects} aria-label="Refresh projects"><RefreshCw size={15} /></button>
            </div>
            {projects.length === 0 ? (
              <p className="muted empty-library">No films yet. Write a brief on the left and render your first film.</p>
            ) : (
              <ul className="project-list">
                {projects.map((project) => {
                  const seconds = project.spec.shots.reduce((sum, shot) => sum + Number(shot.seconds || 0), 0);
                  return (
                    <li key={project.id}>
                      <button className={`project-item ${project.id === selectedProjectId ? 'active' : ''}`} onClick={() => setSelectedProjectId(project.id)}>
                        <span className="project-title">{project.spec.title}</span>
                        <span className={`pill ${statusTone(project.status)}`}>{STATUS_LABELS[project.status] || project.status}</span>
                        <span className="project-meta">{project.spec.shots.length} shots · {seconds} s · {formatWhen(project.updatedAt)}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {selected ? <ProjectDetail project={selected} captions={captions} onDelete={handleDelete} onResume={handleResume} resumeDisabled={busy || !canRender} /> : null}
        </section>
      </div>
    </div>
  );
}
