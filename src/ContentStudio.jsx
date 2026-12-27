import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight, Award, Bot, Camera, Captions, Check, ChevronRight, CircleAlert,
  Clapperboard, Clock3, Copy, Download, FileJson, FileText, Film, Layers3, LoaderCircle,
  Music2, PenLine, Play, RotateCcw, Sparkles, Square, Trash2, WandSparkles,
} from 'lucide-react';
import AudioStudio from './AudioStudio.jsx';
import AssetBrandStudio from './AssetBrandStudio.jsx';
import DeliveryStudio from './DeliveryStudio.jsx';
import ShotReviewTheater from './ShotReviewTheater.jsx';
import ErrorBoundary from './ErrorBoundary.jsx';
import ProviderStudio from './ProviderStudio.jsx';

const DEFAULT_PROMPT = 'A solitary astronaut discovers a bioluminescent forest hidden beneath the ice of Europa. Wonder turns into hope as the forest responds to her arrival.';
const EXAMPLES = [
  { label: 'Sci-fi short', prompt: DEFAULT_PROMPT, contentType: 'short-film', style: 'cinematic' },
  { label: 'Luxury product', prompt: 'A precision titanium wristwatch revealed through rain, reflections, and macro details. Quiet luxury, controlled pacing, no spoken sales claims.', contentType: 'commercial', style: 'noir' },
  { label: 'Future city', prompt: 'A solarpunk city wakes at sunrise as gardens, transit, and public spaces move in harmony. Optimistic, elegant, and richly atmospheric.', contentType: 'music-video', style: 'futuristic' },
  { label: 'Brand explainer', prompt: 'Explain how a calm morning planning ritual turns scattered tasks into one clear priority, using visual metaphors rather than charts or statistics.', contentType: 'explainer', style: 'minimal' },
];
const FALLBACK_AGENTS = [
  { id: 'showrunner', name: 'Showrunner', role: 'Concept, audience and creative strategy' },
  { id: 'screenwriter', name: 'Screenwriter', role: 'Narrative, script and post copy' },
  { id: 'visual-director', name: 'Visual Director', role: 'Shot design, cinematography and motion' },
  { id: 'sound-designer', name: 'Sound Designer', role: 'Score, sonic identity and mix direction' },
  { id: 'executive-producer', name: 'Executive Producer', role: 'Quality control and delivery package' },
];
const AGENT_ICONS = [Award, PenLine, Camera, Music2, Clapperboard];

function specShotCount(duration) {
  if (!Number.isSafeInteger(duration) || duration < 1) return 0;
  const seconds = duration;
  const planned = seconds <= 12 ? 4 : seconds <= 20 ? 5 : seconds <= 30 ? 6 : seconds <= 45 ? 7 : seconds <= 60 ? 8 : Math.ceil(seconds / 7.5);
  return Math.min(seconds, planned);
}

function formatDuration(seconds) {
  if (!Number.isSafeInteger(seconds) || seconds < 1) return 'Enter a whole number of seconds (1 or more)';
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return [hours ? `${hours}h` : '', minutes ? `${minutes}m` : '', remainder || (!hours && !minutes) ? `${remainder}s` : ''].filter(Boolean).join(' ');
}

function timeAgo(value) {
  const seconds = Math.max(0, (Date.now() - new Date(value).getTime()) / 1000);
  if (seconds < 60) return 'Just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return new Date(value).toLocaleDateString();
}

function formatElapsed(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainder = total % 60;
  return [hours ? `${hours}h` : '', minutes ? `${minutes}m` : '', `${remainder}s`].filter(Boolean).join(' ');
}

function copyTextFallback(text) {
  try {
    const field = document.createElement('textarea');
    field.value = text;
    field.setAttribute('readonly', '');
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.appendChild(field);
    field.select();
    const succeeded = document.execCommand('copy');
    document.body.removeChild(field);
    return succeeded;
  } catch { return false; }
}

function notifyStatusChange(finished) {
  const title = finished.status === 'completed' ? 'Content Engine · production complete' : 'Content Engine · production stopped';
  const body = finished.status === 'completed'
    ? `${finished.package?.title || finished.spec?.prompt || 'Your production'} is mastered and ready to review.`
    : `${finished.package?.title || finished.spec?.prompt || 'Your production'} stopped (${finished.status}). Completed shots and checkpoints were preserved.`;
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    new Notification(title, { body });
  } catch { /* Notifications are best effort and must never break the studio. */ }
}

function requestNotifications() {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'default') return;
    const request = Notification.requestPermission();
    if (request && typeof request.catch === 'function') request.catch(() => {});
  } catch { /* Ignore notification permission problems. */ }
}

const SHOT_THUMB_LIMIT = 36;

function ShotStrip({ project }) {
  const shots = Array.isArray(project?.shotsProgress) ? project.shotsProgress : [];
  if (!shots.length) return null;
  let thumbs = 0;
  const rendered = shots.filter((shot) => shot.status === 'complete').length;
  return <div className="shot-strip" role="img" aria-label={`${rendered} of ${shots.length} shots rendered`}>
    {shots.map((shot) => {
      const clipUrl = shot.clip ? `/api/content-projects/${project.id}/${shot.clip}` : null;
      const showThumb = Boolean(clipUrl) && thumbs < SHOT_THUMB_LIMIT;
      if (showThumb) thumbs += 1;
      const content = <>{showThumb && <video src={clipUrl} preload="metadata" muted playsInline />}<span>{String(shot.number).padStart(2, '0')}</span></>;
      return clipUrl
        ? <a className={`shot-strip-cell ${shot.status}`} key={shot.number} href={clipUrl} target="_blank" rel="noreferrer" title={`Shot ${shot.number} · ${shot.status} · open clip`}>{content}</a>
        : <div className={`shot-strip-cell ${shot.status}`} key={shot.number} title={`Shot ${shot.number} · ${shot.status}`}>{content}</div>;
    })}
  </div>;
}

