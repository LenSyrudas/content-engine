import assert from 'node:assert/strict';
import { test } from 'node:test';
import { vramProfileArgs } from '../server/local-comfy.mjs';

test('unknown and empty VRAM profiles keep today\'s launch flags untouched', () => {
  const args = ['main.py', '--directml', '--use-split-cross-attention'];
  for (const profile of ['', 'speed', ' SPEED ', 'turbo', undefined, null]) {
    assert.deepEqual(vramProfileArgs(profile, args), []);
  }
});

test('balanced adds --lowvram once and never over an existing VRAM mode', () => {
  assert.deepEqual(vramProfileArgs('balanced', ['main.py', '--directml']), ['--lowvram']);
  assert.deepEqual(vramProfileArgs('Balanced', ['main.py', '--directml']), ['--lowvram']);
  assert.deepEqual(vramProfileArgs('balanced', ['main.py', '--directml', '--use-split-cross-attention']), ['--lowvram']);
  // Already present for the selected videoModel/backend, and the --cpu backend picks a mode itself.
  assert.deepEqual(vramProfileArgs('balanced', ['main.py', '--directml', '--lowvram', '--fp32-unet']), []);
  assert.deepEqual(vramProfileArgs('balanced', ['main.py', '--cpu']), []);
});

test('quality is the aggressive offload: --novram instead of --lowvram, plus --disable-smart-memory', () => {
  assert.deepEqual(vramProfileArgs('quality', []), ['--novram', '--disable-smart-memory']);
  assert.deepEqual(vramProfileArgs('QUALITY', []), ['--novram', '--disable-smart-memory']);
  assert.deepEqual(vramProfileArgs('quality', ['main.py', '--disable-smart-memory']), ['--novram']);
  // The managed ltx13b launch already pins --lowvram; the VRAM modes are mutually exclusive, so
  // only the non-conflicting smart-memory offload is added.
  assert.deepEqual(vramProfileArgs('quality', ['main.py', '--directml', '--lowvram', '--fp32-unet']), ['--disable-smart-memory']);
  assert.deepEqual(vramProfileArgs('quality', ['--novram']), ['--disable-smart-memory']);
});

test('duplicate and mode checks are case-insensitive and existing args are never mutated', () => {
  const args = ['main.py', '--DirectML', '--LowVRAM', '--fp32-unet'];
  const frozen = [...args];
  assert.deepEqual(vramProfileArgs('balanced', args), []);
  assert.deepEqual(vramProfileArgs('quality', args), ['--disable-smart-memory']);
  assert.deepEqual(args, frozen);
});

test('merged launch args never carry a duplicated or conflicting VRAM mode', () => {
  const bases = [
    ['main.py', '--directml'],
    ['main.py', '--directml', '--lowvram', '--fp32-unet'],
    ['main.py', '--cpu'],
  ];
  for (const base of bases) {
    for (const profile of ['', 'speed', 'balanced', 'quality']) {
      const merged = [...base, ...vramProfileArgs(profile, base)];
      const modes = merged.filter((arg) => ['--gpu-only', '--highvram', '--normalvram', '--lowvram', '--novram', '--cpu'].includes(String(arg).toLowerCase()));
      assert.equal(new Set(modes.map((mode) => mode.toLowerCase())).size, modes.length, `${profile} duplicated a mode`);
      assert.equal(modes.filter((mode) => mode === '--lowvram' || mode === '--novram').length <= 1, true, `${profile} paired --lowvram with --novram`);
      assert.equal(merged.filter((arg) => arg === '--disable-smart-memory').length <= 1, true, `${profile} duplicated --disable-smart-memory`);
    }
  }
});