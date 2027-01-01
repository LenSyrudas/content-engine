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
export const SENTENCE_SPLIT = /(?<=[.!?]["\u201d']?)\s+/;

// Common action verbs used by the deterministic planner to split compound sentences into distinct
// scene beats and to derive subject / object / setting for progressive shot descriptions.
const ACTION_VERBS = [
  'open', 'close', 'climb', 'cross', 'walk', 'run', 'step', 'stand', 'sit', 'look', 'turn', 'reach', 'push', 'pull',
  'raise', 'lower', 'whisper', 'shout', 'say', 'speak', 'hold', 'pick', 'drop', 'enter', 'exit', 'wait', 'kneel',
  'lift', 'move', 'watch', 'stare', 'drive', 'fly', 'swim', 'fall', 'rise', 'grab', 'touch', 'draw', 'fire', 'point',
  'nod', 'shake', 'smile', 'cry', 'laugh', 'breathe', 'knock', 'unlock', 'lock', 'light', 'ignite', 'read', 'write',
  'sing', 'play', 'work', 'build', 'break', 'cut', 'carry', 'throw', 'catch', 'jump', 'land', 'leave', 'arrive',
  'return', 'follow', 'lead', 'chase', 'hide', 'search', 'find', 'discover', 'notice', 'hear', 'listen', 'smell',
  'feel', 'think', 'remember', 'forget', 'begin', 'start', 'stop', 'finish', 'continue', 'hurry', 'march', 'sprint',
  'ride', 'sail', 'row', 'swing', 'wave', 'signal', 'call', 'answer', 'ask', 'reply', 'scream', 'mutter', 'murmur',
  'gasp', 'sigh', 'grin', 'frown', 'blink', 'wake', 'sleep', 'dream', 'die', 'live', 'kill', 'save', 'help', 'protect',
  'fight', 'defend', 'attack', 'strike', 'hit', 'kick', 'slam', 'tap', 'stroke', 'brush', 'wipe', 'clean', 'cook',
  'eat', 'drink', 'pour', 'fill', 'empty', 'hang', 'attach', 'tie', 'untie', 'wrap', 'unwrap', 'wear', 'wash', 'bathe',
  'dive', 'sink', 'float', 'burn', 'melt', 'freeze', 'glow', 'shine', 'flicker', 'fade', 'appear', 'vanish', 'emerge',
  'disappear', 'crawl', 'slide', 'roll', 'spin', 'twist', 'bend', 'stretch', 'tremble', 'reveal', 'show', 'examine',
  'inspect', 'study', 'paint', 'sketch', 'sweep', 'scrub', 'dig', 'plant', 'grow', 'harvest', 'feed', 'steer', 'cast',
  'aim', 'shoot', 'reload', 'unfold', 'fold', 'tear', 'seal', 'peer', 'glance', 'gaze', 'sprint', 'rain',
];
const IRREGULAR_VERBS = ['went', 'gone', 'came', 'saw', 'seen', 'took', 'taken', 'gave', 'given', 'made', 'got', 'gotten', 'kept', 'left', 'held', 'stood', 'sat', 'lay', 'rose', 'risen', 'fell', 'fallen', 'felt', 'found', 'thought', 'knew', 'known', 'heard', 'said', 'told', 'brought', 'caught', 'ran', 'began', 'begun', 'broke', 'broken', 'drove', 'driven', 'flew', 'flown', 'swam', 'swum', 'woke', 'woken', 'wore', 'worn', 'slept', 'sang', 'sung', 'spoke', 'spoken', 'threw', 'thrown', 'drew', 'drawn', 'lit', 'shone', 'shook', 'shaken', 'hid', 'hidden', 'ate', 'eaten', 'drank', 'drunk', 'sank', 'sunk', 'froze', 'frozen', 'fought', 'knelt', 'crept', 'slid', 'hung', 'dug', 'rode', 'ridden', 'swung', 'wound', 'bound', 'stuck', 'struck', 'swept', 'wept', 'kept'];
const VERB_FORMS = new Set();
for (const base of ACTION_VERBS) {
  VERB_FORMS.add(base); VERB_FORMS.add(`${base}s`); VERB_FORMS.add(`${base}es`); VERB_FORMS.add(`${base}ed`); VERB_FORMS.add(`${base}ing`);
  if (/[^aeiou]y$/.test(base)) { VERB_FORMS.add(`${base.slice(0, -1)}ies`); VERB_FORMS.add(`${base.slice(0, -1)}ied`); }
  if (/[^aeiou][aeiou][^aeiouwxy]$/.test(base)) { VERB_FORMS.add(`${base}${base.slice(-1)}ed`); VERB_FORMS.add(`${base}${base.slice(-1)}ing`); }
}
for (const word of IRREGULAR_VERBS) VERB_FORMS.add(word);
const NON_VERB_WORDS = new Set(['during', 'morning', 'evening', 'nothing', 'something', 'anything', 'everything', 'ceiling', 'building', 'building', 'lighting', 'clothing', 'wing', 'ring', 'king', 'thing', 'bring', 'spring', 'string', 'red', 'bed', 'shed', 'need', 'seed', 'feed', 'speed', 'breed', 'indeed', 'hundred', 'kindred', 'hatred', 'sacred', 'wicked', 'naked', 'rugged', 'ragged', 'jagged', 'aged', 'belted', 'boxed', 'stairs', 'windows', 'walls', 'waves', 'winds']);

function verbLike(word) {
  const clean = String(word || '').toLowerCase().replace(/^[^a-z']+|[^a-z']+$/g, '');
  return clean.length > 1 && VERB_FORMS.has(clean) && !NON_VERB_WORDS.has(clean);
}

/** Rough subject / verb / object / trailing setting split used only for deterministic beat descriptions. */
export function parseBeatText(text) {
  const sentence = String(text || '').trim();
  let core = sentence;
  let setting = '';
  const settingMatch = core.match(/\s+((?:at|in|on|under|near|inside|outside|during|after|before|beneath|beside|across|through|above|below|behind|along|toward|towards|into)\s+[^,;.]{2,48})[.!?]*$/i);
  if (settingMatch) { setting = settingMatch[1].trim(); core = core.slice(0, settingMatch.index).trim(); }
  const words = core.replace(/[.!?]+$/, '').split(/\s+/).filter(Boolean);
  const verbIndex = words.findIndex((word) => verbLike(word.replace(/[^A-Za-z']/g, '')));
  let subject = '';
  let verb = '';
  let object = '';
  if (verbIndex > 0) {
    subject = words.slice(0, verbIndex).join(' ');
    verb = words[verbIndex];
    object = words.slice(verbIndex + 1).join(' ');
  } else if (verbIndex === 0) {
    verb = words[0];
    object = words.slice(1).join(' ');
  } else {
    object = core;
  }
  return { sentence, core, setting, subject, verb, object };
}

function splitSentenceClauses(sentence) {
  const clauses = [];
  let current = '';
  let quote = null;
  const push = () => {
    const text = current.trim().replace(/^[,;]\s*/, '').replace(/[,;]+$/, '').trim();
    if (text) clauses.push(text);
    current = '';
  };
  for (let index = 0; index < sentence.length; index += 1) {
    const ch = sentence[index];
    if (quote) { current += ch; if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === '\u201c') { quote = ch === '\u201c' ? '\u201d' : '"'; current += ch; continue; }
    if (ch === ';') { push(); continue; }
    if (ch === ',') {
      const rest = sentence.slice(index + 1);
      const match = rest.match(/^\s*(?:(and\s+then|then|and)\s+)?([A-Za-z']+)/i);
      if (match && verbLike(match[2])) {
        push();
        index = index + 1 + match[0].length - match[2].length - 1;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === ' ') {
      const rest = sentence.slice(index);
      const match = rest.match(/^\s+(and\s+then|then|and)\s+([A-Za-z']+)/i);
      if (match) {
        const connector = match[1].toLowerCase().replace(/\s+/g, ' ');
        const nextWord = match[2];
        const currentHasVerb = current.trim().split(/\s+/).some((word) => verbLike(word));
        if (verbLike(nextWord) && (connector !== 'and' || currentHasVerb)) {
          push();
          index = index + match[0].length - nextWord.length - 1;
          continue;
        }
      }
    }
    current += ch;
  }
  push();
  return clauses;
}

function expandSentenceClauses(sentence) {
  const clauses = splitSentenceClauses(sentence);
  if (clauses.length <= 1) return clauses;
  const subject = parseBeatText(clauses[0]).subject;
  return clauses.map((clause, index) => {
    if (index === 0 || !subject) return clause;
    const firstWord = clause.match(/^([A-Za-z']+)/)?.[1] || '';
    if (verbLike(firstWord)) return `${subject} ${clause[0].toLowerCase()}${clause.slice(1)}`;
    return clause;
  });
}

function lowerFirstWord(text) {
  if (/^I(\s|'|$)/.test(text)) return text;
  if (/^[A-Z][a-z]/.test(text)) return `${text[0].toLowerCase()}${text.slice(1)}`;
  return text;
}

function joinBeats(beats) {
  if (beats.length === 1) return beats[0];
  return beats.map((beat, index) => {
    const trimmed = beat.replace(/[.!?]+$/, '');
    return index === 0 ? trimmed : `then ${lowerFirstWord(trimmed)}`;
  }).join(', ') + '.';
}

// Progressive beat pool used when a single sentence has to fill several shots: establishing ->
// approach -> details -> the key action -> reaction -> aftermath. Each stage produces a different
// narrative step instead of repeating the same sentence with a new camera label.
const ARC_SELECTION = {
  1: [7], 2: [0, 7], 3: [0, 7, 11], 4: [0, 2, 7, 8], 5: [0, 1, 7, 8, 11], 6: [0, 1, 2, 7, 8, 11],
  7: [0, 1, 4, 7, 8, 10, 11], 8: [0, 1, 2, 4, 7, 8, 9, 11], 9: [0, 1, 2, 4, 5, 7, 8, 9, 11],
  10: [0, 1, 2, 3, 4, 7, 8, 9, 10, 11], 11: [0, 1, 2, 3, 4, 5, 7, 8, 9, 10, 11],
  12: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
};

function expandBeatToShots(beat, count) {
  const parsed = parseBeatText(beat);
  const who = parsed.subject || 'The figure';
  const focus = parsed.object || 'the moment';
  const setting = parsed.setting;
  const label = (name) => (setting ? `${name} (${setting})` : name);
  const templates = [
    () => `${label('Establishing wide shot')}: ${who} is seen approaching ${focus}, environment and atmosphere filling the frame, slow push-in.`,
    () => `${label('Wide tracking shot')}: ${who} moves closer to ${focus}, steps and breath close, tension building, camera tracking smoothly.`,
    () => `${label('Medium shot')}: ${who} reaches ${focus}, eyes focused, quiet anticipation before the moment, camera drifting in.`,
    () => `${label('Low-angle tracking shot')}: ${who} framed against the sky, moving deliberately toward ${focus}, camera low and gliding alongside.`,
    () => `${label('Close detail shot')}: tight on ${focus}, small movements and light catching the surface, shallow depth of field.`,
    () => `${label('Over-the-shoulder shot')}: looking past ${who} toward ${focus}, the next movement anticipated, handheld tension.`,
    () => `${label('Close-up')}: ${who}'s face fills the frame, eyes shifting, subtle breath, shallow focus.`,
    () => `Key action: ${parsed.sentence}`,
    () => `${label('Reaction shot')}: ${who} reacts in the moment after, expression and breath shifting, camera holding close.`,
    () => `${label('Reverse-angle shot')}: the consequence of the moment plays across the space, ${focus} settling as the camera drifts slowly sideways.`,
    () => `${label('Medium detail shot')}: ${who} steadies after the movement, hands and posture settling, small gestures in frame, camera steady.`,
    () => `${label('Final wide shot')}: ${who} stands in the aftermath, the environment settling around ${focus}, slow pull-back, lingering atmosphere.`,
    () => `${label('Insert shot')}: ${focus} alone in frame, quiet environmental motion around it, static camera.`,
    () => `${label('Wide reverse angle')}: the space around ${who} and ${focus} fills the frame, slow lateral camera move, atmosphere lingering.`,
  ];
  let selection = ARC_SELECTION[count];
  if (!selection) {
    selection = [...ARC_SELECTION[12]];
    const fillers = [1, 4, 8, 10, 12, 13];
    let fillerIndex = 0;
    while (selection.length < count) { selection.push(fillers[fillerIndex % fillers.length]); fillerIndex += 1; }
  }
  return selection.map((templateIndex) => templates[templateIndex]());
}

function frameBeat(beat, index, total) {
  if (total === 1) return beat;
  if (index === 0) return `Establishing wide shot: ${beat}`;
  if (index === total - 1) return `Final wide shot: ${beat}`;
  const frames = ['Wide shot', 'Medium shot', 'Close-up detail shot', 'Reverse-angle shot', 'Over-the-shoulder shot', 'Low-angle tracking shot'];
  return `${frames[(index - 1) % frames.length]}: ${beat}`;
}

/** Turns the brief into exactly `count` distinct shot beats (clauses, grouped scenes or arc-expanded). */
export function buildShotBeats(brief, count) {
  const beats = splitBeats(brief);
  if (!beats.length) return [];
  const total = Math.max(1, Math.trunc(count));
  if (beats.length > total) {
    const groups = [];
    for (let index = 0; index < total; index += 1) {
      const start = Math.floor((index * beats.length) / total);
      const end = Math.floor(((index + 1) * beats.length) / total);
      groups.push(joinBeats(beats.slice(start, Math.max(start + 1, end))));
    }
    return groups.map((beat, index) => frameBeat(beat, index, total));
  }
  const base = Math.floor(total / beats.length);
  const extra = total % beats.length;
  const output = [];
  beats.forEach((beat, beatIndex) => {
    const share = base + (beatIndex < extra ? 1 : 0);
    if (share <= 1) output.push(frameBeat(beat, output.length, total));
    else output.push(...expandBeatToShots(beat, share));
  });
  return output;
}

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

function normalizeDialogueLines(items) {
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    if (typeof item === 'string') return { speaker: '', line: item.trim(), voice: '' };
    if (!item || typeof item !== 'object') return null;
    return {
      speaker: String(item.speaker ?? '').trim(),
      line: String(item.line ?? item.text ?? '').trim(),
      voice: String(item.voice ?? '').trim(),
    };
  }).filter((item) => item && item.line).slice(0, 16);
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
    const dialogueLines = normalizeDialogueLines(raw.dialogueLines);
    const dialogue = String(raw.dialogue ?? '').trim() || dialogueLines.map((line) => line.line).join(' ');
    return {
      id, mode, prompt, quality,
      seconds: clampNumber(raw.seconds ?? 5, 1, 15, 5),
      width, height,
      seed: Math.trunc(clampNumber(raw.seed, -2147483648, 2147483647, baseSeed + index * 7919)),
      takes: Math.trunc(clampNumber(raw.takes, 1, 3, 1)),
      keyframePrompt: String(raw.firstFramePrompt ?? raw.keyframePrompt ?? '').trim(),
      lastFramePrompt,
      negativePrompt: String(raw.negativePrompt ?? '').trim(),
      dialogue,
      dialogueLines,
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

/** Splits a brief into sentence- and clause-level beats (compound actions become separate steps). */
export function splitBeats(brief) {
  const text = String(brief ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return [];
  const sentences = text.split(SENTENCE_SPLIT).map((part) => part.trim()).filter(Boolean);
  const result = sentences.flatMap((sentence) => expandSentenceClauses(sentence));
  return result.length ? result : [text];
}

export function extractDialogue(text) {
  const matches = [...String(text || '').matchAll(/["\u201c]([^"\u201d]{2,240})["\u201d]/g)].map((match) => match[1].trim());
  return matches.join(' ');
}

export function composeKeyframePrompt({ beat, style, characters = [], location = null, index = 0 }) {
  const cleanBeat = String(beat ?? '').trim().replace(/[.!?]+$/, '');
  const parts = [style, location ? `${location.name}: ${location.description}` : '', characters.map((c) => `${c.name}: ${c.description}`).join('. '), cleanBeat, 'Cinematic film still, single frame, natural lighting, no text, no watermark'];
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
  const shotBeats = buildShotBeats(brief, count);
  const shots = [];
  for (let index = 0; index < count; index += 1) {
    const beat = shotBeats[index];
    const location = locationsNorm.length ? locationsNorm[index % locationsNorm.length] : null;
    const cast = charactersNorm.filter((_, castIndex) => charactersNorm.length <= 2 || castIndex === index % charactersNorm.length);
    const dialogue = extractDialogue(beat);
    const sfx = deriveSfx(beat);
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
