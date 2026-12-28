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

test('planFilmDeterministic expands a one-sentence brief across the requested shot count', () => {
  const spec = planFilmDeterministic({ brief: 'A lone climber crosses a snow ridge at sunrise.', targetSeconds: 20, secondsPerShot: 5 });
  assert.equal(spec.shots.length, 4);
  assert.match(spec.shots[0].prompt, /lone climber crosses a snow ridge/);
  assert.match(spec.shots[1].prompt, /Wide shot continuing the action/);
  assert.match(spec.shots[2].prompt, /Medium shot/);
  assert.match(spec.shots[3].prompt, /Close-up detail shot/);
  assert.equal(spec.aspectRatio, '16:9');
  assert.deepEqual([spec.shots[0].width, spec.shots[0].height], ASPECT_RATIOS['16:9']);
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
