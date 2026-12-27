import { useEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, CircleAlert, GitCompare, Pause, Play, RotateCcw, WandSparkles } from 'lucide-react';

const DEFECTS = ['identity', 'anatomy', 'action', 'physics', 'geometry', 'framing', 'flicker', 'other'];

function TakeScore({ take, label }) {
  if (!take) return null;
  return <div className="take-score">
    <strong>{label} · Take {take.take}</strong>
    <span>Seed {take.seed}{take.vision?.actionScore != null ? ` · Action ${take.vision.actionScore}/10 · Physics ${take.vision.physicsScore}/10` : ''}</span>
    <small>{take.flags?.length ? take.flags.join(', ') : 'No automatic issues flagged'}{take.vision?.observation ? ` — ${take.vision.observation}` : ''}</small>
  </div>;
}

export default function ShotReviewTheater({ project, onProjectChange, onError, onSelectForRetake }) {
  const shots = project.package?.shots || [];
  const [selectedShot, setSelectedShot] = useState(1);
  const [picture, setPicture] = useState('branded');
  const [note, setNote] = useState('');
  const [defectTags, setDefectTags] = useState([]);
  const [compareTake, setCompareTake] = useState(null);
  const [compareMode, setCompareMode] = useState(false);
  const [busy, setBusy] = useState(false);
  const singleVideo = useRef(null);
  const leftTakeVideo = useRef(null);
  const rightTakeVideo = useRef(null);
  const [time, setTime] = useState(0);

  const shot = shots[selectedShot - 1];
  const review = project.shotReviews?.[selectedShot] || { status: 'unreviewed', note: '', defectTags: [] };
  const status = review.status || 'unreviewed';
  const quality = project.media?.qualityReviews?.find((item) => item.shot === selectedShot);
  const takes = quality?.takes || [];
  const selectedTake = takes.find((take) => take.take === quality?.selectedTake) || takes[0];
  const comparison = takes.find((take) => take.take === compareTake);
  const summary = project.reviewSummary || { total: shots.length, accepted: 0, rejected: 0, unreviewed: shots.length, ready: false };

  useEffect(() => {
    if (selectedShot > shots.length) setSelectedShot(1);
  }, [shots.length, selectedShot]);

  useEffect(() => {
    const current = project.shotReviews?.[selectedShot] || {};
    setNote(current.note || '');
    setDefectTags(current.defectTags || []);
    setCompareMode(false);
    setTime(0);
    const currentQuality = project.media?.qualityReviews?.find((item) => item.shot === selectedShot);
    const alternate = currentQuality?.takes?.find((take) => take.take !== currentQuality.selectedTake);
    setCompareTake(alternate?.take || currentQuality?.selectedTake || null);
  }, [project.id, project.updatedAt, selectedShot]);

  function takeUrl(take) {
    const base = `shot-${String(selectedShot).padStart(2, '0')}-take-${take}`;
    return `/api/content-projects/${project.id}/takes/${base}.mp4`;
  }

  function stepFrames(video, count) {
    if (!video) return;
    video.pause();
    video.currentTime = Math.max(0, Math.min(Number.isFinite(video.duration) ? video.duration : Infinity, video.currentTime + count / 24));
  }

  function compareSteps(count) {
    for (const video of [leftTakeVideo.current, rightTakeVideo.current]) stepFrames(video, count);
  }

  async function toggleComparePlayback() {
    const videos = [leftTakeVideo.current, rightTakeVideo.current].filter(Boolean);
    if (!videos.length) return;
    if (leftTakeVideo.current?.paused) await Promise.all(videos.map((video) => video.play()));
    else videos.forEach((video) => video.pause());
  }

  async function saveReview(nextStatus = status) {
    if (busy) return;
    setBusy(true);
    onError('');
    try {
      const response = await fetch(`/api/content-projects/${project.id}/shots/${selectedShot}/review`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: nextStatus, note, defectTags }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Shot review could not be saved.');
      onProjectChange(data);
      if (nextStatus === 'rejected') onSelectForRetake(selectedShot);
    } catch (caught) {
      onError(caught.message);
    } finally {
      setBusy(false);
    }
  }

  async function selectTake() {
    if (busy || !comparison || comparison.take === quality.selectedTake) return;
    setBusy(true);
    onError('');
    try {
      const response = await fetch(`/api/content-projects/${project.id}/shots/${selectedShot}/takes/${comparison.take}/select`, { method: 'POST' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'This take could not be selected.');
      onProjectChange(data);
    } catch (caught) {
      onError(caught.message);
    } finally {
      setBusy(false);
    }
  }

  if (!shot) return <div className="review-theater-empty">No completed shots are available for review.</div>;
  const clip = picture === 'clean' ? `clips/clean/shot-${String(selectedShot).padStart(2, '0')}.mp4` : `clips/shot-${String(selectedShot).padStart(2, '0')}.mp4`;
  const clipUrl = `/api/content-projects/${project.id}/${clip}`;

  return <div className="review-theater">
    <div className="review-theater-header">
      <div><small>COMPLETED-SHOT REVIEW</small><h3>Watch, compare, and accept every shot</h3><p>Acceptance is bound to the exact branded and clean clips. Regeneration or a take change resets affected shots to unreviewed.</p></div>
      <div className={`review-readiness ${summary.ready ? 'ready' : ''}`}><strong>{summary.accepted} / {summary.total}</strong><span>{summary.ready ? 'Picture review complete' : `${summary.unreviewed} unreviewed · ${summary.rejected} rejected`}</span></div>
    </div>

    <div className="review-shot-nav" aria-label="Shots to review">
      {shots.map((item) => {
        const state = project.shotReviews?.[item.number]?.status || 'unreviewed';
        return <button key={item.number} className={`${state} ${item.number === selectedShot ? 'selected' : ''}`} onClick={() => setSelectedShot(item.number)}>
          <span>{String(item.number).padStart(2, '0')}</span><small>{state === 'accepted' ? 'Accepted' : state === 'rejected' ? 'Rejected' : 'Review'}</small>
        </button>;
      })}
    </div>

    <div className="review-shot-heading">
      <div><small>SHOT {String(selectedShot).padStart(2, '0')} · {shot.duration}s</small><h3>{shot.headline || 'Untitled shot'}</h3></div>
      <div className="review-picture-toggle">
        <button className={picture === 'branded' ? 'selected' : ''} onClick={() => setPicture('branded')}>Branded</button>
        <button className={picture === 'clean' ? 'selected' : ''} onClick={() => setPicture('clean')}>Clean</button>
        {takes.length > 1 && <button className={compareMode ? 'selected' : ''} onClick={() => setCompareMode((value) => !value)}><GitCompare size={14} /> A/B takes</button>}
      </div>
    </div>

    {!compareMode ? <div className="review-player">
      <video key={`${project.id}-${selectedShot}-${picture}-${project.updatedAt}`} ref={singleVideo} src={clipUrl} controls playsInline preload="metadata" onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)} />
      <div className="frame-controls">
        <button className="secondary-button" onClick={() => stepFrames(singleVideo.current, -1)}><ChevronLeft size={15} /> Previous frame</button>
        <button className="secondary-button" onClick={() => singleVideo.current?.paused ? singleVideo.current.play() : singleVideo.current?.pause()}>{singleVideo.current?.paused === false ? <Pause size={15} /> : <Play size={15} />} Play / pause</button>
        <button className="secondary-button" onClick={() => stepFrames(singleVideo.current, 1)}>Next frame <ChevronRight size={15} /></button>
        <span>{time.toFixed(3)}s · 24 fps steps</span>
      </div>
    </div> : <div className="take-compare-workspace">
      <div className="take-compare-controls">
        <label>Compare against<select value={compareTake || ''} onChange={(event) => setCompareTake(Number(event.target.value))}>{takes.map((take) => <option value={take.take} key={take.take}>Take {take.take}{take.take === quality.selectedTake ? ' · currently used' : ''}</option>)}</select></label>
        <button className="secondary-button" onClick={toggleComparePlayback}><Play size={15} /> Play / pause both</button>
        <button className="secondary-button" onClick={() => compareSteps(-1)}><ChevronLeft size={15} /> Both −1 frame</button>
        <button className="secondary-button" onClick={() => { for (const video of [leftTakeVideo.current, rightTakeVideo.current]) if (video) video.currentTime = 0; }}><RotateCcw size={15} /> Rewind both</button>
        <button className="secondary-button" onClick={() => compareSteps(1)}>Both +1 frame <ChevronRight size={15} /></button>
      </div>
      <div className="take-compare-grid">
        <div><small>CURRENT SELECTION · TAKE {selectedTake?.take}</small><video key={`left-${selectedTake?.take}-${project.updatedAt}`} ref={leftTakeVideo} src={selectedTake ? takeUrl(selectedTake.take) : undefined} controls muted playsInline preload="metadata" /></div>
        <div><small>CANDIDATE · TAKE {comparison?.take}</small><video key={`right-${comparison?.take}`} ref={rightTakeVideo} src={comparison ? takeUrl(comparison.take) : undefined} controls muted playsInline preload="metadata" /></div>
      </div>
      <div className="take-compare-grid take-scores">
        <TakeScore take={selectedTake} label="Current" />
        <TakeScore take={comparison} label="Candidate" />
      </div>
      {comparison && comparison.take !== quality.selectedTake && <button className="primary-button" disabled={busy || project.status === 'running'} onClick={selectTake}><WandSparkles size={16} /> Use take {comparison.take} and remaster dependencies</button>}
      {quality.comparison?.observation && <p className="duration-helper">Automatic comparison: {quality.comparison.observation} Automatic scores support review; they are not creative approval.</p>}
    </div>}

    <div className="shot-review-decision">
      <div className="review-decision-row">
        <strong>Editorial decision <span className={`review-status ${status}`}>{status}</span></strong>
        <div>
          <button className="secondary-button review-accept" disabled={busy} onClick={() => saveReview('accepted')}><Check size={16} /> Accept shot</button>
          <button className="secondary-button review-reject" disabled={busy} onClick={() => saveReview('rejected')}><CircleAlert size={16} /> Reject for retake</button>
          <button className="secondary-button" disabled={busy || status === 'unreviewed'} onClick={() => saveReview('unreviewed')}>Mark unreviewed</button>
        </div>
      </div>
      <div className="review-note-grid">
        <label>Review note<textarea rows={2} value={note} maxLength={2000} onChange={(event) => setNote(event.target.value)} placeholder="What works, what fails, and what should change on a retake?" /></label>
        <fieldset><legend>Defect tags</legend><div className="defect-tags">{DEFECTS.map((tag) => <label key={tag}><input type="checkbox" checked={defectTags.includes(tag)} onChange={() => setDefectTags((current) => current.includes(tag) ? current.filter((item) => item !== tag) : [...current, tag])} /> {tag}</label>)}</div></fieldset>
      </div>
      <button className="secondary-button" disabled={busy} onClick={() => saveReview()}>Save note and review state</button>
      {status === 'rejected' && <p className="duration-helper">This shot is selected for retake below. Its picture must be regenerated, reviewed, and accepted before release.</p>}
    </div>
  </div>;
}
