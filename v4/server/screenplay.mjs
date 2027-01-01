// Local script writer: a multi-agent screenplay pipeline adapted from the NovelAgents
// architecture (plot architect -> character designer -> world builder -> scene outliner ->
// scene writer -> critic/rewrite loop -> continuity checker/fixer -> screenplay formatter)
// and converted into a validated Content Engine FilmSpec ready for the film pipeline.
//
// Local-only by construction: every writer LLM base URL must be loopback (localhost / 127.0.0.1 / ::1).
import { ASPECT_RATIOS, composeKeyframePrompt, composeShotPrompt, validateFilmSpec } from './story.mjs';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isLoopbackUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Removes harmony/channel markers some local model templates leak into replies. */
export function stripHarmony(text) {
  let value = String(text ?? '');
  const channel = value.match(/<\|channel\|>final<\|message\|>([\s\S]*)$/i);
  if (channel) value = channel[1];
  value = value.replace(/<\|(?:start|channel|message|constrain|end|return)\|>.*$/s, '');
  return value.replace(/<\/?think>[\s\S]*?<\/think>/gi, '').trim();
}

/** Extracts a JSON object/array from plain text, fenced code, or prose with an embedded object. */
export function parseWriterJson(text) {
  const raw = stripHarmony(text).trim();
  if (!raw) throw new Error('The writer model returned an empty response.');
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [fenced ? fenced[1].trim() : null, raw];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try { return JSON.parse(candidate); } catch { /* try next */ }
  }
  const first = raw.search(/[[{]/);
  const lastObj = raw.lastIndexOf('}');
  const lastArr = raw.lastIndexOf(']');
  const last = Math.max(lastObj, lastArr);
  if (first >= 0 && last > first) {
    try { return JSON.parse(raw.slice(first, last + 1)); } catch { /* fall through */ }
  }
  if (first >= 0) {
    const salvaged = salvageTruncatedJson(raw.slice(first));
    if (salvaged !== null) return salvaged;
  }
  throw new Error(`The writer model did not return valid JSON: ${raw.slice(0, 220)}`);
}

/** Local models sometimes stop mid-JSON; close the open string/brackets and retry. */
function salvageTruncatedJson(text) {
  const attempt = (candidate) => {
    let inString = false;
    let escape = false;
    const stack = [];
    for (let index = 0; index < candidate.length; index += 1) {
      const char = candidate[index];
      if (inString) {
        if (escape) escape = false;
        else if (char === '\\') escape = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === '{') stack.push('}');
      else if (char === '[') stack.push(']');
      else if (char === '}' || char === ']') stack.pop();
    }
    let repaired = candidate.replace(/[,\s]+$/, '');
    if (inString) repaired += '"';
    while (stack.length) repaired += stack.pop();
    try { return JSON.parse(repaired); } catch { return null; }
  };
  let direct = attempt(text);
  if (direct !== null) return direct;
  for (let cut = text.length - 1; cut > 0; cut -= 1) {
    if (text[cut] === ',' || text[cut] === ':' || text[cut] === '{' || text[cut] === '[') {
      direct = attempt(text.slice(0, cut));
      if (direct !== null) return direct;
    }
  }
  return null;
}

function localOnlyError(baseUrl) {
  return new Error(`Local-only writer: "${baseUrl}" is not a loopback address. Content Engine never sends your story to the internet — start Ollama, LM Studio or llama-server locally, or point CONTENT_ENGINE_WRITER_BASE_URL at a localhost/127.0.0.1 URL.`);
}

export function createOpenAICompatibleLLM({ baseUrl, model, apiKey = null, fetchImpl = (...args) => fetch(...args), timeoutMs = 180000, adapter = 'openai-compatible' }) {
  const root = String(baseUrl || '').replace(/\/+$/, '');
  if (!isLoopbackUrl(root)) throw localOnlyError(baseUrl);
  return {
    provider: adapter, baseUrl: root, model,
    async complete(system, user, { schema = null, maxTokens = 3000, temperature = 0.7, signal } = {}) {
      const body = {
        model,
        stream: false,
        temperature,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: schema ? `${user}\n\nRespond with a single JSON object matching this shape: ${JSON.stringify(schema)}` : user },
        ],
      };
      if (schema) body.response_format = { type: 'json_object' };
      const timeout = AbortSignal.timeout(timeoutMs);
      const response = await fetchImpl(`${root}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify(body),
        signal: signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`Writer LLM request failed: HTTP ${response.status} ${detail.slice(0, 300)}`.trim());
      }
      const data = await response.json();
      const content = stripHarmony(data?.choices?.[0]?.message?.content ?? '');
      if (!content) throw new Error('Writer LLM returned an empty response.');
      return content;
    },
  };
}

export function createOllamaLLM({ baseUrl, model, fetchImpl = (...args) => fetch(...args), timeoutMs = 180000 }) {
  const root = String(baseUrl || '').replace(/\/+$/, '');
  if (!isLoopbackUrl(root)) throw localOnlyError(baseUrl);
  return {
    provider: 'ollama', baseUrl: root, model,
    async complete(system, user, { schema = null, maxTokens = 3000, temperature = 0.7, signal } = {}) {
      const body = {
        model,
        stream: false,
        think: false,
        ...(schema ? { format: 'json' } : {}),
        // A moderate context keeps KV-cache memory sane on 16 GB consumer GPUs.
        options: { temperature, num_predict: maxTokens, num_ctx: 8192 },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: schema ? `${user}\n\nRespond with a single JSON object matching this shape: ${JSON.stringify(schema)}` : user },
        ],
      };
      const timeout = AbortSignal.timeout(timeoutMs);
      const response = await fetchImpl(`${root}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        signal: signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`Writer LLM request failed: HTTP ${response.status} ${detail.slice(0, 300)}`.trim());
      }
      const data = await response.json();
      const content = stripHarmony(data?.message?.content ?? '');
      if (!content) throw new Error('Writer LLM returned an empty response.');
      return content;
    },
  };
}

const PREFERRED_OLLAMA_MODELS = ['qwen3:8b', 'qwen3:4b', 'qwen3:14b', 'qwen3.8:27b', 'qwen2.5:14b', 'qwen2.5:7b', 'llama3.1:8b', 'mistral-nemo:12b'];

