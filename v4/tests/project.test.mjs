import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createProjectStore, slugifyTitle } from '../server/project.mjs';
import { planFilmDeterministic } from '../server/story.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

async function tempStore(t) {
  const temporary = await mkdtemp(path.join(root, 'diagnostics', 'v4-project-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  return { temporary, store: createProjectStore({ dataRoot: temporary }) };
}

test('createProject stores a planned film under projects/<id> with production folders', async (t) => {
  const { store } = await tempStore(t);
  const spec = planFilmDeterministic({ brief: 'A lighthouse on a stormy coast. The keeper climbs the stairs.', targetSeconds: 15, secondsPerShot: 5 });
  const project = await store.createProject(spec, { id: 'lighthouse-test', createdAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(project.schema, 'content-engine/v4-project');
  assert.equal(project.id, 'lighthouse-test');
  assert.equal(project.status, 'planned');
  assert.equal(project.spec.shots.length, 3);
  const paths = store.paths('lighthouse-test');
  for (const dir of [paths.shotsDir, paths.rendersDir, paths.audioDir, paths.deliveryDir]) assert.equal(existsSync(dir), true, `${dir} should exist`);
  const onDisk = JSON.parse(await readFile(paths.spec, 'utf8'));
  assert.equal(onDisk.spec.title, spec.title);
  assert.equal(onDisk.createdAt, '2026-01-01T00:00:00.000Z');
  await assert.rejects(store.createProject(spec, { id: 'lighthouse-test' }), /already exists/);
});

test('projects can be listed, loaded, updated and removed', async (t) => {
  const { store } = await tempStore(t);
  const spec = planFilmDeterministic({ brief: 'A climber crosses a snow ridge at sunrise.', shotCount: 2, secondsPerShot: 5 });
  const first = await store.createProject({ ...spec, title: 'Snow Ridge' }, { createdAt: '2026-01-01T00:00:00.000Z' });
  const second = await store.createProject({ ...spec, title: 'Snow Ridge' }, { createdAt: '2026-01-02T00:00:00.000Z' });
  assert.match(first.id, /^snow-ridge-[a-f0-9]{8}$/);
  assert.notEqual(first.id, second.id);
  const loaded = await store.getProject(first.id);
  assert.equal(loaded.id, first.id);
  const saved = await store.saveProject(first.id, { ...loaded, status: 'generating', shots: { 'shot-01': { promptId: 'p1' } } }, { updatedAt: '2026-01-03T00:00:00.000Z' });
  assert.equal(saved.status, 'generating');
  assert.equal(saved.updatedAt, '2026-01-03T00:00:00.000Z');
  const listed = await store.listProjects();
  assert.equal(listed.length, 2);
  assert.ok(listed.some((item) => item.id === second.id));
  const reread = await store.getProject(first.id);
  assert.equal(reread.shots['shot-01'].promptId, 'p1');
  await store.removeProject(first.id);
  assert.equal(existsSync(store.paths(first.id).root), false);
  await assert.rejects(store.getProject(first.id), /was not found/);
  assert.equal((await store.listProjects()).length, 1);
});

test('project ids are validated to keep storage inside the projects folder', async (t) => {
  const { store } = await tempStore(t);
  const spec = planFilmDeterministic({ brief: 'A short scene.', shotCount: 1, secondsPerShot: 4 });
  for (const bad of ['../escape', 'UPPER CASE', 'bad/slash', '', 'x'.repeat(80)]) {
    await assert.rejects(store.createProject(spec, { id: bad }), /Invalid project id/);
    assert.throws(() => store.paths(bad), /Invalid project id/);
  }
  assert.equal(slugifyTitle('  Snow Ridge: Part 1!  '), 'snow-ridge-part-1');
  assert.equal(slugifyTitle('***'), 'film');
});
