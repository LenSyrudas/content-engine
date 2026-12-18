import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { registerAutopilot } from '../server/autopilot.mjs';

test('continuous runs honor spacing, halt on failure and finish the current film on stop', async t => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'engine-controls-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let tick;
  t.mock.method(globalThis, 'setTimeout', fn => {
    tick = fn;
    return { unref() {} };
  });
  const app = {
    get(_, handler) { this.status = () => handler({}, { json: value => value }); },
    post(_, handler) { this.action = action => handler({ params: { action } }, { json() {} }); },
  };
  const projects = new Map();
  const pilot = await registerAutopilot(app, {
    dataRoot: folder, projectsRoot: folder, canStart: () => true,
    readProject: id => projects.get(id),
    createProject: async id => {
      await mkdir(path.join(folder, id));
      await writeFile(path.join(folder, id, 'master.mp4'), 'sample');
      projects.set(id, { id, status: 'running' });
    },
  });
  await pilot.start({ spec: { autonomous: true } }, { count: 0, minutes: 10 });
  const first = projects.get(app.status().current);
  first.status = 'failed';
  await tick();
  assert.ok(app.status().paused && app.status().error);
  first.status = 'completed';
  await tick();
  assert.equal(app.status().completed, 0);
  await app.action('resume');
  await tick();
  assert.equal(app.status().completed, 1);
  now += 599999;
  await tick();
  assert.equal(projects.size, 1);
  now++;
  await tick();
  assert.equal(projects.size, 2);
  await app.action('stop');
  projects.get(app.status().current).status = 'completed';
  await tick();
  now += 600000;
  await tick();
  assert.equal(app.status().ended, true);
  assert.equal(app.status().completed, 2);
  assert.equal(projects.size, 2);
});
