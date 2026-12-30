import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectGpuBackend } from '../server/gpu.mjs';

test('GPU backend detection prefers env overrides, then nvidia-smi, then Windows video controllers', () => {
  assert.deepEqual(detectGpuBackend({ env: { CONTENT_ENGINE_GPU_BACKEND: 'cuda' }, spawnImpl: () => ({ status: 1 }) }), { backend: 'cuda', gpuName: null, source: 'env' });
  assert.deepEqual(detectGpuBackend({ env: { CONTENT_ENGINE_GPU_BACKEND: 'amd' }, spawnImpl: () => ({ status: 1 }) }), { backend: 'rocm', gpuName: null, source: 'env' });

  const nvidiaSmi = detectGpuBackend({
    env: {}, platform: 'win32',
    spawnImpl: (command) => (command === 'nvidia-smi'
      ? { status: 0, stdout: 'NVIDIA GeForce RTX 4080\r\nNVIDIA GeForce RTX 3090 Ti\r\n' }
      : { status: 1, stdout: '' }),
  });
  assert.deepEqual(nvidiaSmi, { backend: 'cuda', gpuName: 'NVIDIA GeForce RTX 4080', source: 'nvidia-smi' });

  const amdWmi = detectGpuBackend({
    env: {}, platform: 'win32',
    spawnImpl: (command) => (command === 'nvidia-smi'
      ? { status: 127, stdout: '' }
      : { status: 0, stdout: 'Intel(R) UHD Graphics\r\nAMD Radeon RX 9070 XT\r\n' }),
  });
  assert.deepEqual(amdWmi, { backend: 'rocm', gpuName: 'AMD Radeon RX 9070 XT', source: 'wmi' });

  const nvidiaWmi = detectGpuBackend({
    env: {}, platform: 'win32',
    spawnImpl: (command) => (command === 'nvidia-smi'
      ? { status: 1, stdout: '' }
      : { status: 0, stdout: 'Intel(R) UHD Graphics\r\nNVIDIA GeForce RTX 5070\r\n' }),
  });
  assert.equal(nvidiaWmi.backend, 'cuda');
  assert.equal(nvidiaWmi.gpuName, 'NVIDIA GeForce RTX 5070');

  assert.equal(detectGpuBackend({ env: {}, platform: 'win32', spawnImpl: () => ({ status: 1, stdout: '' }) }).backend, 'rocm');
  assert.equal(detectGpuBackend({ env: {}, platform: 'linux', spawnImpl: () => ({ status: 0, stdout: 'NVIDIA' }) }).backend, 'rocm');
});
