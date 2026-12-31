import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildFilmSpecFromScreenplay, createMockWriterLLM, createOllamaLLM, createOpenAICompatibleLLM,
  createWriterService, detectWriterLLM, formatScreenplay, generateScreenplay, isLoopbackUrl, parseWriterJson, stripHarmony,
} from '../server/screenplay.mjs';

test('screenplay writer enforces loopback-only writer endpoints', async () => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:11434'), true);
  assert.equal(isLoopbackUrl('http://localhost:1234/v1'), true);
  assert.equal(isLoopbackUrl('http://[::1]:8080/v1'), true);
  assert.equal(isLoopbackUrl('https://api.openai.com/v1'), false);
  assert.equal(isLoopbackUrl('http://192.168.1.20:11434'), false);
  assert.equal(isLoopbackUrl('file:///C:/models'), false);
  assert.throws(() => createOpenAICompatibleLLM({ baseUrl: 'https://api.openai.com/v1', model: 'gpt' }), /not a loopback address/);
  assert.throws(() => createOllamaLLM({ baseUrl: 'http://example.com:11434', model: 'qwen3:8b' }), /not a loopback address/);

  const blocked = await detectWriterLLM({ env: { CONTENT_ENGINE_WRITER_BASE_URL: 'https://api.openai.com/v1' }, fetchImpl: async () => { throw new Error('must not fetch'); } });
  assert.equal(blocked.available, false);
  assert.match(blocked.reason, /not a loopback address/);
});

test('screenplay writer parses fenced JSON and strips model thinking/harmony markers', () => {
  assert.equal(stripHarmony('<think>plan</think>{"a":1}'), '{"a":1}');
  assert.equal(stripHarmony('reasoning<|channel|>final<|message|>{"a":2}'), '{"a":2}');
  assert.deepEqual(parseWriterJson('Here you go:\n```json\n{"title":"Lantern"}\n```'), { title: 'Lantern' });
  assert.deepEqual(parseWriterJson('prefix {"title":"Dock","scenes":[]} suffix'), { title: 'Dock', scenes: [] });
  assert.deepEqual(parseWriterJson('{"title":"Cut Short","scenes":[{"title":"One"'), { title: 'Cut Short', scenes: [{ title: 'One' }] });
  assert.deepEqual(parseWriterJson('{"scenes":[{"title":"A"},{"title":"B"'), { scenes: [{ title: 'A' }, { title: 'B' }] });
  assert.throws(() => parseWriterJson('no json here'), /did not return valid JSON/);
});

test('writer detection finds local Ollama / LM Studio / llama-server adapters', async () => {
  const calls = [];
  const fetchOllama = async (url) => {
    calls.push(url);
    if (url === 'http://127.0.0.1:11434/api/tags') return { ok: true, json: async () => ({ models: [{ name: 'nomic-embed-text' }, { name: 'glm-5.2:cloud', remote_host: 'https://ollama.com:443' }, { name: 'qwen3:8b' }] }) };
    if (url === 'http://127.0.0.1:11434/api/chat') return { ok: true, json: async () => ({ message: { content: '{"ok":true}' } }) };
    throw new Error(`unexpected ${url}`);
  };
  const ollama = await detectWriterLLM({ env: {}, fetchImpl: fetchOllama });
  assert.equal(ollama.available, true);
  assert.equal(ollama.provider, 'ollama');
  assert.equal(ollama.model, 'qwen3:8b');
  assert.deepEqual(ollama.models, ['qwen3:8b'], 'cloud and embedding models must be excluded');
  assert.equal(await ollama.llm.complete('sys', 'user'), '{"ok":true}');
  assert.ok(calls.includes('http://127.0.0.1:11434/api/chat'));

  const fetchStudio = async (url) => {
    if (url.endsWith(':1234/v1/models')) return { ok: true, json: async () => ({ data: [{ id: 'local-model' }] }) };
    if (url.endsWith(':1234/v1/chat/completions')) return { ok: true, json: async () => ({ choices: [{ message: { content: '{"ok":true}' } }] }) };
    throw new Error('connection refused');
  };
  const studio = await detectWriterLLM({ env: {}, fetchImpl: fetchStudio });
  assert.equal(studio.available, true);
  assert.equal(studio.provider, 'lm-studio');
  assert.equal(studio.baseUrl, 'http://127.0.0.1:1234/v1');
  assert.equal(studio.model, 'local-model');

  const explicit = await detectWriterLLM({
    env: { CONTENT_ENGINE_WRITER_BASE_URL: 'http://127.0.0.1:9999', CONTENT_ENGINE_WRITER_MODEL: 'my-model' },
    fetchImpl: async (url) => url === 'http://127.0.0.1:9999/v1/models'
      ? { ok: true, json: async () => ({ data: [{ id: 'other' }, { id: 'my-model' }] }) }
      : { ok: false, status: 404 },
  });
  assert.equal(explicit.available, true);
  assert.equal(explicit.model, 'my-model');
  assert.equal(explicit.baseUrl, 'http://127.0.0.1:9999/v1');

  const none = await detectWriterLLM({ env: {}, fetchImpl: async () => { throw new Error('refused'); } });
  assert.equal(none.available, false);
  assert.deepEqual(none.checked, ['http://127.0.0.1:11434', 'http://127.0.0.1:1234/v1', 'http://127.0.0.1:8080/v1']);
});