export default function ContentStudio({ health }) {
  const [prompt, setPrompt] = useState(DEFAULT_PROMPT);
  const [autonomous, setAutonomous] = useState(false);
  const [repeat, setRepeat] = useState(false);
  const [count, setCount] = useState(3);
  const [minutes, setMinutes] = useState(0);
  const [run, setRun] = useState(null);
  const activeRun = run && !run.ended;
  const [creativeDirection, setCreativeDirection] = useState('');
  const [contentType, setContentType] = useState('short-film');
  const [aspectRatio, setAspectRatio] = useState('9:16');
  const [duration, setDuration] = useState(15);
  const [style, setStyle] = useState('cinematic');
  const [quality, setQuality] = useState('cinema');
  const [audience, setAudience] = useState('Curious viewers who love atmospheric visual storytelling');
  const [useAiImages, setUseAiImages] = useState(false);
  const [videoMode, setVideoMode] = useState('local');
  const [videoModel, setVideoModel] = useState('auto');
  const [directMovie, setDirectMovie] = useState(false);
  const [writerOverride, setWriterOverride] = useState(null);
  const [autoRetake, setAutoRetake] = useState(true);
  const [smoothPlayback, setSmoothPlayback] = useState(true);
  const wanMovie = videoMode === 'ai-video' && videoModel === 'wan22';
  const sceneCount = autonomous ? 1 : prompt.split(/^\s*CUT\s*:\s*/im).filter(scene => scene.trim()).length;
  const segmentCount = Math.max(sceneCount, Math.ceil(duration / 5));
  const [continuityBible, setContinuityBible] = useState('');
  const [providerFallback, setProviderFallback] = useState(false);
  const [referenceStrength, setReferenceStrength] = useState(85);
  const [subjectAnchorStrength, setSubjectAnchorStrength] = useState(20);
  const [subjectAnchorAsset, setSubjectAnchorAsset] = useState('');
  const [seamBlending, setSeamBlending] = useState(false);
  const [consistencyMode, setConsistencyMode] = useState('standard');
  const [engine, setEngine] = useState(null);
  const wanWriter = writerOverride ?? engine?.preferredWriter ?? '';
  const [projects, setProjects] = useState([]);
  const [project, setProject] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('shots');
  const [copied, setCopied] = useState(false);
  const [draftPackage, setDraftPackage] = useState(null);
  const [selectedShots, setSelectedShots] = useState([]);
  const [versions, setVersions] = useState([]);
  const [audioSettings, setAudioSettings] = useState({ narrationMode: 'none', voice: 'marin', localVoice: '', localVoiceRate: 1, localVoiceVariation: 0.35, localVoicePitch: 1, musicVolume: 0.72, narrationVolume: 1, effectsVolume: 0.65, ducking: true, loudness: 'web' });
  const [audioRightsConfirmed, setAudioRightsConfirmed] = useState(false);
  const [showAssets, setShowAssets] = useState(false);
  const [showProviders, setShowProviders] = useState(false);
  const [brandKitId, setBrandKitId] = useState('');
  const [assetIds, setAssetIds] = useState([]);
  const [availableAssets, setAvailableAssets] = useState([]);
  const [showRenderLog, setShowRenderLog] = useState(false);
  const [renderLog, setRenderLog] = useState(null);
  const projectIdRef = useRef(null);
  const draftProjectRef = useRef(null);
  const draftDirtyRef = useRef(false);
  const busyRef = useRef(false);

  async function loadVersions(id) {
    if (!id) return setVersions([]);
    try {
      const response = await fetch(`/api/content-projects/${id}/versions`);
      if (response.ok) setVersions(await response.json());
    } catch { setError('Version history could not be loaded. Check that the engine is running.'); }
  }

  async function loadProjects() {
    try {
      const response = await fetch('/api/content-projects');
      if (response.ok) setProjects(await response.json());
    } catch { /* The engine health indicator reports connectivity. */ }
  }

  async function updateRun(action = '') {
    try {
      const response = await fetch(`/api/autopilot${action ? `/${action}` : ''}`, { method: action ? 'POST' : 'GET' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setRun(data);
    } catch (caught) { if (action) setError(caught.message); }
  }

  useEffect(() => {
    updateRun();
    loadProjects();
    const timer = setInterval(() => { updateRun(); loadProjects(); }, activeRun ? 3000 : 30000);
    return () => clearInterval(timer);
  }, [activeRun]);

  useEffect(() => {
    if (!run) return;
    loadProjects();
    const id = run.current || run.last;
    if (!id) return;
    let stale = false;
    fetch(`/api/content-projects/${id}`).then(async response => {
      if (!response.ok) return;
      const next = await response.json();
      if (!stale) setProject(previous => previous?.id === run.last || (!previous && !run.ended) ? next : previous);
    }).catch(() => {});
    return () => { stale = true; };
  }, [run?.current, run?.last, run?.ended]);

  useEffect(() => {
    fetch('/api/content-engine/status').then(async (response) => {
      if (response.ok) setEngine(await response.json());
    }).catch(() => {});
    loadProjects();
  }, []);

  useEffect(() => {
    if (!engine) return;
    if (engine.preferredVideoModel && engine.preferredVideoModel !== 'auto') setVideoModel(engine.preferredVideoModel);
    if (engine.comfyVideoConfigured && !engine.preferKeyframes) {
      setVideoMode((current) => current === 'local' ? 'ai-video' : current);
      setUseAiImages(false);
    } else {
      setUseAiImages(Boolean(engine.comfyImageConfigured));
    }
    setAudioSettings((current) => ({ ...current, localVoice: current.localVoice || engine.localVoiceName || 'en_US-lessac-medium' }));
  }, [engine]);

  useEffect(() => {
    projectIdRef.current = project?.id ?? null;
  }, [project?.id]);

  useEffect(() => {
    if (project?.status !== 'running') return undefined;
    const timer = setInterval(async () => {
      try {
        const response = await fetch(`/api/content-projects/${project.id}`);
        if (!response.ok) return;
        const updated = await response.json();
        // Ignore late responses for a project the user has since navigated away from.
        if (updated.id !== projectIdRef.current) return;
        if (updated.status !== 'running') {
          loadProjects();
          notifyStatusChange(updated);
        }
        setProject(updated);
      } catch { /* Keep the last live state during a temporary disconnect. */ }
    }, 1200);
    return () => clearInterval(timer);
  }, [project?.id, project?.status]);

  useEffect(() => {
    if (draftProjectRef.current !== project?.id) {
      draftProjectRef.current = project?.id;
      draftDirtyRef.current = false;
      setShowRenderLog(false);
      setRenderLog(null);
    }
    if (!draftDirtyRef.current) {
      setDraftPackage(project?.package ? structuredClone(project.package) : null);
      if (project?.package?.audio) setAudioSettings((current) => ({ ...current, ...project.package.audio }));
      setSelectedShots([]);
    }
    loadVersions(project?.id);
  }, [project?.id, project?.updatedAt]);

  useEffect(() => {
    if (subjectAnchorAsset && !assetIds.includes(subjectAnchorAsset)) setSubjectAnchorAsset('');
  }, [assetIds, subjectAnchorAsset]);

  async function generate() {
    if (!autonomous && !prompt.trim()) return setError('Give the team a story, product, message, or visual idea to develop.');
    if (!Number.isSafeInteger(duration) || duration < 1) return setError('Enter a whole number of seconds, at least 1. There is no fixed duration ceiling.');
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setCopied(false);
    requestNotifications();
    try {
      const response = await fetch('/api/content-projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autopilot: repeat ? { count, minutes } : undefined, prompt: autonomous ? '' : prompt, autonomous, creativeDirection, reviewMode: autonomous || (wanMovie && directMovie) ? false : undefined, contentType, aspectRatio, duration, style, quality, audience, useAiImages, imageProvider: 'comfy', videoMode, videoProvider: 'comfy', videoModel, wanWriter, autoRetake, smoothPlayback, continuityBible, providerFallback, referenceStrength: referenceStrength / 100, subjectAnchorStrength: subjectAnchorStrength / 100, subjectAnchorAsset, seamBlending: !wanMovie && seamBlending, consistencyMode, brandKitId, assetIds }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'The production could not start.');
      setProject(data);
      if (repeat) await updateRun();
      loadProjects();
    } catch (caught) { setError(caught.message); }
    finally { busyRef.current = false; setBusy(false); }
  }

  function openProject(item) {
    if (draftDirtyRef.current && item.id !== project?.id && !window.confirm('Open another production and discard unsaved shot and sound edits?')) return;
    draftDirtyRef.current = false;
    setProject(item);
    setTab('shots');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function deleteProject(item) {
    if (!window.confirm(`Delete “${item.package?.title || 'this production'}” and its local assets?`)) return;
    try {
      const response = await fetch(`/api/content-projects/${item.id}`, { method: 'DELETE' });
      if (!response.ok) throw new Error((await response.json()).error);
      if (project?.id === item.id) setProject(null);
      loadProjects();
    } catch (caught) { setError(caught.message); }
  }

  async function copyPost() {
    const script = project?.package?.script;
    if (!script) return;
    try {
      const text = `${script.caption || ''}\n\n${script.cta || ''}\n\n${(script.hashtags || []).join(' ')}`;
      try {
        if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
        await navigator.clipboard.writeText(text);
      } catch {
        if (!copyTextFallback(text)) return setError('Copy failed — select and copy manually.');
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch { setError('Copy failed — select and copy manually.'); }
  }

  async function submitRevision(endpoint) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`/api/content-projects/${project.id}/${endpoint}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ package: draftPackage, shotNumbers: selectedShots }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Revision failed.');
      draftDirtyRef.current = false;
      setProject(data);
    } catch (caught) { setError(caught.message); }
    finally { busyRef.current = false; setBusy(false); }
  }

  function updateShot(index, field, value) {
    draftDirtyRef.current = true;
    setDraftPackage((current) => ({ ...current, shots: current.shots.map((shot, shotIndex) => shotIndex === index ? { ...shot, [field]: value } : shot) }));
    if ((complete || failedState) && field !== 'voiceover') {
      const number = index + 1;
      setSelectedShots((current) => current.includes(number) ? current : [...current, number]);
    }
  }

  function updateAudioSettings(updater) {
    draftDirtyRef.current = true;
    setAudioSettings((current) => {
      const next = typeof updater === 'function' ? updater(current) : updater;
      // Sound settings are part of the same draft submitted for initial approval or
      // regeneration. Previously they looked configured but the first render ignored them.
      setDraftPackage((currentPackage) => currentPackage ? {
        ...currentPackage, audio: { ...(currentPackage.audio || {}), ...next },
      } : currentPackage);
      return next;
    });
  }

  function moveShot(index, offset) {
    draftDirtyRef.current = true;
    setDraftPackage((current) => {
      const shots = [...current.shots];
      const [moved] = shots.splice(index, 1);
      shots.splice(index + offset, 0, moved);
      const next = { ...current, shots: shots.map((shot, shotIndex) => ({ ...shot, number: shotIndex + 1 })) };
      if (complete) setSelectedShots(next.shots.map((shot) => shot.number));
      return next;
    });
  }

  async function restoreVersion(id) {
    if (draftDirtyRef.current && !window.confirm('Restore this version and discard unsaved shot and sound edits?')) return;
    try {
      const response = await fetch(`/api/content-projects/${project.id}/versions/${id}/restore`, { method: 'POST' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'This version could not be restored.');
      draftDirtyRef.current = false;
      setProject(data);
    } catch (caught) { setError(caught.message); }
  }

  async function uploadAudio(kind, file) {
    if (!file) return;
    setBusy(true);
    try {
      if (!audioRightsConfirmed) throw new Error('Confirm the audio distribution licenses and performer/voice consents first.');
      const response = await fetch(`/api/content-projects/${project.id}/audio/${kind}`, { method: 'PUT', headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': file.name, 'X-Rights-Confirmed': 'true', 'X-Asset-License': 'User-confirmed distribution license; verify in the human release gate', 'X-Asset-Provenance': `User-supplied desktop audio: ${file.name}` }, body: file });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      if (data.package?.audio) {
        setAudioSettings((current) => ({ ...current, ...data.package.audio }));
        setDraftPackage((current) => current ? {
          ...current, audio: { ...(current.audio || {}), ...data.package.audio },
        } : current);
      }
      setProject(data);
    } catch (caught) { setError(caught.message); }
    finally { setBusy(false); }
  }

  async function remixAudio() {
    setBusy(true);
    try {
      const response = await fetch(`/api/content-projects/${project.id}/audio/mix`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ audio: audioSettings }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setProject(data);
    } catch (caught) { setError(caught.message); }
    finally { setBusy(false); }
  }

  async function controlJob(action) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`/api/content-projects/${project.id}/${action}`, { method: 'POST' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `Could not ${action} this production.`);
      setProject(data);
      loadProjects();
    } catch (caught) { setError(caught.message); }
    finally { busyRef.current = false; setBusy(false); }
  }

  async function openRenderLog() {
    if (showRenderLog) return setShowRenderLog(false);
    setShowRenderLog(true);
    if (renderLog !== null) return;
    try {
      const response = await fetch(`/api/content-projects/${project.id}/render.log`);
      setRenderLog(response.ok ? await response.text() : 'The render log is not available for this production.');
    } catch (caught) {
      setRenderLog(`The render log could not be loaded: ${caught.message}`);
    }
  }

  const running = project?.status === 'running';
  const complete = project?.status === 'completed';
  const failedState = project?.status === 'failed' || project?.status === 'cancelled';
  const production = project?.package;
  const progress = project?.progress;
  const agents = engine?.agents || FALLBACK_AGENTS;
  const queueRunning = projects.some((item) => item.status === 'running') || Boolean(activeRun && run?.current);
  const shotsProgress = Array.isArray(project?.shotsProgress) ? project.shotsProgress : [];
  const renderedShotCount = shotsProgress.filter((shot) => shot.status === 'complete').length;
  const totalShotCount = shotsProgress.length || production?.shots?.length || 0;
  const elapsedSeconds = project?.createdAt ? Math.max(0, (Date.now() - new Date(project.createdAt).getTime()) / 1000) : 0;
  const shotStage = progress?.currentShot && progress?.shotCount
    ? { current: Number(progress.currentShot), total: Number(progress.shotCount) }
    : (() => { const match = /shot (\d+) of (\d+)/i.exec(progress?.message || ''); return match ? { current: Number(match[1]), total: Number(match[2]) } : null; })();
  const etaSeconds = shotStage && shotStage.current > 0 && shotStage.current < shotStage.total ? (elapsedSeconds / shotStage.current) * (shotStage.total - shotStage.current) : null;

  return (
    <div className="app-shell content-studio">
      <header className="topbar">
        <a className="brand" href="#" onClick={(event) => { event.preventDefault(); setProject(null); }}>
          <span className="brand-mark"><Clapperboard size={21} /></span>
          <span>Content Engine<span className="brand-dot">.</span></span>
        </a>
        <div className="standalone-badge"><Sparkles size={14} /> STANDALONE STUDIO</div>
        <div className={`engine-status ${health === false ? 'offline' : ''}`}><span className="status-dot" />{health === false ? 'Engine offline' : health === null ? 'Checking…' : '5 agents ready'}</div>
      </header>

      <main>
        <section className="studio-hero">
          <div>
            <div className="eyebrow"><Sparkles size={14} /> THE CONTENT ENGINE</div>
            <h1>One idea.<br /><span>An entire film crew.</span></h1>
          </div>
          <p>Give five specialist agents your prompt—or let them invent the idea themselves—then receive an original, fully rendered production with cinematography, motion, sound, and post copy.</p>
        </section>

        {run && <section className="pilot-status">
          <div>
            <strong>Autopilot · {run.ended ? 'Finished' : run.stopping ? 'Finishing current film' : run.paused ? 'Paused' : run.current ? 'Producing' : 'Waiting'} · {run.completed}{run.count ? ` / ${run.count}` : ''} saved</strong>
            {activeRun && !run.paused && !run.current && <p>Next start: {new Date(run.nextAt).toLocaleString()} or when the queue is free</p>}
            {run.error && <p role="alert">{run.error}</p>}
            <p>{run.folder}</p>
          </div>
          {navigator.userAgent.includes('Electron') && <a className="secondary-button" href="/finished-films" target="_blank" rel="noreferrer">Open folder</a>}
          {activeRun && <>
            {!run.stopping && <button className="secondary-button" onClick={() => updateRun(run.paused ? 'resume' : 'pause')}>{run.paused ? 'Resume Autopilot' : 'Pause after film'}</button>}
            <button className="secondary-button" disabled={run.stopping && !run.error} onClick={() => updateRun('stop')}>{run.current && !run.error ? 'Stop after film' : 'End run'}</button>
          </>}
        </section>}
        <section className="studio-grid">
          <div className="brief-card">
            <div className="studio-card-heading"><div><span className="step-number">01</span><h2>Direct your production</h2></div><WandSparkles size={18} /></div>
            <label className="ai-frame-toggle autonomy-toggle" htmlFor="autonomous-mode">
              <input id="autonomous-mode" type="checkbox" checked={autonomous} onChange={(event) => { setAutonomous(event.target.checked); setRepeat(false); setError(''); }} />
              <span><strong>Autonomous creative direction</strong><small>Let the five-agent team invent the concept, format, style, and audience—then generate the complete production.</small></span>
            </label>
            <label className="ai-frame-toggle autonomy-toggle">
              <input type="checkbox" checked={repeat} onChange={event => { setRepeat(event.target.checked); if (event.target.checked) setAutonomous(true); }} />
              <span><strong>Autopilot</strong><small>Invent and render a new film after each one finishes. Leave the app open, or reopen it to continue.</small></span>
            </label>
            {repeat && <div className="autonomy-controls">
              <label className="audience-field">Films · 0 runs until stopped<input type="number" min="0" max="1000" value={count} onChange={e => setCount(e.target.value === '' ? '' : Number(e.target.value))} /></label>
              <label className="audience-field">Minutes between films<input type="number" min="0" max="10080" value={minutes} onChange={e => setMinutes(e.target.value === '' ? '' : Number(e.target.value))} /></label>
              <p className="autonomy-note">Each film uses the selected providers and disk space. Connected services may charge for every film. MP4s are saved to Finished films.</p>
            </div>}
            {autonomous && <p className="autonomy-note">Start with a blank canvas or add an optional theme. Automatic creation never publishes or grants release approval.</p>}
            <label className="field-label" htmlFor="creative-brief">{autonomous ? 'Optional theme or constraints' : 'What do you want to create?'}</label>
            <textarea id="creative-brief" className="creative-brief" value={autonomous ? creativeDirection : prompt} onChange={(event) => autonomous ? setCreativeDirection(event.target.value) : setPrompt(event.target.value)} rows={6} maxLength={autonomous ? 1000 : 4000} placeholder={autonomous ? 'Optional: hopeful science fiction, ocean imagery, quiet pacing…' : 'A story, a product, a message, a feeling…'} />
            <div className="prompt-meta"><span>{autonomous ? 'Leave blank for a completely original concept.' : 'Be specific about the subject and emotion.'}</span><span>{autonomous ? creativeDirection.length : prompt.length} / {autonomous ? '1,000' : '4,000'}</span></div>
            {!autonomous && <div className="example-row studio-examples">
              {EXAMPLES.map((example) => <button key={example.label} onClick={() => { setPrompt(example.prompt); setContentType(example.contentType); setStyle(example.style); }}>{example.label}</button>)}
            </div>}

            <div className="control-grid">
              <label>Content type{autonomous && <small className="duration-helper">Chosen autonomously</small>}<select disabled={autonomous} value={contentType} onChange={(event) => setContentType(event.target.value)}><option value="short-film">Short film</option><option value="commercial">Commercial</option><option value="social">Social story</option><option value="explainer">Explainer</option><option value="music-video">Music visual</option><option value="trailer">Trailer</option><option value="custom">Custom</option></select></label>
              <label>Visual style{autonomous && <small className="duration-helper">Chosen autonomously</small>}<select disabled={autonomous} value={style} onChange={(event) => setStyle(event.target.value)}><option value="cinematic">Cinematic</option><option value="noir">Neo-noir</option><option value="documentary">Documentary</option><option value="futuristic">Futuristic</option><option value="dreamlike">Dreamlike</option><option value="minimal">Minimal</option><option value="vibrant">Vibrant</option></select></label>
              <label>Aspect ratio<select value={aspectRatio} onChange={(event) => setAspectRatio(event.target.value)}><option value="9:16">9:16 · Vertical</option><option value="16:9">16:9 · Widescreen</option><option value="1:1">1:1 · Square</option><option value="4:5">4:5 · Portrait</option><option value="2.39:1">2.39:1 · Scope</option></select></label>
              <label>Duration (seconds)<input type="number" min="1" step="1" value={duration} onChange={(event) => setDuration(Number(event.target.value))} /><small className="duration-helper">{formatDuration(duration)} · {wanMovie ? `${segmentCount} Wan segments` : `${specShotCount(duration)} shots`} · no fixed length ceiling</small></label>
            </div>
            <div className="duration-presets" aria-label="Duration shortcuts">{[[15, '15 sec'], [60, '1 min'], [300, '5 min'], [900, '15 min'], [3600, '1 hour']].map(([seconds, label]) => <button type="button" key={seconds} className={duration === seconds ? 'selected' : ''} onClick={() => setDuration(seconds)}>{label}</button>)}</div>
            <p className="duration-resource-note">Any whole-second length. Longer productions need proportionally more disk space, render time, and provider budget.</p>
            <label className="audience-field">Audience{autonomous && <small className="duration-helper">Chosen autonomously</small>}<input disabled={autonomous} value={audience} onChange={(event) => setAudience(event.target.value)} maxLength={240} /></label>
            <div className="production-options">
              <div className="quality-toggle" aria-label="Render quality">
                <button className={quality === 'draft' ? 'selected' : ''} onClick={() => setQuality('draft')}>Draft<span>Faster</span></button>
                <button className={quality === 'cinema' ? 'selected' : ''} onClick={() => setQuality('cinema')}>Cinema<span>Full HD finish</span></button>
              </div>
              <label className={`ai-frame-toggle ${!engine?.imageConfigured ? 'unavailable' : ''}`} title={engine?.imageConfigured ? 'Generate original keyframes with local ComfyUI' : 'Install local ComfyUI (images & video) in AI provider setup to enable original image generation'}>
                <input type="checkbox" checked={useAiImages} disabled={!engine?.imageConfigured} onChange={(event) => setUseAiImages(event.target.checked)} />
                <span><strong>Generate AI images</strong><small>{engine?.imageConfigured ? 'ComfyUI keyframes · local' : 'ComfyUI not installed'}</small></span>
              </label>
            </div>
            <label>Picture content<select value={videoMode} onChange={(event) => setVideoMode(event.target.value)}><option value="local">{useAiImages ? 'AI keyframes + local cinematic motion' : 'Original motion-design video · local'}</option><option value="ai-video" disabled={!engine?.videoConfigured}>AI-generated video · ComfyUI{engine?.videoConfigured ? '' : ' · not installed'}</option></select></label>
            {videoMode === 'ai-video' && <label>Local video model
              <select value={videoModel} onChange={(event) => setVideoModel(event.target.value)}>
                <option value="auto" disabled={!engine?.savedVideoWorkflow}>Automatic · saved workflow</option>
                {Object.entries(engine?.localVideoModels || {}).map(([id, model]) => <option key={id} value={id} disabled={!model.installed}>{model.label}{model.installed ? '' : ' · not installed'}</option>)}
              </select>
              <small>{videoModel === 'ltx25' ? 'Experimental · 22B audio-video with a Gemma-4 12B encoder. Lightricks states a 32 GB VRAM minimum, so expect heavy CPU offload and slow renders on 16 GB. Needs the ComfyUI-LTXVideo node pack and a video_ltx2_5_i2v template export (API format) saved as the video workflow.' : videoModel === 'wan22' ? 'NVIDIA CUDA · 20 draft or 30 cinema steps. Start with a short draft.' : videoModel === 'ltx13b' ? 'Distilled FP8 storage with FP32 compute and fixed 8-step sampling.' : videoModel === 'ltx2b' ? '8 draft or 20 cinema steps. Native generation is lower-resolution than the mastered output; Cinema is a Full HD finish, not native 1080p generation.' : 'Uses your saved ComfyUI workflow.'}</small>
            </label>}
            <p className="picture-engine-note">{videoMode === 'ai-video' ? `${videoModel === 'auto' ? 'Your saved ComfyUI workflow' : engine?.localVideoModels?.[videoModel]?.label || 'LTX'} generates new video clips for the approved shots on your own hardware; Content Engine masters them into the final film.` : useAiImages ? 'Local ComfyUI creates original frames, then the local engine animates and masters them.' : 'The local engine creates original motion-design plates, animation, sound, captions, and the final film without external services.'}</p>
            {videoMode === 'ai-video' && <div className="provider-options">
              <label className="audience-field">Character, product and visual continuity<textarea value={continuityBible} onChange={(event) => setContinuityBible(event.target.value)} maxLength={4000} rows={3} placeholder="Lock the subject’s appearance, wardrobe, product details, lighting and production design…" /></label>
              {wanMovie ? <>
                  <div className="provider-estimate"><strong>Continuous action · 24 fps</strong><br />Describe events in order, one sentence per beat. Start a new line with <b>CUT:</b> to change scenes. Wan carries five frames of motion between segments. AI images set the opening frame of each scene.</div>
                  <label className="ai-frame-toggle"><input type="checkbox" checked={smoothPlayback} onChange={event => setSmoothPlayback(event.target.checked)} /><span><strong>Smooth playback · 60 fps</strong><small>Interpolate motion within each scene for preview and Autopilot. The original 24 fps master stays available. Adds processing time.</small></span></label>
                  {!!engine?.localWriters?.length && <label>Story and direction<select value={wanWriter} onChange={event => setWriterOverride(event.target.value)}>
                    <option value="">{engine.llmConfigured ? 'Configured local AI writer' : 'Follow my sentences in order'}</option>
                    {engine.localWriters.map(name => <option key={name} value={name}>Ollama · {name}{name === engine.preferredWriter ? ' · recommended' : ''}</option>)}
                  </select><small>Expands your premise into a story, recurring character details, locations and camera moves.</small></label>}
                  <label className="ai-frame-toggle"><input type="checkbox" checked={autoRetake} onChange={event => setAutoRetake(event.target.checked)} /><span><strong>Automatic quality check & retakes</strong>
                    <small>{engine?.visionModel ? `${engine.visionModel} reviews sampled frames for action and visual defects alongside motion checks.` : 'Motion checks only. No local vision reviewer detected.'} Up to one extra take per flagged shot. The higher-rated take continues the scene.</small>
                  </span></label>
                  {!autonomous && <label className="ai-frame-toggle"><input type="checkbox" checked={directMovie} onChange={event => setDirectMovie(event.target.checked)} /><span><strong>Render directly from prompt</strong><small>{directMovie ? 'Start rendering as soon as the plan is ready.' : 'Review the storyboard before rendering.'}</small></span></label>}
                </> : <>
                <div className="provider-estimate">LTX generates native moving frames on your DirectML hardware at 24 fps. Later shots use separate start/end keyframes for the previous shot’s final frame and persistent subject anchor, avoiding averaged-reference ghosts. Local service startup, automatic anchor capture, and stale-prompt recovery are automatic.</div>
                <label className="reference-strength-control">Reference strength <span>{referenceStrength}%</span><input id="reference-strength" type="range" min="0" max="100" step="1" value={referenceStrength} onChange={(event) => setReferenceStrength(Number(event.target.value))} /><small>Higher values preserve composition; lower values permit more motion and visual change. The 85% default balances both.</small></label>
                <label className="reference-strength-control">Persistent subject anchor <span>{subjectAnchorStrength}%</span><input id="subject-anchor-strength" type="range" min="0" max="100" step="1" value={subjectAnchorStrength} onChange={(event) => setSubjectAnchorStrength(Number(event.target.value))} /><small>At 0%, only the immediate reference is used. Otherwise, a separate ending keyframe guides the first generated shot or selected asset without blending two scenes together. Geometry still requires visual review.</small></label>
                <label>Persistent anchor asset<select id="subject-anchor-asset" value={subjectAnchorAsset} disabled={subjectAnchorStrength === 0} onChange={(event) => setSubjectAnchorAsset(event.target.value)}><option value="">Automatic · first generated shot</option>{availableAssets.filter((asset) => assetIds.includes(asset.id) && ['image', 'footage'].includes(asset.kind)).map((asset) => <option value={asset.id} key={asset.id}>{asset.name} · {asset.kind}</option>)}</select><small className="duration-helper">Choose from selected assets in Assets & brand system. Footage uses its first frame.</small></label>
                <label className="ai-frame-toggle"><input type="checkbox" checked={seamBlending} onChange={(event) => setSeamBlending(event.target.checked)} /><span><strong>Dissolve shot seams</strong><small>{seamBlending ? 'Six-frame dissolves can create double-exposure ghosts when subject geometry differs' : 'Off · clean cuts avoid dissolve ghosts; boundary and temporal motion are still screened'}</small></span></label>
                <label className="ai-frame-toggle"><input type="checkbox" checked={consistencyMode === 'high'} disabled={!engine?.imageConfigured} onChange={(event) => {
                  const high = event.target.checked;
                  setConsistencyMode(high ? 'high' : 'standard');
                  if (high) {
                    setUseAiImages(true);
                    if (subjectAnchorStrength < 55) setSubjectAnchorStrength(55);
                  }
                }} /><span><strong>High-consistency film mode</strong><small>{consistencyMode === 'high' ? 'Each keyframe refines the previous one so subject, wardrobe and location stay stable shot to shot. Slower; anchor strength raised to 55%.' : 'Off · each keyframe is generated independently'}</small></span></label>
                </>}
              <label className="ai-frame-toggle"><input type="checkbox" checked={providerFallback} onChange={(event) => setProviderFallback(event.target.checked)} /><span><strong>Allow local fallback</strong><small>{providerFallback ? 'Feasibility limits are disclosed in delivery metadata' : 'Off · stop on any generation failure'}</small></span></label>
            </div>}
            {error && <div className="error-banner"><CircleAlert size={17} />{error}</div>}
            <button className="generate-button" disabled={busy || running || queueRunning || (repeat && activeRun) || health === false || !Number.isSafeInteger(duration) || duration < 1} onClick={generate}>
              {busy || running || queueRunning ? <LoaderCircle className="spin" size={19} /> : <Sparkles size={19} />}
              {running ? 'Production in progress…' : busy ? 'Assembling your crew…' : queueRunning ? 'Another production is rendering…' : repeat ? (activeRun ? 'Autopilot active' : 'Start Autopilot') : autonomous ? 'Create autonomously' : wanMovie ? (directMovie ? 'Render movie' : 'Plan movie') : useAiImages || videoMode === 'ai-video' ? 'Generate AI production' : 'Generate production'}
              {!busy && !running && !queueRunning && <ArrowRight size={19} />}
            </button>
            <button className="secondary-button asset-library-toggle" onClick={() => setShowProviders((value) => !value)}><Sparkles size={15} /> {showProviders ? 'Hide AI provider setup' : 'AI provider setup'}</button>
            <button className="secondary-button asset-library-toggle" onClick={() => setShowAssets((value) => !value)}><Layers3 size={15} /> {showAssets ? 'Hide assets & brand system' : 'Assets & brand system'}</button>
            <div className="engine-note"><Bot size={14} /><span>{wanMovie && wanWriter ? `${wanWriter} · story and direction → Wan 2.2 · video` : engine?.llmConfigured ? 'Local AI writing (Ollama) with private local rendering.' : 'Local creative engine active. Install local writing (Ollama) in AI provider setup for neural writing.'}</span></div>
          </div>

          <ErrorBoundary key={project?.id || 'no-project'}>
          <div className={`production-card ${complete ? 'has-production' : ''}`}>
            {running ? (
              <div className="production-progress">
                <div className="processing-orbit"><LoaderCircle className="spin" size={34} /><Film size={22} /></div>
                <span className="live-label">{project.queueState === 'queued' ? 'QUEUED PRODUCTION' : 'LIVE PRODUCTION'}</span>
                <h2>{progress?.message || 'Calling action…'}</h2>
                <p>{project.queueState === 'queued' ? 'Your checkpoints and brief are saved. This production will start as soon as a render slot is available.' : 'Your five-agent crew is building and mastering every layer of this production.'}</p>
                <div className="production-progress-number">{Math.floor(progress?.percent || 0)}<span>%</span></div>
                <div className="progress-track"><span style={{ width: `${progress?.percent || 1}%` }} /></div>
                <div className="progress-stage-labels"><span>DEVELOP</span><span>DIRECT</span><span>RENDER</span><span>MASTER</span></div>
                {progress?.currentShot && <div className="shot-progress"><Camera size={15} /> Shot {progress.currentShot} of {progress.shotCount}</div>}
                <ShotStrip project={project} />
                <div className="job-timing"><Clock3 size={13} /> Elapsed {formatElapsed(elapsedSeconds)}{etaSeconds ? ` · about ${formatElapsed(etaSeconds)} remaining (estimate)` : ''}</div>
                <button className="secondary-button job-control" disabled={busy} onClick={() => controlJob('cancel')}><Square size={14} /> Cancel and preserve checkpoints</button>
              </div>
            ) : complete ? (
              <div className="production-result">
                <div className="result-kicker"><span><Check size={14} /></span> MASTER READY <small>{project.media?.durationSeconds}s · 24 FPS REVIEW MASTER{project.smoothUrl ? ' · 60 FPS INTERPOLATION AVAILABLE' : ''} · H.264</small></div>
                {(() => {
                  const mode = project.media?.videoGenerationMode;
                  const keyframeWarnings = project.media?.aiKeyframeWarnings || [];
                  const videoWarnings = project.media?.aiVideoWarnings || [];
                  const isRealAiVideo = mode === 'ComfyUI AI video' || mode === 'Runway AI video';
                  const isPureFallback = mode === 'Local animated keyframes';
                  if (!isRealAiVideo && (isPureFallback || keyframeWarnings.length || videoWarnings.length)) {
                    return (
                      <div className="generation-mode-warning" role="alert">
                        <strong>
                          {isPureFallback
                            ? 'This production used procedural fallback plates, not real scene-matched AI imagery.'
                            : 'Some shots fell back to procedural placeholder content instead of real AI imagery.'}
                        </strong>
                        <small>
                          {isPureFallback
                            ? 'The local motion-design engine generated abstract plates instead of images/video matching your prompt. Configure ComfyUI (images+video) in AI provider setup, then regenerate for real scene-matched content.'
                            : 'Real AI generation failed for one or more shots and fell back to abstract placeholder plates. See the details below, fix the reported cause, then regenerate these shots.'}
                          {keyframeWarnings.length > 0 ? ` Keyframe issues: ${keyframeWarnings.length} shot(s) — ${keyframeWarnings.slice(0, 3).join('; ')}` : ''}
                          {videoWarnings.length > 0 ? ` Video issues: ${videoWarnings.length} shot(s) — ${videoWarnings.slice(0, 3).join('; ')}` : ''}
                        </small>
                      </div>
                    );
                  }
                  return null;
                })()}
                <div className={`master-frame ratio-${(project.spec.aspectRatio || aspectRatio).replace(':', '-').replace('.', '-')}`}>
                  <video src={project.videoUrl} poster={project.posterUrl} controls playsInline preload="metadata" />
                </div>
                <div className="master-title"><div><small>{production.formatLabel}</small><h2>{production.title}</h2></div><span>{project.spec.aspectRatio}</span></div>
                {production.autonomy && <div className="autonomous-brief"><span><WandSparkles size={15} /> AUTONOMOUS ORIGINAL · {production.autonomy.source}</span><p>{production.autonomy.concept.prompt}</p><small>{production.autonomy.creativeDirection ? `Your direction: ${production.autonomy.creativeDirection}` : 'Created from a blank canvas.'} The concept is frozen for retries. Human review is still required before release.</small><a href={`/api/content-projects/${project.id}/autonomous-brief`}><FileJson size={13} /> Download creative brief</a></div>}
                {project.media?.continuity && <div className="continuity-review"><strong>Continuity screening: {project.media.continuity.status === 'pass' ? 'No boundary or temporal issues flagged' : project.media.continuity.status === 'review' ? `${project.media.continuity.reviewBoundaries} ${project.media.continuity.reviewBoundaries === 1 ? 'boundary' : 'boundaries'} · ${project.media.continuity.temporalReviewShots} ${project.media.continuity.temporalReviewShots === 1 ? 'shot' : 'shots'} · ${project.media.continuity.temporalReviewBoundaries} motion ${project.media.continuity.temporalReviewBoundaries === 1 ? 'transition' : 'transitions'} need review` : 'No motion to screen'}</strong>{project.media.continuity.seamBlending ? 'Six-frame seam dissolves applied. ' : 'Direct cuts preserved. '}{project.media.continuity.disclaimer} <a href={`/api/content-projects/${project.id}/continuity`}>Download continuity report</a></div>}
                {!!project.media?.continuityWarnings?.length && <div className="generation-mode-warning" role="alert"><strong>Editorial review required before release</strong>{project.media.continuityWarnings.map((warning, index) => <small key={index}>{warning}</small>)}</div>}
                {project.media?.frameTiming && <p className="picture-engine-note">
                  {project.media.frameTiming.verifiedFrames} frame timestamps verified at 24 fps · {project.media.frameTiming.repaired} frames smoothed
                </p>}
                {!!project.media?.qualityReviews?.length && <details className="take-reviews">
                  <summary>Automatic review · {project.media.qualityReviews.filter(item => item.takes.length > 1).length} retakes · {project.media.qualityReviews.filter(item => item.status === 'review').length} to inspect</summary>
                  {project.media.qualityReviews.map(item => <div key={item.shot}>
                    <strong>Shot {item.shot} · {item.model || 'Motion checks'} · {item.status === 'review' ? 'Inspect' : 'Passed'}</strong>
                    {item.takes.map(take => <p key={take.take}>
                      Take {take.take}{take.take === item.selectedTake ? ' (used)' : ''} · {take.flags.join(', ') || 'No issues flagged'}
                      {take.vision?.actionScore != null && ` · Action ${take.vision.actionScore}/10 · Physics ${take.vision.physicsScore}/10`}
                      {take.vision?.observation && ` — ${take.vision.observation}`}
                    </p>)}
                    {item.retryError && <p>Alternate take failed. Kept the original.</p>}
                    {item.comparison && <p>Side-by-side review: {item.comparison.observation}</p>}
                  </div>)}
                </details>}
                <div className="master-actions">
                  {project.smoothUrl && <a className="secondary-button" href={project.smoothUrl} target="_blank" rel="noreferrer"><Play size={17} /> Preview interpolated 60 fps</a>}
                  {project.smoothUrl && <a className="secondary-button" href={`/api/content-projects/${project.id}/smooth-download`}><Download size={17} /> Download 60 fps</a>}
                  <a className={project.smoothUrl ? 'secondary-button' : 'primary-button'} href={project.downloadUrl}><Download size={17} /> {project.smoothUrl ? '24 fps master' : 'Download film'}</a>
                </div>
              </div>
            ) : project?.status === 'awaiting-approval' ? (
              <div className="review-state"><span className="live-label">STORYBOARD READY</span><h2>{production.title}</h2><p>Review every shot below. No video generation starts until you approve the plan.</p><button className="primary-button" disabled={busy} onClick={() => submitRevision('approve')}><Check size={17} /> Approve & render</button></div>
            ) : project?.status === 'failed' || project?.status === 'cancelled' ? (
              <div className="failed-state"><CircleAlert size={34} /><h2>{project.status === 'cancelled' ? 'Production cancelled' : 'Production stopped'}</h2><p>{project.error || 'Completed frames, clips, and provider task checkpoints have been preserved.'}</p>
                {!!renderedShotCount && totalShotCount > 0 && <p className="preserved-note">{renderedShotCount} of {totalShotCount} shots rendered and preserved.</p>}
                <ShotStrip project={project} />
                <button className="primary-button" disabled={busy} onClick={() => controlJob('retry')}><RotateCcw size={16} /> Resume production</button>
                <button className="secondary-button" disabled={busy || !selectedShots.length} onClick={() => submitRevision('regenerate')}><WandSparkles size={16} /> Retry failed shots</button>
                {!selectedShots.length && <p className="duration-helper failed-hint">Select shots below to retry only the shots you choose.</p>}
                <div className="render-log-tools">
                  <button className="secondary-button" onClick={openRenderLog}><FileText size={14} /> {showRenderLog ? 'Hide render log' : 'View render log'}</button>
                  <a className="secondary-button" href={`/api/content-projects/${project.id}/render.log`} download><Download size={14} /> Download render log</a>
                </div>
                {showRenderLog && <pre className="render-log">{renderLog ?? 'Loading render log…'}</pre>}
                <button className="secondary-button" onClick={() => setProject(null)}>Return to the brief</button>
              </div>
            ) : (
              <div className="empty-production">
                <div className="cinema-placeholder">
                  <div className="placeholder-orb" /><div className="placeholder-ring" /><div className="placeholder-grid" />
                  <span className="placeholder-label"><Play size={13} fill="currentColor" /> YOUR MASTER PREVIEW</span>
                  <div className="placeholder-title"><small>A CONTENT ENGINE ORIGINAL</small><strong>Every frame<br />starts here.</strong><span>FIVE AGENTS · ONE VISION</span></div>
                </div>
                <div className="delivery-chips"><span><Film size={13} /> Full HD film</span><span><Music2 size={13} /> Original score</span><span><Captions size={13} /> Captions</span></div>
              </div>
            )}
          </div>
          </ErrorBoundary>
        </section>

        {showProviders && <ProviderStudio onSaved={setEngine} />}
        {showAssets && <AssetBrandStudio brandKitId={brandKitId} setBrandKitId={setBrandKitId} assetIds={assetIds} setAssetIds={setAssetIds} onAssetsChange={setAvailableAssets} />}

        <section className="agents-section">
          <div className="section-heading"><div><Layers3 size={18} /><h2>Your production team</h2></div><span>{running ? 'Working live' : 'Five specialists · sequential handoffs'}</span></div>
          <div className="agent-grid">
            {agents.map((agent, index) => {
              const state = progress?.agents?.[index];
              const Icon = AGENT_ICONS[index];
              const status = state?.status || 'idle';
              return <article className={`agent-card ${status}`} key={agent.id}>
                <div className="agent-top"><span className="agent-icon"><Icon size={19} /></span><span className="agent-number">0{index + 1}</span>{status === 'running' ? <LoaderCircle className="spin" size={15} /> : status === 'completed' ? <Check size={15} /> : <span className="agent-idle-dot" />}</div>
                <h3>{agent.name}</h3><p>{agent.role}</p>
                <small>{status === 'completed' ? `${state.source} · ${state.elapsedSeconds}s` : status === 'running' ? 'Creating…' : running ? 'Waiting for handoff' : 'Ready'}</small>
              </article>;
            })}
          </div>
        </section>

        {(complete || failedState || project?.status === 'awaiting-approval') && draftPackage && <section className="delivery-section">
          <div className="delivery-header"><div><span className="step-number">02</span><h2>{complete ? 'Revise production' : failedState ? 'Retry production' : 'Approve storyboard'}</h2></div><span>{production.generationMode}</span></div>
          <div className="delivery-tabs" role="tablist">
            {[['shots', 'Shot direction', Camera], ...(complete ? [['review', 'Shot review', Check]] : []), ['script', 'Screenplay', PenLine], ['post', 'Post copy', Copy], ['sound', 'Sound', Music2], ...(complete ? [['delivery', 'Studio delivery', Download]] : [])].map(([id, label, Icon]) => <button role="tab" aria-selected={tab === id} className={tab === id ? 'active' : ''} key={id} onClick={() => setTab(id)}><Icon size={15} />{label}</button>)}
          </div>
          <ErrorBoundary key={tab}>
          <div className="delivery-content">
            {tab === 'review' && complete && <ShotReviewTheater project={project} onProjectChange={setProject} onError={setError} onSelectForRetake={(number) => {
              setSelectedShots((current) => current.includes(number) ? current : [...current, number]);
              setTab('shots');
            }} />}
            {tab === 'shots' && <div className="shot-list editable-shots">{draftPackage.shots.map((shot, index) => {
              const wan = project.spec.videoModel === 'wan22' && project.spec.videoProvider === 'comfy' && project.spec.videoMode === 'ai-video';
              const linked = wan && index > 0 && !shot.reference_asset && shot.continuity_mode?.startsWith('previous');
              const field = name => ({ value: shot[name] || '', onChange: event => updateShot(index, name, event.target.value) });
              return <article className="shot-row" key={shot.number}>
                <div className="shot-edit-index">
                  {(complete || failedState) && <input type="checkbox" aria-label={`Select shot ${shot.number}`} checked={selectedShots.includes(shot.number)} onChange={() => setSelectedShots(current => current.includes(shot.number) ? current.filter(item => item !== shot.number) : [...current, shot.number])} />}
                  <span className="shot-number">{String(shot.number).padStart(2, '0')}</span>
                  <button title="Move shot earlier" disabled={index === 0} onClick={() => moveShot(index, -1)}>↑</button>
                  <button title="Move shot later" disabled={index === draftPackage.shots.length - 1} onClick={() => moveShot(index, 1)}>↓</button>
                </div>
                <div className="shot-editor-fields">
                  <div className="shot-meta">{shot.duration}s · {wan ? linked ? 'Continue motion' : 'New angle or scene' : 'Edit the approved direction or select this shot for regeneration'}</div>
                  <label>Headline<input {...field('headline')} /></label>
                  <label>Voiceover<textarea rows={2} {...field('voiceover')} /></label>
                  <label>Visual direction<textarea rows={3} {...field('visual_prompt')} /></label>
                  <div className="shot-editor-grid">
                    <label>Shot size<select disabled={linked} {...field('shot_size')}>{['wide establishing', 'full', 'medium', 'close-up', 'extreme close-up', 'aerial'].map(value => <option key={value}>{value}</option>)}</select></label>
                    <label>Camera angle<select disabled={linked} {...field('camera_angle')}>{['eye-level', 'low-angle', 'high-angle', 'overhead top-down', 'three-quarter front', 'three-quarter rear'].map(value => <option key={value}>{value}</option>)}</select></label>
                    <label>Subject placement<select disabled={linked} {...field('subject_placement')}>{['centered', 'left third', 'right third', 'lower-right quadrant', 'full-frame detail'].map(value => <option key={value}>{value}</option>)}</select></label>
                    <label>Screen direction<select {...field('screen_direction')}>{['left-to-right', 'right-to-left', 'toward camera', 'away from camera', 'static / no travel'].map(value => <option key={value}>{value}</option>)}</select></label>
                    <label>Camera movement<input {...field('camera')} /></label>
                    <label>Action / motion<input {...field('motion')} /></label>
                    <label>Generation seed<input type="number" min="0" max="4294967295" step="1" value={shot.seed ?? index + 1} onChange={event => updateShot(index, 'seed', Number(event.target.value))} /></label>
                    <label>Continuity mode<select {...field('continuity_mode')} disabled={wan && (index === 0 || Boolean(shot.reference_asset))} value={wan ? linked ? 'previous-only' : 'text-only' : shot.continuity_mode || 'previous-and-anchor'}>
                      {!wan && <option value="previous-and-anchor">Previous frame + persistent anchor</option>}
                      <option value="previous-only">{wan ? 'Continue previous motion' : 'Previous frame only'}</option>
                      {!wan && <option value="anchor-only">Persistent anchor only</option>}
                      <option value="text-only">{wan ? 'Start new scene' : 'Text only · no automatic reference'}</option>
                    </select></label>
                  </div>
                  <p className="duration-helper">{wan ? 'A continuation inherits framing and movement. Choose a new scene for a different angle. An uploaded reference starts a fresh shot.' : 'These choices become an explicit camera contract and are hashed into the provider record. Supplied references and AI keyframes take precedence.'}</p>
                  <label>Reference image or footage<select {...field('reference_asset')}><option value="">No supplied reference</option>{(project.spec.assetProvenance || []).filter(asset => ['image', 'footage'].includes(asset.kind)).map(asset => <option value={asset.id} key={asset.id}>{asset.name} · {asset.kind}</option>)}</select></label>
                </div>
              </article>;
            })}<div className="revision-actions">{complete ? <button className="primary-button" disabled={busy || !selectedShots.length} onClick={() => submitRevision('regenerate')}><WandSparkles size={16} /> Regenerate {selectedShots.length || ''} selected shot{selectedShots.length === 1 ? '' : 's'}</button> : failedState ? <button className="primary-button" disabled={busy || !selectedShots.length} onClick={() => submitRevision('regenerate')}><RotateCcw size={16} /> Retry {selectedShots.length || ''} selected shot{selectedShots.length === 1 ? '' : 's'}</button> : <button className="primary-button" disabled={busy} onClick={() => submitRevision('approve')}><Check size={16} /> Approve & render</button>}</div></div>}
            {tab === 'script' && <div className="script-view"><div><small>LOGLINE</small><p>{production.logline}</p></div>{(production.shots || []).map((shot) => <div className="script-scene" key={shot.number}><small>SCENE {shot.number} · {shot.supporting_text}</small><h3>{shot.headline}</h3><p>{shot.voiceover}</p></div>)}<a className="text-download" href={`/api/content-projects/${project.id}/screenplay`}><Download size={14} /> Download screenplay</a></div>}
            {tab === 'post' && <div className="post-copy-view"><div className="post-copy-actions"><span>Ready for your channel</span><button className="secondary-button" onClick={copyPost}>{copied ? <Check size={15} /> : <Copy size={15} />}{copied ? 'Copied' : 'Copy post'}</button></div><p>{production.script?.caption}</p><strong>{production.script?.cta}</strong><div className="hashtags">{(production.script?.hashtags || []).map((tag) => <span key={tag}>{tag}</span>)}</div></div>}
            {tab === 'sound' && <AudioStudio production={production} project={project} engine={engine} settings={audioSettings} setSettings={updateAudioSettings} uploadAudio={uploadAudio} remixAudio={remixAudio} busy={busy} complete={complete} rightsConfirmed={audioRightsConfirmed} setRightsConfirmed={setAudioRightsConfirmed} />}
            {tab === 'delivery' && complete && <DeliveryStudio project={project} setProject={setProject} onOpenReview={() => setTab('review')} />}
          </div>
          </ErrorBoundary>
          {versions.length > 0 && <div className="version-history"><span>VERSION HISTORY</span>{versions.map((version) => <button key={version.id} onClick={() => restoreVersion(version.id)}>{version.reason}<small>{new Date(version.createdAt).toLocaleString()} · Restore</small></button>)}</div>}
          {complete && <div className="asset-downloads"><span>DELIVERY FILES</span><a href={project.packageUrl}><FileJson size={14} /> Production JSON</a><a href={project.captionsUrl}><Captions size={14} /> SRT captions</a>{project.media?.continuityReportName && <a href={`/api/content-projects/${project.id}/continuity`}><FileJson size={14} /> Continuity report</a>}<a href={`/api/content-projects/${project.id}/manifest`}><Layers3 size={14} /> Content Machine manifest</a></div>}
        </section>}

        <section className="library-section productions-library">
          <div className="section-heading"><div><Film size={18} /><h2>Recent productions</h2></div><span>{projects.length} {projects.length === 1 ? 'production' : 'productions'}</span></div>
          {projects.length ? <div className="production-list">{projects.slice(0, 8).map((item) => <div className="production-row" key={item.id}>
            <button className="production-open" onClick={() => openProject(item)}>
              <span className="production-thumb" style={item.posterUrl ? { backgroundImage: `url(${item.posterUrl})` } : undefined}><Film size={18} /></span>
              <span className="production-info"><strong>{item.package?.title || item.spec.prompt || (item.spec.autonomous ? 'Autonomous original · developing concept' : 'Untitled production')}</strong><small>{item.spec.contentType.replace('-', ' ')} · {item.spec.aspectRatio} · {item.spec.duration}s · {item.spec.style}</small></span>
              <span className={`job-status ${item.status}`}>{item.status === 'running' ? <LoaderCircle className="spin" size={12} /> : item.status === 'completed' ? <Check size={12} /> : <CircleAlert size={12} />}{item.status}</span>
              <span className="job-time"><Clock3 size={13} />{timeAgo(item.createdAt)}</span><ChevronRight size={17} />
            </button>
            <button className="icon-button delete-project" aria-label="Delete production" disabled={item.status === 'running'} onClick={() => deleteProject(item)}><Trash2 size={14} /></button>
          </div>)}</div> : <div className="empty-library"><Film size={22} /><span>Your generated productions will appear here.</span></div>}
        </section>
      </main>
      <footer><span>Content Engine · Standalone cinematic studio</span><span>5 agents · Original sound · Local mastering</span></footer>
    </div>
  );
}
