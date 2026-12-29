import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ASPECT_RATIOS, buildPlannerPrompt, composeKeyframePrompt, composeShotPrompt, extractDialogue, parsePlannerJson,
  planFilm, planFilmDeterministic, splitBeats, validateFilmSpec,
} from '../server/story.mjs';

test('planFilmDeterministic turns a brief into a validated mixed cut/continuous shot list', () => {
  const brief = 'A lighthouse stands on a stormy coast at dusk. The keeper climbs the stairs. At the lantern room he whispers "The light must not die." Thunder rolls over the waves.';
  const spec = planFilmDeterministic({ brief, aspectRatio: '9:16', targetSeconds: 20, secondsPerShot: 5, seed: 7, characters: [{ name: 'Keeper', description: 'weathered man in a yellow oilskin coat' }] });
  assert.equal(spec.schema, 'content-engine/v4-film-spec');
  assert.equal(spec.aspectRatio, '9:16');
  assert.equal(spec.shots.length, 4);
  assert.deepEqual(spec.shots.map((shot) => shot.mode), ['i2v', 'continuous', 'i2v', 'continuous']);
  assert.deepEqual(spec.shots.map((shot) => shot.seed), [7, 7926, 15845, 23764]);
  assert.deepEqual(spec.shots.map((shot) => shot.id), ['shot-01', 'shot-02', 'shot-03', 'shot-04']);
  assert.equal(spec.shots[0].width, 704);
  assert.equal(spec.shots[0].height, 1280);
  assert.equal(spec.shots[2].dialogue, 'The light must not die.');
  assert.match(spec.shots[0].keyframePrompt, /Keeper: weathered man in a yellow oilskin coat/);
  assert.match(spec.shots[1].prompt, /Audio:/);
  assert.match(spec.shots[3].sfx, /thunder/);
  assert.equal(spec.targetSeconds, 20);
  assert.ok(spec.shots.every((shot) => shot.prompt.length > 40 && shot.keyframePrompt.length > 40));
  assert.equal(splitBeats(brief).length, 4);
});

test('planFilmDeterministic expands a one-sentence brief into distinct progressive scene steps', () => {
  const brief = 'A lone climber crosses a snow ridge at sunrise.';
  const spec = planFilmDeterministic({ brief, targetSeconds: 20, secondsPerShot: 5 });
  assert.equal(spec.shots.length, 4);
  assert.match(spec.shots[0].keyframePrompt, /Establishing wide shot \(at sunrise\): A lone climber is seen approaching a snow ridge/);
  assert.match(spec.shots[1].keyframePrompt, /Medium shot \(at sunrise\): A lone climber reaches a snow ridge/);
  assert.match(spec.shots[2].keyframePrompt, /Key action: A lone climber crosses a snow ridge at sunrise/);
  assert.match(spec.shots[3].keyframePrompt, /Reaction shot \(at sunrise\): A lone climber reacts in the moment after/);
  assert.equal(new Set(spec.shots.map((shot) => shot.keyframePrompt)).size, 4, 'every shot must describe a different step');
  assert.equal(spec.shots.filter((shot) => /crosses a snow ridge/.test(shot.prompt)).length, 1, 'the original action is not repeated in every shot');
  assert.equal(spec.aspectRatio, '16:9');
  assert.deepEqual([spec.shots[0].width, spec.shots[0].height], ASPECT_RATIOS['16:9']);
  const five = planFilmDeterministic({ brief, shotCount: 5, secondsPerShot: 5 });
  assert.equal(five.shots.length, 5);
  assert.equal(new Set(five.shots.map((shot) => shot.keyframePrompt)).size, 5);
  assert.match(five.shots[2].prompt, /Key action: A lone climber crosses a snow ridge at sunrise/);
  assert.match(five.shots[3].prompt, /Reaction shot/);
  assert.match(five.shots[4].prompt, /Final wide shot \(at sunrise\)/);
});