test('local writer agents produce a validated screenplay and FilmSpec', async () => {
  const stages = [];
  const result = await generateScreenplay({
    brief: 'A lighthouse keeper weathers the worst storm in fifty years.',
    title: 'The Lantern', genre: 'drama', targetSeconds: 20, secondsPerShot: 5, shotCount: 4,
    llm: createMockWriterLLM(), onStage: (event) => stages.push(event.stage),
  });
  assert.equal(result.screenplay.schema, 'content-engine/v4-screenplay');
  assert.equal(result.screenplay.title, 'The Lantern');
  assert.equal(result.screenplay.scenes.length, 4);
  assert.equal(result.screenplay.characters.length, 2);
  assert.equal(result.screenplay.scenes[0].id, 'scene-01');
  assert.deepEqual(result.screenplay.scenes.map((scene) => scene.score), [8, 8, 8, 8]);
  assert.equal(result.screenplay.durationSeconds, 20);
  assert.match(result.screenplay.scriptText, /THE LANTERN/);
  assert.match(result.screenplay.scriptText, /EXT\. LIGHTHOUSE LANTERN ROOM - DUSK/);
  assert.match(result.screenplay.scriptText, /KEEPER\nThe light must not die\./);
  assert.deepEqual([...new Set(stages)], ['writer:plot', 'writer:cast', 'writer:world', 'writer:outline', 'writer:write', 'writer:critic', 'writer:continuity', 'writer:format', 'writer:done']);
  assert.equal(stages.filter((stage) => stage === 'writer:write').length, 4);
  assert.equal(result.spec.shots.length, 4);
  assert.equal(result.spec.characters.find((c) => c.name === 'Keeper').description.includes('yellow oilskin coat'), true);
  assert.equal(result.spec.shots[1].mode, 'continuous');
  assert.equal(result.spec.shots[1].dialogue, 'The light must not die.');
  assert.equal(result.spec.shots.every((shot) => shot.width === 1280 && shot.height === 704), true);
  assert.equal(parseWriterJson(JSON.stringify({ ok: 1 })).ok, 1);
  assert.equal(formatScreenplay(result.screenplay).includes('FADE OUT.'), true);
});

test('critic loop rewrites weak scenes and continuity issues are fixed', async () => {
  let critic = 0;
  const llm = createMockWriterLLM({
    criticSequence: [5, 9],
    continuityIssues: [{ sceneId: 'scene-02', problem: 'Keeper wears the wrong coat', fix: 'Restore the yellow oilskin coat.' }],
  });
  const originalComplete = llm.complete;
  llm.complete = async (system, user, opts) => {
    if (/ruthless script critic/i.test(system)) critic += 1;
    const text = await originalComplete(system, user, opts);
    if (/continuity supervisor/i.test(system)) return text;
    return text;
  };
  const result = await generateScreenplay({ brief: 'A storm traps a keeper.', shotCount: 2, secondsPerShot: 5, llm, critiqueRounds: 1, criticThreshold: 7 });
  assert.equal(critic, 3, 'critic should score each scene, plus a second pass after the rewrite');
  assert.equal(result.screenplay.scenes[0].score, 9);
  assert.equal(result.screenplay.scenes[0].rewriteCount, 1);
  assert.equal(result.screenplay.revisions.length, 1);
  assert.equal(result.screenplay.revisions[0].scoreBefore, 5);
  assert.equal(result.screenplay.fixReport.fixed.length, 1);
  assert.equal(result.screenplay.fixReport.fixed[0].sceneId, 'scene-02');
  assert.equal(result.screenplay.continuityReport.summary, 'issues found');
});

