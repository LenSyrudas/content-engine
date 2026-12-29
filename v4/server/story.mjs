// Film specification, prompt composition and the deterministic story/shot planner.
// The local LLM planner (llama.cpp + Qwen3.8) plugs in through planFilm({ llm }) and must return
// the same FilmSpec JSON; when no LLM is installed the deterministic planner below is used.

export const ASPECT_RATIOS = {
  '16:9': [1280, 704],
  '9:16': [704, 1280],
  '1:1': [768, 768],
  '4:5': [768, 960],
  '2.39:1': [1344, 576],
};

export const SHOT_MODES = ['t2v', 'i2v', 'flf2v', 'continuous'];
export const QUALITY_MODES = ['standard', 'dfr', 'dfr48'];
export const CONTINUITY_MODES = ['mixed', 'continuous', 'cuts'];

const DEFAULT_STYLE = 'Photorealistic cinematic live-action film, dramatic natural lighting, shallow depth of field, 35mm lens, fine film grain';
const BEAT_TEMPLATES = [
  'Establishing wide shot: {sentence}',
  'Wide shot continuing the action: {sentence}',
  'Medium shot: {sentence}',
  'Close-up detail shot: {sentence}',
  'Reverse-angle shot: {sentence}',
  'Final wide shot: {sentence}',
];
export const SENTENCE_SPLIT = /(?<=[.!?]["\u201d']?)\s+/;

const clampNumber = (value, min, max, fallback) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
};
const requiredText = (value, name) => {
  const text = String(value ?? '').trim();
  if (!text) throw new Error(`${name} is required.`);
  return text;
};

function normalizeNamed(items, label) {
  if (items === undefined || items === null) return [];
  if (!Array.isArray(items)) throw new Error(`${label} must be an array.`);
  return items.map((item, index) => {
    if (!item || typeof item !== 'object') throw new Error(`${label}[${index}] must be an object with name and description.`);
    return { name: requiredText(item.name, `${label}[${index}].name`), description: String(item.description ?? '').trim() };
  });
}

export function validateFilmSpec(input, defaults = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('A film specification object is required.');
  const aspectRatio = String(input.aspectRatio || defaults.aspectRatio || '16:9');
  if (!ASPECT_RATIOS[aspectRatio]) throw new Error(`Unsupported aspectRatio "${aspectRatio}". Use one of: ${Object.keys(ASPECT_RATIOS).join(', ')}.`);
  const [frameWidth, frameHeight] = ASPECT_RATIOS[aspectRatio];
  if (!Array.isArray(input.shots) || input.shots.length === 0) throw new Error('A film specification needs at least one shot.');
  if (input.shots.length > 60) throw new Error('A film specification can contain at most 60 shots.');
  const baseSeed = Math.trunc(clampNumber(input.seed ?? defaults.seed, -2147483648, 2147483647, 42));
  const seen = new Set();
  const shots = input.shots.map((raw, index) => {
    if (!raw || typeof raw !== 'object') throw new Error(`shots[${index}] must be an object.`);
    const id = String(raw.id || `shot-${String(index + 1).padStart(2, '0')}`).trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(id)) throw new Error(`shots[${index}].id must be 1-48 letters, digits, "_" or "-".`);
    if (seen.has(id)) throw new Error(`Duplicate shot id: ${id}.`);
    seen.add(id);
    const mode = String(raw.mode || 'i2v');
    if (!SHOT_MODES.includes(mode)) throw new Error(`Shot ${id} has unknown mode "${mode}". Use one of: ${SHOT_MODES.join(', ')}.`);
    if (mode === 'continuous' && index === 0) throw new Error('The first shot cannot use continuous mode.');
    const prompt = requiredText(raw.prompt, `shots[${index}].prompt`);
    const lastFramePrompt = String(raw.lastFramePrompt ?? '').trim();
    if (mode === 'flf2v' && !lastFramePrompt) throw new Error(`Shot ${id} uses flf2v and requires lastFramePrompt.`);
    const quality = String(raw.quality || defaults.quality || 'standard');
    if (!QUALITY_MODES.includes(quality)) throw new Error(`Shot ${id} has unknown quality "${quality}". Use one of: ${QUALITY_MODES.join(', ')}.`);
    if (quality !== 'standard' && (mode === 'flf2v' || (mode === 'continuous' && lastFramePrompt))) {
      throw new Error(`Shot ${id}: DFR quality (${quality}) is only supported for i2v shots and continuous shots without lastFramePrompt; first/last-frame shots use the standard graph.`);
    }
    const width = raw.width === undefined ? frameWidth : Number(raw.width);
    const height = raw.height === undefined ? frameHeight : Number(raw.height);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 256 || height < 256 || width > 2048 || height > 2048 || width % 32 !== 0 || height % 32 !== 0) {
      throw new Error(`Shot ${id} width/height must be multiples of 32 between 256 and 2048.`);
    }
    return {
      id, mode, prompt, quality,
      seconds: clampNumber(raw.seconds ?? 5, 1, 15, 5),
      width, height,
      seed: Math.trunc(clampNumber(raw.seed, -2147483648, 2147483647, baseSeed + index * 7919)),
      takes: Math.trunc(clampNumber(raw.takes, 1, 3, 1)),
      keyframePrompt: String(raw.firstFramePrompt ?? raw.keyframePrompt ?? '').trim(),
      lastFramePrompt,
      negativePrompt: String(raw.negativePrompt ?? '').trim(),
      dialogue: String(raw.dialogue ?? '').trim(),
      sfx: String(raw.sfx ?? '').trim(),
      ambience: String(raw.ambience ?? '').trim(),
      musicMood: String(raw.musicMood ?? '').trim(),
      firstFrameStrength: clampNumber(raw.firstFrameStrength, 0, 1, 0.7),
      firstGuideStrength: clampNumber(raw.firstGuideStrength, 0, 1, 0.7),
      lastGuideStrength: clampNumber(raw.lastGuideStrength, 0, 1, 0.7),
    };
  });
  const targetSeconds = clampNumber(input.targetSeconds ?? shots.reduce((sum, shot) => sum + shot.seconds, 0), 1, 900, shots.reduce((sum, shot) => sum + shot.seconds, 0));
  return {
    schema: 'content-engine/v4-film-spec',
    title: String(input.title || defaults.title || 'Untitled Film').trim(),
    style: String(input.style || defaults.style || DEFAULT_STYLE).trim(),
    aspectRatio,
    fps: shots.some((shot) => shot.quality === 'dfr48') ? 48 : 24,
    targetSeconds,
    seed: baseSeed,
    characters: normalizeNamed(input.characters, 'characters'),
    locations: normalizeNamed(input.locations, 'locations'),
    shots,
    narration: {
      voice: String(input.narration?.voice || 'marin'),
      text: String(input.narration?.text || '').trim(),
    },
  };
}