test('compound actions become separate beats with inherited subjects', () => {
  const brief = 'The lighthouse keeper climbs the stairs, opens the lantern room door and whispers "The light must not die."';
  const spec = planFilmDeterministic({ brief, shotCount: 3, secondsPerShot: 5 });
  assert.equal(spec.shots.length, 3);
  assert.match(spec.shots[0].keyframePrompt, /Establishing wide shot: The lighthouse keeper climbs the stairs/);
  assert.match(spec.shots[1].keyframePrompt, /Wide shot: The lighthouse keeper opens the lantern room door/);
  assert.match(spec.shots[2].keyframePrompt, /Final wide shot: The lighthouse keeper whispers "The light must not die\."/);
  assert.equal(spec.shots[0].dialogue, '');
  assert.equal(spec.shots[2].dialogue, 'The light must not die.');
  assert.equal(spec.shots[1].dialogue, '');
});

test('more sentences than shots are grouped instead of dropped', () => {
  const brief = 'One. Two. Three. Four. Five. Six.';
  const spec = planFilmDeterministic({ brief, shotCount: 2, secondsPerShot: 5 });
  assert.equal(spec.shots.length, 2);
  const texts = spec.shots.map((shot) => shot.keyframePrompt.split('. Photorealistic')[0]);
  assert.match(texts[0], /One, then two, then three\./);
  assert.match(texts[1], /Four, then five, then six\./);
  assert.notEqual(texts[0], texts[1]);
});

test('planner supports long-form films, shot-flow modes and DFR quality', () => {
  const long = planFilmDeterministic({ brief: 'A lone climber crosses a snow ridge at sunrise.', targetSeconds: 300, secondsPerShot: 5 });
  assert.equal(long.shots.length, 60);
  assert.equal(long.targetSeconds, 300);
  assert.equal(long.fps, 24);

  const continuous = planFilmDeterministic({ brief: 'A. B. C. D.', shotCount: 4, secondsPerShot: 4, continuity: 'continuous' });
  assert.deepEqual(continuous.shots.map((shot) => shot.mode), ['i2v', 'continuous', 'continuous', 'continuous']);
  const cuts = planFilmDeterministic({ brief: 'A. B. C. D.', shotCount: 4, secondsPerShot: 4, continuity: 'cuts' });
  assert.deepEqual(cuts.shots.map((shot) => shot.mode), ['i2v', 'i2v', 'i2v', 'i2v']);

  const dfr48 = planFilmDeterministic({ brief: 'A. B.', shotCount: 2, secondsPerShot: 5, quality: 'dfr48' });
  assert.equal(dfr48.fps, 48);
  assert.ok(dfr48.shots.every((shot) => shot.quality === 'dfr48'));
  const dfr24 = planFilmDeterministic({ brief: 'A. B.', shotCount: 2, secondsPerShot: 5, quality: 'dfr' });
  assert.equal(dfr24.fps, 24);
  assert.ok(dfr24.shots.every((shot) => shot.quality === 'dfr'));

  assert.throws(() => planFilmDeterministic({ brief: 'A.', continuity: 'bogus' }), /Unknown continuity/);
  assert.throws(() => planFilmDeterministic({ brief: 'A.', quality: 'ultra' }), /Unknown quality/);
  assert.throws(() => validateFilmSpec({ shots: [{ prompt: 'x', mode: 'flf2v', lastFramePrompt: 'y', quality: 'dfr' }] }), /only supported for i2v/);
  assert.throws(() => validateFilmSpec({ shots: [{ prompt: 'x' }, { prompt: 'y', mode: 'continuous', lastFramePrompt: 'z', quality: 'dfr' }] }), /only supported for i2v/);
});

