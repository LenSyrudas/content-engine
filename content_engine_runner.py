from __future__ import annotations

import json
import sys
import time
import traceback
from pathlib import Path

from content_engine.models import ProductionSpec
from content_engine.pipeline import ContentEngine
from content_engine.config import load_provider_config


def main() -> int:
    root = Path(sys.argv[1]).resolve()
    started = time.monotonic()
    try:
        spec = ProductionSpec.from_dict(json.loads((root / "spec.json").read_text(encoding="utf-8")))
        project_root = Path(__file__).resolve().parent
        load_provider_config(project_root)
        engine = ContentEngine(project_root)
        if "--plan" in sys.argv:
            result = engine.plan(root, spec)
        elif "--delivery" in sys.argv:
            package = json.loads((root / "package.json").read_text(encoding="utf-8"))
            result = engine.deliver(root, spec, package, package.get("deliverySettings", {}))
        elif "--render" in sys.argv or "--audio" in sys.argv or "--finish" in sys.argv:
            package = json.loads((root / "package.json").read_text(encoding="utf-8"))
            selected = set() if "--audio" in sys.argv or "--finish" in sys.argv else None
            if "--shots" in sys.argv:
                value = sys.argv[sys.argv.index("--shots") + 1]
                selected = {int(item) - 1 for item in value.split(",") if item.strip()}
            if "--select-take" in sys.argv:
                value = sys.argv[sys.argv.index("--select-take") + 1]
                shot_number, take_number = (int(part) for part in value.split(":", 1))
                result = engine.select_take(root, spec, package, shot_number, take_number, selected)
            else:
                result = engine.render(root, spec, package, selected, "--resume" in sys.argv)
        else:
            result = engine.run(root, spec, "--resume" in sys.argv)
        result["elapsedSeconds"] = round(time.monotonic() - started, 2)
        temporary = root / "result.rendering.json"
        temporary.write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf-8")
        temporary.replace(root / "result.json")
        print(json.dumps({"status": result["status"], "title": result["package"]["title"], "elapsedSeconds": result["elapsedSeconds"]}))
        return 0
    except Exception as exc:
        failure = {"status": "failed", "error": f"{type(exc).__name__}: {exc}", "traceback": traceback.format_exc()}
        temporary = root / "result.rendering.json"
        temporary.write_text(json.dumps(failure, indent=2), encoding="utf-8")
        temporary.replace(root / "result.json")
        print(json.dumps(failure), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
