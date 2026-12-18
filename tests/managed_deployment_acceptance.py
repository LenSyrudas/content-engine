import argparse
import json
from pathlib import Path
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
RUNNER = ROOT / "tests" / "deployment_acceptance.py"


def alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    result = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"], capture_output=True, text=True, timeout=10)
    return result.returncode == 0 and result.stdout.lstrip().startswith('"')


def load(run_root):
    target = run_root / "driver-state.json"
    if not target.exists():
        return {"active": False}
    state = json.loads(target.read_text(encoding="utf-8"))
    state["active"] = alive(state["pid"])
    return state


def show(run_root):
    print(json.dumps(load(run_root), indent=2))
    target = run_root / "deployment-acceptance-report.json"
    if target.exists():
        report = json.loads(target.read_text(encoding="utf-8"))
        print(json.dumps({
            "status": report.get("status"),
            "scenarioNames": list(report.get("scenarios", {})),
            "error": report.get("error"),
            "externalOllamaPreserved": report.get("externalOllamaPreserved"),
            "report": str(target),
        }, indent=2))
    elif (run_root / "driver.log").exists():
        print((run_root / "driver.log").read_text(encoding="utf-8", errors="replace")[-5000:])


def start(run_root, forwarded):
    if load(run_root).get("active"):
        show(run_root)
        return
    if (run_root / "deployment-acceptance-report.json").exists():
        raise RuntimeError("This campaign already exists. Use a new run root for a fresh campaign.")
    run_root.mkdir(parents=True, exist_ok=True)
    with (run_root / "driver.log").open("w", encoding="utf-8", buffering=1) as output:
        process = subprocess.Popen(
            [sys.executable, str(RUNNER), "--run-root", str(run_root), *forwarded],
            cwd=ROOT, stdout=output, stderr=subprocess.STDOUT,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW,
        )
    state = {"pid": process.pid, "command": "start", "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "active": True}
    (run_root / "driver-state.json").write_text(json.dumps(state, indent=2), encoding="utf-8")
    show(run_root)


def wait(run_root):
    deadline = time.monotonic() + 280
    state = load(run_root)
    while state.get("active") and time.monotonic() < deadline:
        time.sleep(2)
        state = load(run_root)
    show(run_root)


def stop(run_root):
    state = load(run_root)
    if state.get("active"):
        subprocess.run(["taskkill", "/pid", str(state["pid"]), "/T", "/F"], capture_output=True)
        time.sleep(1)
    state["active"] = False
    (run_root / "driver-state.json").write_text(json.dumps(state, indent=2), encoding="utf-8")
    show(run_root)


def main():
    parser = argparse.ArgumentParser(description="Manage the isolated desktop deployment acceptance campaign.")
    parser.add_argument("command", choices=["start", "wait", "status", "stop"])
    parser.add_argument("--run-root", required=True)
    args, forwarded = parser.parse_known_args()
    run_root = Path(args.run_root)
    if not run_root.is_absolute():
        run_root = ROOT / run_root
    run_root = run_root.resolve()
    if args.command == "start":
        start(run_root, forwarded)
    elif args.command == "wait":
        wait(run_root)
    elif args.command == "stop":
        stop(run_root)
    else:
        show(run_root)


if __name__ == "__main__":
    main()
