import { spawn } from 'node:child_process';

const PYTHON_DOWNLOAD = `import os, sys, urllib.request, urllib.error
url, part, offset = sys.argv[1], sys.argv[2], int(sys.argv[3])
headers = {"User-Agent": "ContentEngine-v4-ModelStore/1.0"}
token = os.environ.get("CE_DOWNLOAD_TOKEN")
if token:
    headers["Authorization"] = "Bearer " + token
if offset > 0:
    headers["Range"] = f"bytes={offset}-"
request = urllib.request.Request(url, headers=headers)
try:
    response = urllib.request.urlopen(request, timeout=120)
except urllib.error.HTTPError as error:
    if error.code in (401, 403):
        print(f"GATED {error.code}", flush=True)
        sys.exit(3)
    print(error.read().decode("utf-8", "replace")[:500], file=sys.stderr, flush=True)
    sys.exit(2)
except Exception as error:
    print(str(error), file=sys.stderr, flush=True)
    sys.exit(4)
with response:
    status = getattr(response, "status", response.getcode())
    content_range = response.headers.get("Content-Range") or ""
    if offset > 0 and status == 206 and content_range.startswith(f"bytes {offset}-"):
        mode = "ab"
    else:
        mode = "wb"
        offset = 0
    print(f"RESUME {offset}", flush=True)
    got = offset
    with open(part, mode) as handle:
        while True:
            chunk = response.read(1024 * 1024)
            if not chunk:
                break
            handle.write(chunk)
            got += len(chunk)
            print(f"PROGRESS {got}", flush=True)
`;

/**
 * Returns a model-store fallbackDownloader backed by Python's urllib, which uses the Windows
 * proxy/certificate store when Node's fetch cannot reach a host (TypeError: fetch failed).
 */
export function createPythonDownloader({ python, scriptPath }) {
  if (!python) throw new Error('createPythonDownloader requires a python command.');
  return function fallbackDownload({ url, part, existing = 0, token, signal, onProgress }) {
    return new Promise((resolve, reject) => {
      const command = scriptPath || '-c';
      const args = scriptPath ? [scriptPath, url, part, String(existing)] : ['-c', PYTHON_DOWNLOAD, url, part, String(existing)];
      const child = spawn(python, args, {
        env: { ...process.env, CE_DOWNLOAD_TOKEN: token || '', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' },
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
      let stderr = '';
      let gatedStatus = null;
      let buffer = '';
      child.stdout.on('data', (chunk) => {
        buffer += String(chunk);
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const line of lines) {
          const gated = /^GATED (\d+)/.exec(line);
          if (gated) { gatedStatus = Number(gated[1]); continue; }
          const progress = /^PROGRESS (\d+)/.exec(line);
          if (progress) onProgress?.(Number(progress[1]));
        }
      });
      child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-2000); });
      const onAbort = () => { if (child.exitCode === null) child.kill(); };
      signal?.addEventListener('abort', onAbort, { once: true });
      child.on('error', reject);
      child.on('close', (code) => {
        signal?.removeEventListener('abort', onAbort);
        if (gatedStatus) {
          const error = new Error(`Download was refused (HTTP ${gatedStatus}) by the model repository.`);
          error.code = 'GATED_REPOSITORY'; error.httpStatus = gatedStatus;
          reject(error);
        } else if (code !== 0) {
          reject(new Error(`Python fallback download failed (exit ${code}): ${stderr.trim().slice(-600) || 'no output'}`));
        } else resolve();
      });
    });
  };
}
