import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalVideoInstaller } from '../server/local-video-installer.mjs';

const root = path.resolve(import.meta.dirname, '..');
const services = path.join(root, '.local-services');
process.env.CONTENT_ENGINE_LOCAL_SERVICES_ROOT = services;
process.env.CONTENT_ENGINE_INSTALLER_CACHE = path.join(services, 'downloads');
const installer = createLocalVideoInstaller({ dataRoot: root, engineRoot: root });
let state = installer.start('wan22');
let previous;
while (state.active) {
  if (previous !== state.percent) console.log(state.percent, state.message);
  previous = state.percent;
  await delay(1000);
  state = installer.state();
}
assert.equal(state.status, 'ready', state.error || state.message);
assert.ok(state.models.wan22.installed);
assert.equal(state.files.length, 3);
assert.ok(state.files.every(file => file.status === 'verified'));
console.log(state.message);
