import json
import os
from pathlib import Path

import av
import numpy as np
from PIL import Image, ImageDraw


ROOT = Path(__file__).resolve().parents[1]
DIAGNOSTICS = ROOT / "diagnostics"
label = os.environ.get("CONTENT_ENGINE_BENCHMARK_LABEL", "baseline")
suffix = "" if label == "baseline" else f"-{label}"
report = json.loads((DIAGNOSTICS / f"cinema-benchmark{suffix}-result.json").read_text(encoding="utf-8"))
project = DIAGNOSTICS / f"cinema-benchmark{suffix}-data" / "content_engine" / "projects" / report["projectId"]


def first_and_last(target):
    first = None
    last = None
    with av.open(str(target)) as container:
        for frame in container.decode(video=0):
            pixels = frame.to_ndarray(format="rgb24")
            if first is None:
                first = pixels
            last = pixels
    if first is None or last is None:
        raise RuntimeError(f"No frames decoded from {target}")
    return first, last


endpoints = [first_and_last(project / "clips" / "clean" / f"shot-{shot:02d}-native.mp4") for shot in range(1, 6)]
sheet = Image.new("RGB", (768, 4 * 286), (12, 16, 20))
draw = ImageDraw.Draw(sheet)
boundaries = []
for index in range(4):
    previous_last = endpoints[index][1]
    next_first = endpoints[index + 1][0]
    difference = float(np.abs(next_first.astype(np.float32) - previous_last.astype(np.float32)).mean())
    boundaries.append({
        "transition": f"{index + 1}-{index + 2}",
        "previousFinalToNextFirstMeanAbsoluteDifference": difference,
        "previousShotMeanAdjacentDifference": report["videoMetrics"]["nativeShots"][index]["meanAdjacentDifference"],
        "nextShotMeanAdjacentDifference": report["videoMetrics"]["nativeShots"][index + 1]["meanAdjacentDifference"],
    })
    y = index * 286
    sheet.paste(Image.fromarray(previous_last).resize((384, 256)), (0, y))
    sheet.paste(Image.fromarray(next_first).resize((384, 256)), (384, y))
    draw.text((10, y + 264), f"Shot {index + 1} final frame", fill=(235, 235, 235))
    draw.text((394, y + 264), f"Shot {index + 2} first frame | difference {difference:.2f}", fill=(235, 235, 235))

sheet_path = DIAGNOSTICS / f"ltx-cinema-15s{suffix}-boundaries.jpg"
metrics_path = DIAGNOSTICS / f"ltx-cinema-15s{suffix}-boundaries.json"
sheet.save(sheet_path, quality=93)
metrics_path.write_text(json.dumps({"projectId": report["projectId"], "boundaries": boundaries}, indent=2), encoding="utf-8")
print(json.dumps({"boundaries": boundaries, "contactSheet": str(sheet_path), "metrics": str(metrics_path)}, indent=2))