test('screenplay writer validates inputs and enforces scene limits', async () => {
  await assert.rejects(() => generateScreenplay({ brief: '', llm: createMockWriterLLM() }), /story brief is required/);
  await assert.rejects(() => generateScreenplay({ brief: 'x', llm: {} }), /local writer LLM is required/);
  await assert.rejects(() => generateScreenplay({ brief: 'x', shotCount: 25, llm: createMockWriterLLM() }), /1 to 24 scenes/);
  const offline = async () => { throw new Error('offline'); };
  const missing = createWriterService({ env: {}, fetchImpl: offline });
  await assert.rejects(() => missing.generate({ brief: 'x' }), /No local writer model found/);
  assert.deepEqual((await missing.status()).checked, ['http://127.0.0.1:11434', 'http://127.0.0.1:1234/v1', 'http://127.0.0.1:8080/v1']);
  const service = createWriterService({ env: { CONTENT_ENGINE_WRITER_BASE_URL: 'http://127.0.0.1:11434', CONTENT_ENGINE_WRITER_MODEL: 'qwen3:8b' }, fetchImpl: offline });
  assert.equal((await service.status()).available, false);
  assert.match((await service.status()).reason, /not reachable/);
  await assert.rejects(() => service.generate({ brief: 'x' }), /not reachable/);
});

test('FilmSpec conversion honours continuity modes and quality settings', () => {
  const screenplay = {
    title: 'Test', genre: 'thriller', style: 'Noir film, wet streets, 35mm',
    characters: [{ name: 'A', description: 'detective', visual: 'trench coat' }, { name: 'B', description: 'witness', visual: 'red scarf' }],
    locations: [{ name: 'Dock', description: 'foggy pier', look: 'sodium lamps' }],
    scenes: [
      { id: 'scene-01', title: 'One', intExt: 'EXT', location: 'Dock', timeOfDay: 'NIGHT', characters: ['A'], action: 'A steps onto the pier.', dialogue: [{ speaker: 'A', line: 'Hello?' }], camera: 'wide', sound: { ambience: 'fog horn', sfx: 'footsteps', music: 'low pulse' }, keyframePrompt: '', lastFramePrompt: '' },
      { id: 'scene-02', title: 'Two', intExt: 'EXT', location: 'Dock', timeOfDay: 'NIGHT', characters: ['A', 'B'], action: 'B turns and runs.', dialogue: [], camera: 'tracking', sound: { ambience: 'fog horn', sfx: 'splash', music: 'strings' }, keyframePrompt: 'custom frame', lastFramePrompt: 'last frame' },
    ],
  };
  assert.deepEqual(buildFilmSpecFromScreenplay(screenplay, { continuity: 'continuous' }).shots.map((shot) => shot.mode), ['i2v', 'continuous']);
  assert.deepEqual(buildFilmSpecFromScreenplay(screenplay, { continuity: 'cuts' }).shots.map((shot) => shot.mode), ['i2v', 'i2v']);
  assert.deepEqual(buildFilmSpecFromScreenplay(screenplay, { continuity: 'mixed' }).shots.map((shot) => shot.mode), ['i2v', 'continuous']);
  const dfr = buildFilmSpecFromScreenplay(screenplay, { quality: 'dfr48', aspectRatio: '9:16' });
  assert.equal(dfr.fps, 48);
  assert.equal(dfr.shots[1].lastFramePrompt, '', 'DFR continuous shots must not pass a last frame');
  assert.equal(dfr.shots[1].keyframePrompt, 'custom frame');
  assert.equal(dfr.shots[0].lastFramePrompt, '');
  const standard = buildFilmSpecFromScreenplay(screenplay, { quality: 'standard', aspectRatio: '9:16' });
  assert.deepEqual([standard.shots[0].width, standard.shots[0].height], [704, 1280]);
  assert.equal(standard.shots[1].keyframePrompt, 'custom frame');
  assert.match(standard.shots[0].prompt, /Hello\?/);
  assert.match(standard.shots[0].prompt, /Camera: wide/);
});
