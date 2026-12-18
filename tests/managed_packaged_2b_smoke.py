import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
DIAGNOSTICS = ROOT / "diagnostics"
STATE = DIAGNOSTICS / "packaged-2b-smoke-process.json"
LOG = DIAGNOSTICS / "packaged-2b-smoke-driver.log"
RESULT = DIAGNOSTICS / "packaged-2b-smoke-result.json"


def alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    result = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"], capture_output=True, text=True, timeout=10)
    return result.returncode == 0 and result.stdout.lstrip().startswith('"')


def load():
    if not STATE.exists():
        return {"active": False}
    state = json.loads(STATE.read_text(encoding="utf-8"))
    state["active"] = alive(state["pid"])
    return state


def report(state):
    print(json.dumps(state, indent=2))
    report_path = ROOT / "tests" / f"desktop-smoke-{state.get('pid')}" / "report.json"
    if not report_path.exists() and LOG.exists():
        for line in LOG.read_text(encoding="utf-8", errors="replace").splitlines():
            if line.startswith("Desktop smoke files: "):
                report_path = Path(line.removeprefix("Desktop smoke files: ").strip()) / "report.json"
    if report_path.exists():
        shutil.copy2(report_path, RESULT)
        print(RESULT.read_text(encoding="utf-8"))
    elif LOG.exists():
        print(LOG.read_text(encoding="utf-8", errors="replace")[-12000:])


def start():
    state = load()
    if state.get("active"):
        report(state)
        return
    RESULT.unlink(missing_ok=True)
    env = {
        **os.environ,
        "CONTENT_ENGINE_DESKTOP_CONTENT_SMOKE": "1",
        "CONTENT_ENGINE_DESKTOP_VIDEO_SMOKE": "1",
        "CONTENT_ENGINE_DESKTOP_SMOKE_DURATION": "2",
        "CONTENT_ENGINE_DESKTOP_SMOKE_TIMEOUT": "900000",
        "CONTENT_ENGINE_DESKTOP_SMOKE_PRESERVE": "1",
        "CONTENT_ENGINE_LOCAL_SERVICES_ROOT": str(ROOT / ".local-services"),
        "CONTENT_ENGINE_DESKTOP_VIDEO_ARTIFACT": str(DIAGNOSTICS / "packaged-2b-master.mp4"),
    }
    with LOG.open("w", encoding="utf-8", buffering=1) as output:
        process = subprocess.Popen(
            [shutil.which("node"), str(ROOT / "tests" / "desktop_smoke.mjs"), str(ROOT / "release" / "ContentEngine-3.0.0.exe")],
            cwd=ROOT, env=env, stdout=output, stderr=subprocess.STDOUT,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW,
        )
    state = {"pid": process.pid, "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "active": True}
    STATE.write_text(json.dumps(state, indent=2), encoding="utf-8")
    report(state)


def wait():
    deadline = time.monotonic() + 280
    state = load()
    while state.get("active") and time.monotonic() < deadline:
        time.sleep(2)
        state = load()
    report(state)


def stop():
    state = load()
    if state.get("active"):
        subprocess.run(["taskkill", "/pid", str(state["pid"]), "/T", "/F"], capture_output=True)
        time.sleep(1)
    state["active"] = False
    STATE.write_text(json.dumps(state, indent=2), encoding="utf-8")
    report(state)


if __name__ == "__main__":
    command = sys.argv[1] if len(sys.argv) > 1 else "status"
    {"start": start, "status": lambda: report(load()), "wait": wait, "stop": stop}[command]()
