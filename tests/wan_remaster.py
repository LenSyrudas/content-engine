"""Rebuild a separate 24 fps edit from a saved Wan production without regenerating it."""
import json
import sys
import tempfile
from pathlib import Path

from content_engine.cadence import normalize_wan
from content_engine.models import ProductionSpec, Shot
from content_engine.render import CinematicRenderer


def remaster(project, destination):
    package = json.loads((project / "package.json").read_text(encoding="utf-8"))
    spec = ProductionSpec.from_dict(package["spec"])
    assert spec.wan_movie
    shots = [Shot(**item) for item in package["shots"]]
    records = {item["shot"]: item for item in package["media"]["aiVideoShots"]}
    renderer = CinematicRenderer(Path(__file__).resolve().parents[1])
    report = []
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        work = Path(temp)
        for index, shot in enumerate(shots, start=1):
            assert shot.number == index
            source = project / "clips" / "clean" / f"shot-{index:02d}-native.mp4"
            record = normalize_wan(renderer.ffmpeg, source, work / f"shot-{index:02d}.mp4",
                                   spec.dimensions, records[index].get("motionContextFrames", 0),
                                   round(shot.duration * 24))
            report.append({"shot": index, **record})
        renderer._assemble_master(work, work, destination, project / "mixed-audio.wav",
                                  shots, spec, False, "clean")
    destination.with_suffix(".cadence.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(destination, sum(r["visibleFrames"] for r in report), "frames,",
          sum(len(r["interpolatedFrames"]) for r in report), "cadence repairs")


if __name__ == "__main__":
    remaster(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
