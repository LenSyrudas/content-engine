import { spawnSync } from 'node:child_process';

/**
 * Picks the PyTorch GPU backend for this machine:
 *   - CONTENT_ENGINE_GPU_BACKEND=cuda|nvidia|rocm|amd overrides detection
 *   - nvidia-smi answers -> cuda
 *   - Windows video controllers with NVIDIA -> cuda, AMD/Radeon -> rocm
 *   - otherwise rocm (the primary target)
 * Returns { backend, gpuName, source }.
 */
export function detectGpuBackend({ env = process.env, spawnImpl = spawnSync, platform = process.platform } = {}) {
  const forced = String(env.CONTENT_ENGINE_GPU_BACKEND || '').trim().toLowerCase();
  if (forced === 'cuda' || forced === 'nvidia') return { backend: 'cuda', gpuName: null, source: 'env' };
  if (forced === 'rocm' || forced === 'amd') return { backend: 'rocm', gpuName: null, source: 'env' };
  if (platform === 'win32') {
    try {
      const result = spawnImpl('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
      const name = String(result?.stdout || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean);
      if (result?.status === 0 && name) return { backend: 'cuda', gpuName: name, source: 'nvidia-smi' };
    } catch { /* no NVIDIA driver tool on this machine */ }
    try {
      const result = spawnImpl('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
      const names = String(result?.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const nvidia = names.find((name) => /nvidia/i.test(name));
      if (nvidia) return { backend: 'cuda', gpuName: nvidia, source: 'wmi' };
      const amd = names.find((name) => /\bamd\b|radeon/i.test(name));
      if (amd) return { backend: 'rocm', gpuName: amd, source: 'wmi' };
    } catch { /* WMI unavailable */ }
  }
  return { backend: 'rocm', gpuName: null, source: 'default' };
}
