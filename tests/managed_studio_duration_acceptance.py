import json
from pathlib import Path
import shutil
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
DIAGNOSTICS = ROOT / "diagnostics"
STATE = DIAGNOSTICS / "studio-duration-acceptance-process.json"
LOG = DIAGNOSTICS / "studio-duration-acceptance-driver.log"
RESULT = DIAGNOSTICS / "studio-duration-acceptance-result.json"
ERROR = DIAGNOSTICS / "studio-duration-acceptance-error.txt"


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
    if RESULT.exists():
        print(RESULT.read_text(encoding="utf-8"))
    elif ERROR.exists():
        print(ERROR.read_text(encoding="utf-8", errors="replace")[-12000:])
    elif LOG.exists():
        print(LOG.read_text(encoding="utf-8", errors="replace")[-4000:])


def start():
    state = load()
    if state.get("active"):
        report(state)
        return
    RESULT.unlink(missing_ok=True)
    ERROR.unlink(missing_ok=True)
    with LOG.open("w", encoding="utf-8", buffering=1) as output:
        process = subprocess.Popen(
            [shutil.which("node"), str(ROOT / "tests" / "studio_duration_acceptance.mjs")],
            cwd=ROOT, stdout=output, stderr=subprocess.STDOUT,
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