export function splitBeats(brief) {
  const text = String(brief ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return [];
  const sentences = text.split(SENTENCE_SPLIT).map((part) => part.trim()).filter(Boolean);
  return sentences.length ? sentences : [text];
}

function beatText(sentence, index) {
  return BEAT_TEMPLATES[index % BEAT_TEMPLATES.length].replace('{sentence}', sentence);
}

export function extractDialogue(text) {
  const matches = [...String(text || '').matchAll(/["\u201c]([^"\u201d]{2,240})["\u201d]/g)].map((match) => match[1].trim());
  return matches.join(' ');
}

export function composeKeyframePrompt({ beat, style, characters = [], location = null, index = 0 }) {
  const parts = [style, location ? `${location.name}: ${location.description}` : '', characters.map((c) => `${c.name}: ${c.description}`).join('. '), beat, 'Cinematic film still, single frame, natural lighting, no text, no watermark'];
  return parts.filter(Boolean).join('. ');
}

export function composeShotPrompt({ beat, style, dialogue = '', sfx = '', ambience = '', musicMood = '', characters = [] }) {
  const sound = [
    ambience || 'natural ambience of the location',
    sfx || 'subtle environmental effects synced to the action',
    dialogue ? `the character says "${dialogue}"` : 'no spoken dialogue',
    musicMood || 'restrained cinematic score',
  ].join('; ');
  const cast = characters.length ? ` Featuring: ${characters.map((c) => `${c.name} (${c.description})`).join('; ')}.` : '';
  return `${String(beat).trim().replace(/[.!?]+$/, '')}.${cast} ${style}. Smooth cinematic motion, natural physics. Audio: ${sound}.`;
}

export function buildPlannerPrompt({ brief, style, aspectRatio, targetSeconds, secondsPerShot, characters = [], locations = [] }) {
  return [
    'You are the writer-director for a short live-action film. Convert the brief into strict JSON only.',
    'Output schema: {"title","style","aspectRatio","targetSeconds","characters":[{"name","description"}],"locations":[{"name","description"}],"shots":[{"id","mode","seconds","prompt","keyframePrompt","lastFramePrompt","dialogue","sfx","ambience","musicMood","seed"}]}.',
    `Shots: 1-15 seconds each, total close to ${targetSeconds || 20}s, aspect ratio ${aspectRatio || '16:9'}, style: ${style || DEFAULT_STYLE}.`,
    'mode is one of t2v, i2v, flf2v (needs lastFramePrompt), continuous (first shot cannot be continuous).',
    'Each shot prompt must describe visible action, camera motion and audible ambience/sfx/dialogue.',
    `Characters: ${JSON.stringify(characters)}. Locations: ${JSON.stringify(locations)}.`,
    `Brief: ${brief}`,
  ].join('\n');
}

export function parsePlannerJson(text) {
  const raw = String(text ?? '').trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1);
  if (!candidate) throw new Error('The planner did not return JSON.');
  return JSON.parse(candidate);
}

export function planFilmDeterministic({
  brief, title, style = DEFAULT_STYLE, aspectRatio = '16:9', targetSeconds = 20, secondsPerShot = 5,
  seed = 42, characters = [], locations = [], takes = 1, shotCount = null,
  continuity = 'mixed', quality = 'standard',
}) {
  const sentences = splitBeats(brief);
  if (!sentences.length) throw new Error('A brief is required to plan a film.');
  const continuityMode = String(continuity || 'mixed');
  if (!CONTINUITY_MODES.includes(continuityMode)) throw new Error(`Unknown continuity "${continuityMode}". Use one of: ${CONTINUITY_MODES.join(', ')}.`);
  const qualityMode = String(quality || 'standard');
  if (!QUALITY_MODES.includes(qualityMode)) throw new Error(`Unknown quality "${qualityMode}". Use one of: ${QUALITY_MODES.join(', ')}.`);
  const shotSeconds = clampNumber(secondsPerShot, 1, 15, 5);
  const requestedShotCount = shotCount === null || shotCount === undefined
    ? Math.round(clampNumber(targetSeconds, 1, 900, 20) / shotSeconds)
    : Math.trunc(Number(shotCount));
  const count = Math.trunc(clampNumber(Math.max(requestedShotCount, 1), 1, 60, 4));
  const charactersNorm = normalizeNamed(characters, 'characters');
  const locationsNorm = normalizeNamed(locations, 'locations');
  const shots = [];
  for (let index = 0; index < count; index += 1) {
    const sentence = sentences[index] ?? sentences[index % sentences.length];
    const beat = beatText(sentence, index);
    const location = locationsNorm.length ? locationsNorm[index % locationsNorm.length] : null;
    const cast = charactersNorm.filter((_, castIndex) => charactersNorm.length <= 2 || castIndex === index % charactersNorm.length);
    const dialogue = extractDialogue(sentence);
    const sfx = deriveSfx(sentence);
    const ambience = location ? `ambience of ${location.name}` : 'natural environmental ambience';
    const musicMood = index === 0 ? 'sparse atmospheric opening' : index === count - 1 ? 'gentle resolving cadence' : 'low sustained tension';
    const mode = continuityMode === 'continuous'
      ? (index === 0 ? 'i2v' : 'continuous')
      : continuityMode === 'cuts'
        ? 'i2v'
        : (index === 0 || index % 2 === 0 ? 'i2v' : 'continuous');
    const keyframePrompt = composeKeyframePrompt({ beat, style, characters: cast, location, index });
    shots.push({
      id: `shot-${String(index + 1).padStart(2, '0')}`,
      mode,
      quality: qualityMode,
      seconds: shotSeconds,
      seed: Math.trunc(seed) + index * 7919,
      takes: Math.trunc(clampNumber(takes, 1, 3, 1)),
      prompt: composeShotPrompt({ beat, style, dialogue, sfx, ambience, musicMood, characters: cast }),
      keyframePrompt,
      lastFramePrompt: '',
      dialogue, sfx, ambience, musicMood,
    });
  }
  return validateFilmSpec({
    title: title || sentences[0].replace(/[.!?]+$/, '').split(/\s+/).slice(0, 6).join(' '),
    style, aspectRatio, targetSeconds: shotSeconds * count, seed: Math.trunc(seed),
    characters: charactersNorm, locations: locationsNorm, shots,
  });
}

function deriveSfx(sentence) {
  const match = String(sentence).match(/\b(rain|storm|thunder|wind|waves|fire|engine|footsteps|door|music|silence)\b/i);
  return match ? `${match[1].toLowerCase()} and environmental effects synchronized to the action` : 'footsteps and cloth movement synchronized with the action';
}

export async function planFilm(options = {}) {
  const { llm, ...rest } = options;
  const fallback = () => ({ ...planFilmDeterministic(rest), planner: 'deterministic' });
  if (typeof llm !== 'function') return fallback();
  try {
    const prompt = buildPlannerPrompt(rest);
    const response = await llm(prompt);
    const text = typeof response === 'string' ? response : response?.text;
    const parsed = parsePlannerJson(text);
    const spec = validateFilmSpec(parsed, { title: rest.title, style: rest.style, aspectRatio: rest.aspectRatio, seed: rest.seed, quality: rest.quality });
    return { ...spec, planner: 'llm' };
  } catch (error) {
    return { ...fallback(), plannerNote: `LLM planner unavailable, used deterministic plan: ${error.message}` };
  }
}