test('validateFilmSpec enforces the LTX shot rules', () => {
  const base = { title: 'Test', shots: [{ prompt: 'A shot', seconds: 5, mode: 'i2v' }] };
  const normalized = validateFilmSpec(base);
  assert.equal(normalized.fps, 24);
  assert.equal(normalized.shots[0].id, 'shot-01');
  assert.equal(normalized.shots[0].width, 1280);
  assert.equal(normalized.shots[0].height, 704);
  assert.throws(() => validateFilmSpec({ shots: [] }), /at least one shot/);
  assert.throws(() => validateFilmSpec({ aspectRatio: '99:1', shots: [{ prompt: 'x' }] }), /Unsupported aspectRatio/);
  assert.throws(() => validateFilmSpec({ shots: [{ prompt: 'x', mode: 'bogus' }] }), /unknown mode/);
  assert.throws(() => validateFilmSpec({ shots: [{ prompt: 'x', mode: 'continuous' }] }), /first shot cannot use continuous/);
  assert.throws(() => validateFilmSpec({ shots: [{ prompt: 'x' }, { prompt: 'y', mode: 'flf2v' }] }), /requires lastFramePrompt/);
  assert.throws(() => validateFilmSpec({ shots: [{ prompt: 'x' }, { prompt: 'y', id: 'shot-01' }] }), /Duplicate shot id/);
  assert.throws(() => validateFilmSpec({ shots: [{ prompt: 'x', width: 1000, height: 576 }] }), /multiples of 32/);
  assert.throws(() => validateFilmSpec({ shots: [{ prompt: '   ' }] }), /prompt is required/);
  assert.equal(validateFilmSpec({ shots: [{ prompt: 'x', seconds: 99 }] }).shots[0].seconds, 15);
});

test('composeShotPrompt carries visible action, cast and audio direction', () => {
  const prompt = composeShotPrompt({
    beat: 'The keeper pushes the heavy door open', style: 'Neo-noir', dialogue: 'Hello?', sfx: 'door hinge creak',
    ambience: 'rain on stone', musicMood: 'low cello', characters: [{ name: 'Keeper', description: 'old man' }],
  });
  assert.match(prompt, /The keeper pushes the heavy door open/);
  assert.match(prompt, /Featuring: Keeper \(old man\)/);
  assert.match(prompt, /the character says "Hello\?"/);
  assert.match(prompt, /rain on stone; door hinge creak; the character says "Hello\?"; low cello/);
  const keyframe = composeKeyframePrompt({ beat: 'Wide shot', style: 'Neo-noir', location: { name: 'Tower', description: 'stone lighthouse' } });
  assert.match(keyframe, /Tower: stone lighthouse/);
  assert.match(keyframe, /Cinematic film still/);
});

test('extractDialogue reads straight and curly quotes; parsePlannerJson unwraps fences', () => {
  assert.equal(extractDialogue('He shouts "Run now!" and then \u201cStay close\u201d quietly.'), 'Run now! Stay close');
  assert.equal(extractDialogue('No speech here.'), '');
  assert.deepEqual(parsePlannerJson('Here you go:\n```json\n{"title":"T","shots":[]}\n```'), { title: 'T', shots: [] });
  assert.match(buildPlannerPrompt({ brief: 'A stormy lighthouse' }), /Brief: A stormy lighthouse/);
});

test('planFilm uses an LLM response when valid and falls back deterministically when it fails', async () => {
  const llmPlan = {
    title: 'LLM Film', aspectRatio: '1:1',
    shots: [{ id: 'a', mode: 'i2v', seconds: 6, prompt: 'A lighthouse in a storm', keyframePrompt: 'Lighthouse still' }],
  };
  const viaLlm = await planFilm({ brief: 'A stormy lighthouse', llm: async () => `\`\`\`json\n${JSON.stringify(llmPlan)}\n\`\`\`` });
  assert.equal(viaLlm.planner, 'llm');
  assert.equal(viaLlm.title, 'LLM Film');
  assert.deepEqual([viaLlm.shots[0].width, viaLlm.shots[0].height], [768, 768]);
  const fallback = await planFilm({ brief: 'A stormy lighthouse at dusk.', llm: async () => { throw new Error('llama.cpp is not installed'); } });
  assert.equal(fallback.planner, 'deterministic');
  assert.match(fallback.plannerNote, /llama\.cpp is not installed/);
  assert.equal(fallback.shots.length, 4);
  const invalid = await planFilm({ brief: 'A stormy lighthouse at dusk.', shotCount: 2, llm: async () => 'not json at all' });
  assert.equal(invalid.planner, 'deterministic');
  assert.equal(invalid.shots.length, 2);
});