async function probeOllama(baseUrl, { model, fetchImpl, timeoutMs, apiKey }) {
  try {
    const response = await fetchImpl(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return { available: false, reason: `Ollama at ${baseUrl} returned HTTP ${response.status}.` };
    const data = await response.json();
    // Only local models: skip Ollama cloud entries (remote_host / ":cloud") and embedding-only models.
    const names = (Array.isArray(data?.models) ? data.models : [])
      .filter((item) => item && !item.remote_host && !/^[^:]+:cloud$/i.test(String(item.name || item.model || '')))
      .map((item) => item.name || item.model)
      .filter((name) => name && !/embed|nomic/i.test(name));
    if (!names.length) return { available: false, reason: `Ollama at ${baseUrl} has no local chat models installed.` };
    const chosen = (model && names.includes(model)) ? model
      : PREFERRED_OLLAMA_MODELS.find((name) => names.includes(name)) || names[0];
    return { available: true, provider: 'ollama', baseUrl, model: chosen, models: names, llm: createOllamaLLM({ baseUrl, model: chosen, fetchImpl }) };
  } catch (error) {
    return { available: false, reason: `Ollama at ${baseUrl} is not reachable (${error.message}).` };
  }
}

async function probeOpenAICompatible(baseUrl, { model, fetchImpl, timeoutMs, apiKey, adapter }) {
  try {
    const response = await fetchImpl(`${baseUrl}/models`, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return { available: false, reason: `${adapter} server at ${baseUrl} returned HTTP ${response.status}.` };
    const data = await response.json();
    const names = (Array.isArray(data?.data) ? data.data : []).map((item) => item.id).filter(Boolean);
    if (!names.length) return { available: false, reason: `${adapter} server at ${baseUrl} reports no loaded models.` };
    const chosen = (model && names.includes(model)) ? model : (model || names[0]);
    return { available: true, provider: adapter, baseUrl, model: chosen, models: names, llm: createOpenAICompatibleLLM({ baseUrl, model: chosen, apiKey, fetchImpl, adapter }) };
  } catch (error) {
    return { available: false, reason: `${adapter} server at ${baseUrl} is not reachable (${error.message}).` };
  }
}

/**
 * Finds a local writer LLM. Order: explicit env (CONTENT_ENGINE_WRITER_* or NOVEL_LLM_*), then
 * Ollama on 11434, LM Studio on 1234/v1 and llama-server on 8080/v1. Every base URL is forced
 * to loopback. Returns { available, provider, model, baseUrl, models, llm? } or { available:false, reason, checked }.
 */
export async function detectWriterLLM({ env = process.env, fetchImpl = (...args) => fetch(...args), timeoutMs = 1500 } = {}) {
  const explicitUrl = env.CONTENT_ENGINE_WRITER_BASE_URL || env.NOVEL_LLM_BASE_URL || '';
  const explicitModel = env.CONTENT_ENGINE_WRITER_MODEL || env.NOVEL_LLM_MODEL || '';
  const apiKey = env.CONTENT_ENGINE_WRITER_API_KEY || env.NOVEL_LLM_API_KEY || null;
  const preferredProvider = String(env.CONTENT_ENGINE_WRITER_PROVIDER || '').toLowerCase();
  const probes = [];
  if (explicitUrl) {
    let root = explicitUrl.replace(/\/+$/, '');
    if (!isLoopbackUrl(root)) return { available: false, reason: localOnlyError(explicitUrl).message, checked: [root] };
    const isOllama = preferredProvider === 'ollama' || /:11434(\/|$)/.test(root);
    if (isOllama) {
      probes.push({ baseUrl: root.replace(/\/v1$/i, ''), kind: 'ollama' });
    } else {
      if (!/\/v1$/i.test(root)) root = `${root}/v1`;
      probes.push({ baseUrl: root, kind: 'openai', adapter: 'openai-compatible' });
    }
  } else {
    probes.push({ baseUrl: 'http://127.0.0.1:11434', kind: 'ollama' });
    probes.push({ baseUrl: 'http://127.0.0.1:1234/v1', kind: 'openai', adapter: 'lm-studio' });
    probes.push({ baseUrl: 'http://127.0.0.1:8080/v1', kind: 'openai', adapter: 'llama-server' });
  }
  const results = await Promise.all(probes.map((probe) => (probe.kind === 'ollama'
    ? probeOllama(probe.baseUrl, { model: explicitModel || null, fetchImpl, timeoutMs, apiKey })
    : probeOpenAICompatible(probe.baseUrl, { model: explicitModel || null, fetchImpl, timeoutMs, apiKey, adapter: probe.adapter }))));
  const found = results.find((result) => result.available);
  if (found) return found;
  return {
    available: false,
    reason: explicitUrl ? results[0].reason : 'No local writer model found. Start Ollama (127.0.0.1:11434) or LM Studio / llama-server (OpenAI-compatible on 127.0.0.1:1234/v1 or 8080/v1), or set CONTENT_ENGINE_WRITER_BASE_URL to a loopback endpoint.',
    checked: probes.map((probe) => probe.baseUrl),
  };
}

/** Calls the model and parses JSON, retrying on malformed output; optional validate can request retries. */
export async function askWriterJson(llm, system, user, schema, { retries = 2, validate = null, maxTokens = 3000, temperature = 0.7, signal } = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
    const text = await llm.complete(system, user, { schema, maxTokens, temperature, signal });
    try {
      const parsed = parseWriterJson(text);
      if (validate) validate(parsed);
      return parsed;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Writer model did not return the expected JSON after ${retries + 1} attempts: ${lastError?.message || 'invalid output'}`);
}

// ---------------------------------------------------------------------------------------------
// Prompts and schemas (film/screenplay adaptation)
// ---------------------------------------------------------------------------------------------

const PLOT_SYSTEM = `You are the story architect for a short live-action film. Turn the premise into a tight, visual, filmable story spine. Keep every event shown or heard on screen; avoid voice-over narration and unstaged backstory. Return JSON only.`;
const PLOT_SCHEMA = {
  title: 'string', genre: 'string', logline: 'one sentence', theme: 'string', tone: 'string',
  acts: [{ name: 'Act I | Act II | Act III', purpose: 'string' }],
  beats: [{ summary: 'what happens and what changes' }],
};
const CAST_SYSTEM = `You are a character designer for a short live-action film. Create a small cast with distinct visual identities (wardrobe, age, features), wants, flaws, arcs and speech styles. Every character must be filmable by a camera. Return JSON only.`;
const CAST_SCHEMA = { characters: [{ name: 'string', role: 'protagonist | antagonist | supporting', description: 'who they are and what they want', arc: 'how they change', voice: 'speech style and sample phrase', visual: 'specific wardrobe and physical look for image generation' }] };
const WORLD_SYSTEM = `You are the production designer for a short live-action film. Define a small number of locations, a consistent photographic look, palette and sound world that the video and music models can reproduce. Return JSON only.`;
const WORLD_SCHEMA = { visualStyle: 'photographic style, lens, lighting, film stock', palette: 'colour palette', soundWorld: 'ambient sound, textures, music palette', locations: [{ name: 'string', description: 'architecture, weather, key props', look: 'lighting and camera feel', sound: 'environmental sound' }] };
const OUTLINE_SYSTEM = `You are the scene outliner for a short live-action film. Break the story into sequential FILM SCENES (each scene becomes one continuous shot of 4-15 seconds). Every scene must advance the action: new information, a decision, an obstacle or a reveal. Never repeat the same action in consecutive scenes. Each scene needs a slugline (INT./EXT. LOCATION - DAY/NIGHT), characters present, the visible action, the key line of dialogue if any, and camera/sound focus. Return JSON only.`;
const OUTLINE_SCHEMA = { scenes: [{ title: 'short scene title', intExt: 'INT | EXT', location: 'location name from the world', timeOfDay: 'DAY | NIGHT | DAWN | DUSK | MORNING | EVENING', characters: ['names'], purpose: 'dramatic purpose of this scene', actionSummary: 'what happens on screen, one or two sentences', dialogueSummary: 'who says what, or empty if silent', camera: 'camera movement and framing', sound: 'ambience, effects and music mood' }] };
const WRITER_SYSTEM = `You are the screenplay writer and director of a short live-action film. Write one scene as a shooting-ready screenplay beat for an AI video model. Show, do not tell: concrete actions, physical detail, sensory sound. Dialogue must be short, speakable, and carry subtext; never explain the plot. Do not repeat action from the previous scene. Return JSON only.`;
const SCENE_SCHEMA = {
  action: 'two or three sentences of visible action in present tense (no camera directions)',
  dialogue: [{ speaker: 'character name from the cast', line: 'spoken line (short)' }],
  camera: 'one sentence: framing and camera movement',
  sound: { ambience: 'environmental sound', sfx: 'specific synced sound effects', music: 'music mood for this moment' },
  keyframePrompt: 'a detailed still-image prompt describing the exact opening frame: characters with visual traits, location, lighting, lens, composition, mood, no text or watermark',
  lastFramePrompt: 'optional: detailed still-image prompt for the final frame when the scene ends on a controlled image, or empty string',
};
const CRITIC_SYSTEM = `You are a ruthless script critic for a short live-action film. Judge whether this scene works as a visual, audible 4-15 second shot. Score 0-10 for story progression, dialogue, visual feasibility and sound. Be specific and concise. Return JSON only.`;
const CRITIC_SCHEMA = { score: 'number 0-10', story: 'number 0-10', dialogue: 'number 0-10', visual: 'number 0-10', audio: 'number 0-10', verdict: 'pass | revise', issues: ['concrete problems'], suggestions: ['concrete fixes'] };
const CONTINUITY_SYSTEM = `You are the continuity supervisor for a short live-action film. Compare the scene list and screenplay against the story bible. Check character names, wardrobe and props, locations, time of day, timeline order and repeated actions. Return JSON only.`;
const CONTINUITY_SCHEMA = { issues: [{ sceneId: 'scene-01', problem: 'what is inconsistent', fix: 'the smallest correction' }], summary: 'one sentence' };

function castBlock(plot, cast, world) {
  return [
    `Title: ${plot.title}. Genre: ${plot.genre}. Logline: ${plot.logline}. Theme: ${plot.theme}. Tone: ${plot.tone}.`,
    `Characters: ${cast.map((c) => `${c.name} (${c.role}): ${c.description}; arc: ${c.arc || 'n/a'}; voice: ${c.voice || 'n/a'}; look: ${c.visual || 'n/a'}`).join(' | ')}`,
    `World: style ${world.visualStyle}; palette ${world.palette}; sound ${world.soundWorld}.`,
    `Locations: ${world.locations.map((l) => `${l.name} — ${l.description}; look ${l.look || 'n/a'}; sound ${l.sound || 'n/a'}`).join(' | ')}`,
  ].join('\n');
}

function stringList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item ?? '').trim()).filter(Boolean);
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return [];
}

function normalizeDialogue(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (typeof item === 'string') return { speaker: '', line: item.trim() };
    return { speaker: String(item?.speaker ?? '').trim(), line: String(item?.line ?? item?.text ?? '').trim() };
  }).filter((item) => item.line);
}

function normalizeSceneFields(rawScene, fallback) {
  const sound = rawScene?.sound && typeof rawScene.sound === 'object' ? rawScene.sound : {};
  return {
    action: String(rawScene?.action ?? fallback.action ?? '').trim() || fallback.action || '',
    dialogue: normalizeDialogue(rawScene?.dialogue),
    camera: String(rawScene?.camera ?? fallback.camera ?? '').trim() || 'slow cinematic push-in',
    sound: {
      ambience: String(sound.ambience ?? sound.ambient ?? fallback.sound?.ambience ?? '').trim() || 'natural location ambience',
      sfx: String(sound.sfx ?? sound.effects ?? fallback.sound?.sfx ?? '').trim() || 'environmental effects synchronized to the action',
      music: String(sound.music ?? sound.musicMood ?? fallback.sound?.music ?? '').trim() || 'restrained cinematic score',
    },
    keyframePrompt: String(rawScene?.keyframePrompt ?? fallback.keyframePrompt ?? '').trim(),
    lastFramePrompt: String(rawScene?.lastFramePrompt ?? '').trim(),
  };
}

function trimTo(value, count) {
  return stringList(value).slice(0, count);
}

function sceneHeading(scene) {
  const intExt = String(scene.intExt || 'EXT').toUpperCase() === 'INT' ? 'INT.' : 'EXT.';
  const location = String(scene.location || 'LOCATION').toUpperCase();
  const time = String(scene.timeOfDay || 'DAY').toUpperCase();
  return `${intExt} ${location} - ${time}`;
}

export function formatScreenplay(screenplay) {
  const lines = [];
  lines.push(screenplay.title.toUpperCase(), '');
  if (screenplay.genre) lines.push(`Genre: ${screenplay.genre}`);
  if (screenplay.logline) lines.push('', `Logline: ${screenplay.logline}`);
  lines.push('', 'FADE IN:', '');
  for (const scene of screenplay.scenes) {
    lines.push(sceneHeading(scene), '', scene.action || '');
    for (const line of scene.dialogue) {
      lines.push('', `${(line.speaker || 'CHARACTER').toUpperCase()}`, line.line);
    }
    lines.push('', `CAMERA: ${scene.camera}`);
    lines.push(`SOUND: ${scene.sound.ambience}; ${scene.sound.sfx}; ${scene.sound.music}`, '');
    lines.push(`[${scene.id} · ${scene.durationSeconds}s · score ${scene.score ?? 'n/a'}/10]`, '', '');
  }
  lines.push('FADE OUT.', '', 'THE END');
  return lines.join('\n');
}

// Distinct Kokoro-82M voices assigned to cast members in screenplay order (all names are valid voices).
const CHARACTER_VOICES = ['cedar', 'alloy', 'nova', 'onyx', 'sage', 'coral', 'echo', 'fable', 'shimmer', 'verse', 'ballad', 'marin'];

export function normalizeSceneShots(value) {
  if (value === 'auto') return 'auto';
  const number = Number(value);
  return [1, 2, 3].includes(number) ? number : 1;
}

/** Distributes a shot budget across scenes (each scene gets 1..max shots, richer/dialogue scenes first). */
export function allocateSceneShots(scenes, sceneShots = 1, targetShots = null) {
  const list = Array.isArray(scenes) ? scenes : [];
  if (!list.length) return [];
  const mode = normalizeSceneShots(sceneShots);
  if (mode === 1) return list.map(() => 1);
  const maxPerScene = mode === 'auto' ? 3 : mode;
  const wanted = Number(targetShots);
  const total = Math.min(60, Math.max(list.length, Math.min(list.length * maxPerScene,
    Number.isFinite(wanted) && wanted > 0 ? Math.round(wanted) : list.length * maxPerScene)));
  const base = Math.floor(total / list.length);
  let extra = total - base * list.length;
  const counts = list.map(() => base);
  const priority = list.map((scene, index) => ({
    index,
    richness: (scene.dialogue?.length || 0) * 120 + String(scene.action || scene.actionSummary || '').length + (scene.characters?.length || 0) * 10,
  })).sort((a, b) => b.richness - a.richness || a.index - b.index);
  for (const item of priority) {
    if (extra <= 0) break;
    if (counts[item.index] < maxPerScene) { counts[item.index] += 1; extra -= 1; }
  }
  return counts;
}

function sceneRoleSequence(count) {
  if (count <= 1) return ['action'];
  if (count === 2) return ['establishing', 'action'];
  return ['establishing', 'action', 'reaction'];
}

function shotModeForRole(role, roleCount, shotIndex, continuity) {
  if (roleCount > 1) {
    if (continuity === 'cuts') return 'i2v';
    if (continuity === 'continuous') return shotIndex === 0 ? 'i2v' : 'continuous';
    if (role === 'establishing') return 'i2v';
    if (role === 'action') return 'continuous';
    return 'i2v';
  }
  if (continuity === 'continuous') return shotIndex === 0 ? 'i2v' : 'continuous';
  if (continuity === 'cuts') return 'i2v';
  return shotIndex === 0 || shotIndex % 2 === 0 ? 'i2v' : 'continuous';
}

export function buildFilmSpecFromScreenplay(screenplay, {
  continuity = 'mixed', quality = 'standard', takes = 1, seed = 42, aspectRatio = '16:9',
  sceneShots = screenplay.shotPlan?.sceneShots ?? 1, targetShots = screenplay.shotPlan?.targetShots ?? null,
} = {}) {
  const [width, height] = ASPECT_RATIOS[screenplay.aspectRatio || aspectRatio] || ASPECT_RATIOS['16:9'];
  const cast = screenplay.characters.map((c) => ({ name: c.name, description: [c.description, c.visual].filter(Boolean).join(' ') }));
  const locations = screenplay.locations.map((l) => ({ name: l.name, description: [l.description, l.look].filter(Boolean).join(' ') }));
  const style = [screenplay.style, screenplay.genre].filter(Boolean).join(', ');
  const mode = normalizeSceneShots(sceneShots);
  const allocations = allocateSceneShots(screenplay.scenes, mode, targetShots);
  const voiceBySpeaker = new Map();
  screenplay.characters.forEach((character, index) => voiceBySpeaker.set(String(character.name).toLowerCase(), CHARACTER_VOICES[index % CHARACTER_VOICES.length]));
  const voiceFor = (speaker, sceneCharacters = []) => voiceBySpeaker.get(String(speaker || '').toLowerCase())
    || voiceBySpeaker.get(String(sceneCharacters[0] || '').toLowerCase()) || CHARACTER_VOICES[0];
  const shots = [];
  let globalIndex = 0;
  screenplay.scenes.forEach((scene, sceneIndex) => {
    const roleCount = allocations[sceneIndex] || 1;
    const roles = sceneRoleSequence(roleCount);
    const sceneLines = (scene.dialogue || [])
      .map((line) => ({ speaker: String(line.speaker || '').trim(), line: String(line.line || '').trim() }))
      .filter((line) => line.line);
    // Three-shot scenes split the dialogue across the action and reaction beats so two speakers get
    // different shots/voices; shorter scenes keep all lines on the action beat.
    let linesByRole = { action: sceneLines };
    if (roles.includes('reaction') && sceneLines.length > 1) {
      const cut = Math.ceil(sceneLines.length / 2);
      linesByRole = { action: sceneLines.slice(0, cut), reaction: sceneLines.slice(cut) };
    }
    const sound = scene.sound && typeof scene.sound === 'object' ? scene.sound : {};
    const matchedCast = cast.filter((c) => (scene.characters || []).some((name) => String(name).toLowerCase() === c.name.toLowerCase()));
    const castForShot = matchedCast.length ? matchedCast : cast;
    const location = locations.find((l) => String(l.name).toLowerCase() === String(scene.location || '').toLowerCase()) || null;
    const heading = sceneHeading(scene);
    const beat = scene.action || scene.actionSummary || scene.title;
    const locationDescription = location?.description ? `${String(location.description).replace(/[.\s]+$/, '')}. ` : '';
    const placeName = scene.location || location?.name || 'the location';
    const timeWord = String(scene.timeOfDay || 'day').toLowerCase();
    const establishingBeat = `Wide establishing shot of ${placeName} in the ${timeWord}. ${locationDescription}${matchedCast.length ? `${matchedCast.map((c) => c.name).join(' and ')} in frame. ` : ''}The place settles before the action begins.`;
    const reactionSpeaker = linesByRole.reaction?.[0]?.speaker || sceneLines[sceneLines.length - 1]?.speaker || matchedCast[0]?.name || 'the lead';
    const purposeText = scene.purpose ? ` The moment turns on ${String(scene.purpose).replace(/[.\s]+$/, '')}.` : '';
    const reactionBeat = `Close-up reaction on ${reactionSpeaker}: a quiet beat as the weight of the moment lands. Micro-expressions, breath, a slight shift in the eyes.${purposeText}`;
    const establishingKeyframe = composeKeyframePrompt({ beat: `${heading}. ${establishingBeat}`, style, characters: castForShot, location });
    const reactionKeyframe = composeKeyframePrompt({ beat: `${heading}. ${reactionBeat}`, style, characters: castForShot, location });
    roles.forEach((role, roleIndex) => {
      const shotIndex = globalIndex;
      globalIndex += 1;
      const shotMode = shotModeForRole(role, roles.length, shotIndex, continuity);
      const roleLines = linesByRole[role] || [];
      const dialogueLines = roleLines.map((line) => ({ speaker: line.speaker, line: line.line, voice: voiceFor(line.speaker, scene.characters) }));
      const spoken = dialogueLines.map((line) => line.line).join(' ');
      const shotBeat = role === 'establishing' ? establishingBeat : role === 'reaction' ? reactionBeat : beat;
      const camera = role === 'establishing' ? 'wide establishing shot, slow cinematic push-in'
        : role === 'reaction' ? `close-up on ${reactionSpeaker}, slow push-in, shallow depth of field`
          : (scene.camera || 'slow cinematic push-in');
      const promptBase = composeShotPrompt({
        beat: shotBeat, style, dialogue: spoken, sfx: sound.sfx || '', ambience: sound.ambience || '', musicMood: sound.music || '',
        characters: castForShot,
      });
      const prompt = `${promptBase} Camera: ${camera}.`;
      const defaultKeyframe = composeKeyframePrompt({ beat: `${heading}. ${scene.actionSummary || beat}`, style, characters: castForShot, location });
      const keyframePrompt = role === 'establishing' ? establishingKeyframe
        : role === 'reaction' ? reactionKeyframe
          : (scene.keyframePrompt || defaultKeyframe);
      const isLastRole = roleIndex === roles.length - 1;
      let lastFramePrompt = isLastRole ? (scene.lastFramePrompt || '') : '';
      if (shotMode === 'continuous' && quality !== 'standard') lastFramePrompt = '';
      const suffix = role === 'establishing' ? 'est' : role === 'reaction' ? 'react' : 'act';
      const id = roles.length === 1 ? scene.id : `${scene.id}-${suffix}`;
      shots.push({
        id, mode: shotMode, quality, seconds: scene.durationSeconds, width, height,
        seed: Math.trunc(seed) + shotIndex * 7919, takes,
        prompt, keyframePrompt, lastFramePrompt,
        dialogue: spoken, dialogueLines,
        sfx: sound.sfx || '', ambience: sound.ambience || '', musicMood: sound.music || '',
      });
    });
  });
  const totalSeconds = shots.reduce((sum, shot) => sum + shot.seconds, 0);
  return validateFilmSpec({
    title: screenplay.title, style: screenplay.style || 'Photorealistic cinematic live-action film, dramatic natural lighting, shallow depth of field, 35mm lens, fine film grain',
    aspectRatio: screenplay.aspectRatio || aspectRatio, targetSeconds: totalSeconds, seed, takes, characters: cast, locations, shots,
  });
}

/**
 * Runs the writer agents. `llm` needs complete(system, user, opts) (from detectWriterLLM or
 * createMockWriterLLM in tests). Stages: plot, cast, world, outline, write (per scene), critic
 * (per scene with optional rewrite rounds), continuity + fixer, format.
 */
export async function generateScreenplay({
  brief, title = '', style = '', genre = '', llm, targetSeconds = 20, secondsPerShot = 5, shotCount = null,
  aspectRatio = '16:9', continuity = 'mixed', quality = 'standard', takes = 1, seed = 42, sceneShots = 1,
  characters = [], locations = [], critiqueRounds = 1, criticThreshold = 7, onStage, signal,
} = {}) {
  if (!llm || typeof llm.complete !== 'function') throw new Error('A local writer LLM is required to write a screenplay.');
  const premise = String(brief || '').trim();
  if (!premise) throw new Error('A story brief is required to write a screenplay.');
  const shotSeconds = Math.min(15, Math.max(1, Number(secondsPerShot) || 5));
  const sceneShotsMode = normalizeSceneShots(sceneShots);
  const wantedShots = Math.min(60, Math.max(1, Math.round((Number(targetSeconds) || 20) / shotSeconds)));
  const derivedScenes = Math.max(1, Math.round(wantedShots / (sceneShotsMode === 'auto' ? 2.5 : sceneShotsMode)));
  const count = Math.trunc(shotCount === null || shotCount === undefined ? derivedScenes : Number(shotCount));
  if (!Number.isFinite(count) || count < 1 || count > 24) throw new Error('The script writer supports 1 to 24 scenes per run (raise seconds per shot or lower the target length).');
  const targetShots = sceneShotsMode === 1 ? count : Math.max(count, Math.min(60, wantedShots));
  const rounds = Math.max(0, Math.min(3, Math.trunc(Number(critiqueRounds ?? 1))));
  const threshold = Math.min(10, Math.max(1, Number(criticThreshold) || 7));
  const stage = (name, percent, message, extra = {}) => onStage?.({ stage: name, percent, message, ...extra });
  const extraCharacters = Array.isArray(characters) && characters.length ? `\nFixed cast to honour: ${JSON.stringify(characters)}` : '';
  const extraLocations = Array.isArray(locations) && locations.length ? `\nFixed locations to honour: ${JSON.stringify(locations)}` : '';

  stage('writer:plot', 4, 'Breaking the story…');
  const plotCheck = (value) => { if (!value || typeof value !== 'object' || !String(value.title || '').trim()) throw new Error('Plot JSON needs a title.'); };
  const lengthNote = sceneShotsMode === 1 ? `${count} scenes of about ${shotSeconds} seconds each` : `${count} scenes that become ${targetShots} shots of about ${shotSeconds} seconds each`;
  const pl = await askWriterJson(llm, PLOT_SYSTEM, `Premise: ${premise}\nDesired genre: ${genre || 'filmmaker choice'}\nTitle hint: ${title || '(invent one)'}\nFilm length: ${lengthNote}.\nRespond as JSON.`, PLOT_SCHEMA, { validate: plotCheck, maxTokens: 1600, temperature: 0.7, signal });
  const plot = { title: title || pl.title, genre: String(pl.genre || genre || 'drama'), logline: String(pl.logline || premise), theme: String(pl.theme || ''), tone: String(pl.tone || 'cinematic'), acts: Array.isArray(pl.acts) ? pl.acts.slice(0, 3) : [], beats: Array.isArray(pl.beats) ? pl.beats.slice(0, 12) : [] };

  stage('writer:cast', 12, 'Designing characters…');
  const castRaw = await askWriterJson(llm, CAST_SYSTEM, `Premise: ${premise}\nTitle: ${plot.title}\nGenre: ${plot.genre}\nPlot: ${JSON.stringify(plot)}${extraCharacters}\nCreate 2 to 4 characters. Respond as JSON.`, CAST_SCHEMA, { maxTokens: 1400, temperature: 0.65, signal });
  const cast = (Array.isArray(castRaw.characters) ? castRaw.characters : []).map((c) => ({
    name: String(c.name || '').trim(), role: String(c.role || 'supporting').trim(), description: String(c.description || '').trim(),
    arc: String(c.arc || '').trim(), voice: String(c.voice || '').trim(), visual: String(c.visual || c.description || '').trim(),
  })).filter((c) => c.name).slice(0, 5);
  if (!cast.length) cast.push({ name: 'The Protagonist', role: 'protagonist', description: 'A determined leading figure', arc: '', voice: '', visual: '' });

  stage('writer:world', 20, 'Building the locations and look…');
  const worldRaw = await askWriterJson(llm, WORLD_SYSTEM, `Premise: ${premise}\nTitle: ${plot.title}\nPlot: ${JSON.stringify(plot)}\nCharacters: ${JSON.stringify(cast)}${extraLocations}\nRespond as JSON.`, WORLD_SCHEMA, { maxTokens: 1400, temperature: 0.65, signal });
  const filmLocations = (Array.isArray(worldRaw.locations) ? worldRaw.locations : []).map((l) => ({
    name: String(l.name || '').trim(), description: String(l.description || '').trim(), look: String(l.look || '').trim(), sound: String(l.sound || '').trim(),
  })).filter((l) => l.name).slice(0, 6);
  if (!filmLocations.length) filmLocations.push({ name: 'Location', description: premise, look: '', sound: '' });
  const world = {
    visualStyle: String(worldRaw.visualStyle || 'Photorealistic cinematic live-action film, dramatic natural lighting, shallow depth of field, 35mm lens, fine film grain'),
    palette: String(worldRaw.palette || ''), soundWorld: String(worldRaw.soundWorld || ''), locations: filmLocations,
  };
  const bible = castBlock(plot, cast, world);

  stage('writer:outline', 28, `Outlining ${count} scenes…`);
  const outlineValidate = (value) => {
    if (!value || !Array.isArray(value.scenes) || value.scenes.length !== count) throw new Error(`Outline must contain exactly ${count} scenes.`);
    for (const scene of value.scenes) if (!String(scene?.actionSummary || scene?.title || '').trim()) throw new Error('Each outline scene needs an actionSummary.');
  };
  const coverageNote = sceneShotsMode === 1 ? '' : ` Each scene will be filmed as ${sceneShotsMode === 'auto' ? '2-3' : sceneShotsMode} shots (establishing, key action, reaction), so give each scene a strong visual setup, one clear key action and a reaction beat.`;
  const outlineRaw = await askWriterJson(llm, OUTLINE_SYSTEM, `${bible}\nPremise: ${premise}\nWrite exactly ${count} scenes (${count} sequential film scenes, each about ${shotSeconds} seconds of screen time per shot).${coverageNote} Use only the cast and locations above or add minimal new locations consistently. Respond as JSON with {"scenes":[...]} containing exactly ${count} items.`, OUTLINE_SCHEMA, { validate: outlineValidate, retries: 2, maxTokens: 2600, temperature: 0.7, signal });
  const outlineScenes = outlineRaw.scenes.slice(0, count).map((scene, index) => ({
    id: `scene-${String(index + 1).padStart(2, '0')}`, number: index + 1,
    title: String(scene.title || `Scene ${index + 1}`).trim(),
    intExt: /^int/i.test(String(scene.intExt || '')) ? 'INT' : 'EXT',
    location: String(scene.location || filmLocations[index % filmLocations.length].name).trim(),
    timeOfDay: String(scene.timeOfDay || 'DAY').trim(),
    characters: stringList(scene.characters).filter((name) => cast.some((c) => c.name.toLowerCase() === name.toLowerCase())),
    purpose: String(scene.purpose || '').trim(),
    actionSummary: String(scene.actionSummary || '').trim(),
    dialogueSummary: String(scene.dialogueSummary || '').trim(),
    camera: String(scene.camera || '').trim(),
    sound: String(scene.sound || '').trim(),
  }));
  for (const scene of outlineScenes) {
    scene.characters = scene.characters.map((name) => cast.find((c) => c.name.toLowerCase() === name.toLowerCase())?.name || name);
  }

  const screenplayStyle = (worldValue, plotValue) => `${worldValue.visualStyle}. Genre: ${plotValue.genre}. Tone: ${plotValue.tone}.`;
  const scenes = [];
  let previousTail = '';
  for (let index = 0; index < outlineScenes.length; index += 1) {
    const outline = outlineScenes[index];
    const percent = 34 + Math.round(((index + 0.35) / count) * 34);
    stage('writer:write', percent, `Writing scene ${index + 1}/${count}: ${outline.title}…`, { sceneIndex: index, sceneTotal: count });
    const user = `${bible}\nPrevious scene ended with: ${previousTail || '(this is the opening scene)'}\nScene ${index + 1} of ${count} outline:\n${JSON.stringify(outline)}\nWrite this scene now. Keep it shootable in ${shotSeconds} seconds. Respond as JSON.`;
    const raw = await askWriterJson(llm, WRITER_SYSTEM, user, SCENE_SCHEMA, { maxTokens: 1200, temperature: 0.78, signal });
    const scene = { ...outline, durationSeconds: shotSeconds, ...normalizeSceneFields(raw, { action: outline.actionSummary, camera: outline.camera, sound: { ambience: world.soundWorld, sfx: '', music: '' } }), score: null, rewriteCount: 0 };
    if (!scene.keyframePrompt) {
      scene.keyframePrompt = composeKeyframePrompt({ beat: `${sceneHeading(scene)}. ${scene.actionSummary}`, style: `${screenplayStyle(world, plot)}`, characters: cast.filter((c) => scene.characters.includes(c.name)), location: filmLocations.find((l) => l.name === scene.location) || null });
    }
    scene.characters = scene.dialogue.map((line) => line.speaker).filter((name) => name && cast.some((c) => c.name.toLowerCase() === name.toLowerCase())).reduce((list, name) => (list.includes(name) ? list : [...list, name]), [...scene.characters]);
    scenes.push(scene);
    previousTail = `${scene.action.split(/(?<=[.!?])\s+/).slice(-1)[0] || scene.action}${scene.dialogue.length ? ` / "${scene.dialogue[scene.dialogue.length - 1].line}"` : ''}`.slice(0, 320);
  }
  const revisions = [];
  const criticScores = {};
  if (rounds > 0) {
    stage('writer:critic', 70, 'Critiquing and rewriting weak scenes…');
    for (let index = 0; index < scenes.length; index += 1) {
      const scene = scenes[index];
      let critique;
      for (let round = 0; round <= rounds; round += 1) {
        const scorePrompt = `${bible}\nScene ${scene.id} (${sceneHeading(scene)}) — ${shotSeconds}s:\nAction: ${scene.action}\nDialogue: ${JSON.stringify(scene.dialogue)}\nCamera: ${scene.camera}\nSound: ${JSON.stringify(scene.sound)}\nReview it. Respond as JSON.`;
        critique = await askWriterJson(llm, CRITIC_SYSTEM, scorePrompt, CRITIC_SCHEMA, { maxTokens: 700, temperature: 0.25, signal });
        const score = Number.isFinite(Number(critique.score)) ? Math.max(0, Math.min(10, Number(critique.score))) : 7;
        scene.score = Math.round(score * 10) / 10;
        const needsRevision = (score < threshold || String(critique.verdict || '').toLowerCase() === 'revise') && round < rounds;
        if (!needsRevision) break;
        stage('writer:critic', 70 + Math.round(((index + 0.5) / scenes.length) * 14), `Revising ${scene.id} (score ${scene.score}/10)…`, { sceneIndex: index, sceneTotal: count });
        const issues = stringList(critique.issues);
        const suggestions = stringList(critique.suggestions);
        const rewrite = await askWriterJson(llm, WRITER_SYSTEM, `${bible}\nPrevious scene: ${scenes[index - 1]?.action?.slice(0, 400) || '(opening scene)'}\nRewrite scene ${scene.id} (${sceneHeading(scene)}, ${shotSeconds}s) fixing the critic's notes.\nOriginal action: ${scene.action}\nOriginal dialogue: ${JSON.stringify(scene.dialogue)}\nCritic issues: ${issues.join('; ')}\nSuggestions: ${suggestions.join('; ')}\nKeep the same dramatic purpose. Return the full improved scene JSON.`, SCENE_SCHEMA, { maxTokens: 1200, temperature: 0.72, signal });
        const rewritten = { ...scene, ...normalizeSceneFields(rewrite, scene), rewriteCount: scene.rewriteCount + 1 };
        revisions.push({ sceneId: scene.id, round: round + 1, scoreBefore: scene.score, issues, suggestions, rewritten: true });
        Object.assign(scene, rewritten);
        if (!scene.keyframePrompt) scene.keyframePrompt = composeKeyframePrompt({ beat: `${sceneHeading(scene)}. ${scene.action}`, style: screenplayStyle(world, plot), characters: cast.filter((c) => scene.characters.includes(c.name)), location: filmLocations.find((l) => l.name === scene.location) || null });
      }
      criticScores[scene.id] = scene.score;
    }
  } else {
    for (const scene of scenes) criticScores[scene.id] = null;
  }

  stage('writer:continuity', 86, 'Checking continuity…');
  let continuityReport = { issues: [], summary: 'No continuity issues reported.' };
  try {
    const summaryScenes = scenes.map((s) => ({ id: s.id, heading: sceneHeading(s), characters: s.characters, action: s.action, dialogue: s.dialogue }));
    const result = await askWriterJson(llm, CONTINUITY_SYSTEM, `${bible}\nScenes:\n${JSON.stringify(summaryScenes)}\nFind continuity problems only. Respond as JSON.`, CONTINUITY_SCHEMA, { maxTokens: 900, temperature: 0.2, signal });
    continuityReport = { issues: Array.isArray(result.issues) ? result.issues.filter((i) => i && String(i.problem || '').trim()) : [], summary: String(result.summary || '') };
  } catch (error) {
    continuityReport = { issues: [], summary: `Continuity LLM check skipped: ${error.message}` };
  }
  const fixReport = { fixed: [], unresolved: [] };
  if (continuityReport.issues.length) {
    stage('writer:continuity', 90, `Fixing ${continuityReport.issues.length} continuity issue(s)…`);
    for (const issue of continuityReport.issues.slice(0, 8)) {
      const scene = scenes.find((s) => s.id === issue.sceneId);
      if (!scene) { fixReport.unresolved.push(issue); continue; }
      try {
        const fixed = await askWriterJson(llm, WRITER_SYSTEM, `${bible}\nFix the continuity problem in scene ${scene.id} (${sceneHeading(scene)}).\nProblem: ${issue.problem}\nSuggested fix: ${issue.fix || ''}\nCurrent scene: ${JSON.stringify({ action: scene.action, dialogue: scene.dialogue, camera: scene.camera, sound: scene.sound, keyframePrompt: scene.keyframePrompt })}\nReturn the corrected scene JSON.`, SCENE_SCHEMA, { maxTokens: 1200, temperature: 0.5, signal });
        Object.assign(scene, normalizeSceneFields(fixed, scene));
        fixReport.fixed.push({ sceneId: scene.id, problem: String(issue.problem) });
      } catch (error) {
        fixReport.unresolved.push({ ...issue, error: error.message });
      }
    }
  }

  stage('writer:format', 96, 'Formatting the screenplay and shot plan…');
  const screenplay = {
    schema: 'content-engine/v4-screenplay', createdAt: new Date().toISOString(), brief: premise,
    title: plot.title, genre: plot.genre, style: screenplayStyle(world, plot), logline: plot.logline, theme: plot.theme, tone: plot.tone,
    aspectRatio, acts: plot.acts, beats: plot.beats,
    characters: cast, locations: filmLocations, world,
    scenes, revisions, criticScores, continuityReport, fixReport,
    shotPlan: { sceneShots: sceneShotsMode, targetShots },
    durationSeconds: scenes.reduce((sum, scene) => sum + scene.durationSeconds, 0),
    writer: { provider: llm.provider || 'local', model: llm.model || 'local' },
  };
  screenplay.scriptText = formatScreenplay(screenplay);
  const spec = buildFilmSpecFromScreenplay(screenplay, { continuity, quality, takes, seed, aspectRatio, sceneShots: sceneShotsMode, targetShots });
  screenplay.durationSeconds = spec.shots.reduce((sum, shot) => sum + shot.seconds, 0);
  screenplay.shotPlan.shots = spec.shots.length;
  stage('writer:done', 100, `Screenplay ready: ${scenes.length} scenes → ${spec.shots.length} shots, ${screenplay.durationSeconds}s.`);
  return { screenplay, spec };
}

