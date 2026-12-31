export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 ** 4) return `${(value / 1024 ** 4).toFixed(2)} TB`;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(value >= 10 * 1024 ** 3 ? 1 : 2)} GB`;
  if (value >= 1024 ** 2) return `${Math.round(value / 1024 ** 2)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${value} B`;
}

export function formatDuration(seconds) {
  const total = Math.max(0, Number(seconds) || 0);
  if (total < 60) return `${total.toFixed(total % 1 ? 1 : 0)} s`;
  const minutes = Math.floor(total / 60);
  const rest = Math.round(total % 60);
  return `${minutes} min ${String(rest).padStart(2, '0')} s`;
}

export function formatWhen(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function formatClock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export const STATUS_LABELS = {
  planned: 'Planned', generating: 'Rendering', done: 'Complete', failed: 'Failed',
};

export const STAGE_LABELS = {
  starting: 'Starting job', shots: 'Rendering shots', 'shot:keyframe': 'Generating keyframes',
  'shot:shot': 'Rendering LTX-2.5 shots', music: 'Composing original score', narration: 'Synthesizing narration',
  assembly: 'Assembling the edit', mix: 'Mixing audio', delivery: 'Encoding web + ProRes masters', done: 'Complete',
  'writer:load': 'Loading script writer model', 'writer:plot': 'Breaking the story', 'writer:cast': 'Designing characters', 'writer:world': 'Building the world',
  'writer:outline': 'Outlining scenes', 'writer:write': 'Writing scenes', 'writer:critic': 'Critiquing and rewriting',
  'writer:continuity': 'Checking continuity', 'writer:format': 'Formatting screenplay', 'writer:done': 'Screenplay ready',
  python: 'Preparing Python runtime', rocm: 'Installing ROCm PyTorch', torch: 'Installing CUDA PyTorch', requirements: 'Installing Python dependencies',
  engine: 'Preparing the hidden engine', verify: 'Verifying ROCm GPU', downloading: 'Downloading', verifying: 'Verifying files',
};
