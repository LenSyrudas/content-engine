from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
import time
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from content_engine.comfy_ws import ComfyUIWebSocket


def main() -> None:
    parser = argparse.ArgumentParser(description="Read-only probe of ComfyUI execution progress events.")
    parser.add_argument("--base-url", default="http://127.0.0.1:8188")
    parser.add_argument("--seconds", type=float, default=20)
    args = parser.parse_args()
    queue = json.load(urllib.request.urlopen(f"{args.base_url}/queue", timeout=20))
    running = queue.get("queue_running") or []
    if not running:
        print(json.dumps({"active": False, "pending": len(queue.get("queue_pending") or [])}, indent=2))
        return
    prompt_id = str(running[0][1])
    events = []

    def event(message):
        if str((message.get("data") or {}).get("prompt_id") or prompt_id) == prompt_id:
            events.append(message)

    monitor = ComfyUIWebSocket(args.base_url, prompt_id, event)
    monitor.connect()
    deadline = time.monotonic() + args.seconds
    try:
        while time.monotonic() < deadline:
            monitor.poll()
            time.sleep(0.05)
    finally:
        monitor.close()
    useful = [item for item in events if item.get("type") in {"execution_start", "executing", "executed", "progress", "execution_success", "execution_error"}]
    print(json.dumps({"active": True, "promptId": prompt_id, "eventCount": len(useful), "latestEvent": useful[-1] if useful else None}, indent=2))


if __name__ == "__main__":
    main()