/** Deterministic offline writer used by tests and as a fallback probe. */
export function createMockWriterLLM({ criticScore = 8, criticSequence = null, continuityIssues = [] } = {}) {
  let criticCalls = 0;
  return {
    provider: 'mock', model: 'mock-writer', baseUrl: 'mock', async complete(system, user) {
      const text = String(user || '');
      const countMatch = text.match(/Write exactly (\d+) scenes/i) || text.match(/(\d+) scenes/);
      if (/story architect/i.test(system)) {
        return JSON.stringify({ title: 'The Lantern', genre: 'drama', logline: 'A keeper faces the storm of his life.', theme: 'duty and hope', tone: 'tense, intimate', acts: [{ name: 'Act I', purpose: 'setup' }, { name: 'Act II', purpose: 'escalation' }, { name: 'Act III', purpose: 'resolution' }], beats: [{ summary: 'Storm rises' }, { summary: 'Keeper acts' }, { summary: 'Light holds' }] });
      }
      if (/character designer/i.test(system)) {
        return JSON.stringify({ characters: [
          { name: 'Keeper', role: 'protagonist', description: 'Weathered lighthouse keeper', arc: 'From fear to resolve', voice: 'quiet, clipped', visual: 'yellow oilskin coat, grey beard' },
          { name: 'The Stranger', role: 'supporting', description: 'A shipwreck survivor', arc: 'Learns to trust', voice: 'breathless', visual: 'soaked dark coat' },
        ] });
      }
      if (/production designer/i.test(system)) {
        return JSON.stringify({ visualStyle: 'Photorealistic film, stormy dusk, 35mm', palette: 'slate blue and amber', soundWorld: 'wind, waves, distant horn', locations: [{ name: 'Lighthouse lantern room', description: 'Iron stairs, glowing lamp', look: 'amber practical light', sound: 'wind against glass' }] });
      }
      if (/scene outliner/i.test(system)) {
        const count = Math.max(1, Number(countMatch?.[1] || 4));
        const scenes = Array.from({ length: count }, (_, i) => ({ title: `Beat ${i + 1}`, intExt: i % 2 ? 'INT' : 'EXT', location: 'Lighthouse lantern room', timeOfDay: i % 2 ? 'NIGHT' : 'DUSK', characters: ['Keeper'], purpose: `Advance beat ${i + 1}`, actionSummary: `The keeper takes step ${i + 1} as the storm grows.`, dialogueSummary: i === 1 ? 'Keeper speaks' : '', camera: 'slow push-in', sound: 'wind and waves' }));
        return JSON.stringify({ scenes });
      }
      if (/ruthless script critic/i.test(system)) {
        const value = criticSequence && criticSequence.length ? criticSequence[Math.min(criticCalls, criticSequence.length - 1)] : criticScore;
        criticCalls += 1;
        return JSON.stringify({ score: value, story: value, dialogue: value, visual: value, audio: value, verdict: value >= 7 ? 'pass' : 'revise', issues: value >= 7 ? [] : ['dialogue is flat'], suggestions: value >= 7 ? [] : ['sharpen the line and add a physical obstacle'] });
      }
      if (/continuity supervisor/i.test(system)) {
        return JSON.stringify({ issues: continuityIssues, summary: continuityIssues.length ? 'issues found' : 'consistent' });
      }
      return JSON.stringify({
        action: 'The keeper braces against the wind and crosses the lantern room.',
        dialogue: [{ speaker: 'Keeper', line: 'The light must not die.' }],
        camera: 'slow handheld push-in',
        sound: { ambience: 'wind and rain', sfx: 'door hinge creak', music: 'low sustained strings' },
        keyframePrompt: 'Stormy lighthouse lantern room at dusk, keeper in yellow oilskin coat, amber lamp glow, 35mm film still',
        lastFramePrompt: '',
      });
    },
  };
}

/**
 * Service wrapper used by the API: prefers the bundled llama.cpp writer pack when installed
 * (unless an explicit CONTENT_ENGINE_WRITER_* / NOVEL_LLM_* endpoint is set), then falls back
 * to auto-detected local Ollama / LM Studio / llama-server.
 */
export function createWriterService({ env = process.env, fetchImpl = (...args) => fetch(...args), managedWriter = null, managedModel = 'qwen3-8b' } = {}) {
  const explicitBaseUrl = () => env.CONTENT_ENGINE_WRITER_BASE_URL || env.NOVEL_LLM_BASE_URL || '';

  async function managedInstalled() {
    if (!managedWriter || explicitBaseUrl()) return false;
    try { return await managedWriter.installed(); } catch { return false; }
  }

  return {
    async status() {
      if (await managedInstalled()) {
        const state = managedWriter.state?.() || {};
        return {
          available: true, managed: true, provider: 'llama.cpp', model: state.model || managedWriter.model || managedModel,
          baseUrl: state.baseUrl || 'bundled', models: [state.model || managedWriter.model || managedModel], running: Boolean(state.running),
        };
      }
      const detected = await detectWriterLLM({ env, fetchImpl });
      return detected.available
        ? { available: true, managed: false, provider: detected.provider, model: detected.model, baseUrl: detected.baseUrl, models: detected.models || [] }
        : { available: false, managed: false, reason: detected.reason, checked: detected.checked || [] };
    },
    async generate(options = {}) {
      let llm = null;
      if (await managedInstalled()) {
        const started = await managedWriter.ensureStarted({ onStage: options.onStage });
        const model = started.model || managedWriter.model || managedModel;
        llm = createOpenAICompatibleLLM({
          baseUrl: `${String(started.baseUrl).replace(/\/$/, '')}/v1`, model, fetchImpl, timeoutMs: 300000, adapter: 'llama.cpp',
        });
        llm.provider = 'llama.cpp';
      } else {
        const detected = await detectWriterLLM({ env, fetchImpl });
        if (!detected.available) throw new Error(detected.reason);
        llm = detected.llm;
      }
      try {
        return await generateScreenplay({ ...options, llm });
      } finally {
        managedWriter?.scheduleStop?.();
      }
    },
    async stop() {
      return managedWriter?.stop ? managedWriter.stop() : { stopped: false };
    },
  };
}
