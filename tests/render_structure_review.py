import json
import sys
from pathlib import Path

import av
import numpy as np
from PIL import Image, ImageDraw


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
DIAGNOSTICS = ROOT / "diagnostics"
LABEL = sys.argv[1] if len(sys.argv) > 1 else "structure20"
benchmark = json.loads((DIAGNOSTICS / f"cinema-benchmark-{LABEL}-result.json").read_text(encoding="utf-8"))
continuity = json.loads(Path(benchmark["continuityReport"]).read_text(encoding="utf-8"))
project_root = DIAGNOSTICS / f"cinema-benchmark-{LABEL}-data" / "content_engine" / "projects" / benchmark["projectId"]
clip_root = project_root / "clips" / "clean"


FRAME_SAMPLES = (1, 13, 25, 37, 49, 61, 73)


def endpoints(target):
    first = last = None
    count = 0
    with av.open(str(target)) as container:
        for frame in container.decode(video=0):
            pixels = frame.to_ndarray(format="rgb24")
            if first is None:
                first = pixels
            last = pixels
            count += 1
    if first is None or count != 73:
        raise RuntimeError(f"Unexpected native frame count for {target}: {count}")
    return first, last


def sample_frames(target):
    selected = {}
    count = 0
    with av.open(str(target)) as container:
        for frame in container.decode(video=0):
            count += 1
            if count in FRAME_SAMPLES:
                selected[count] = frame.to_ndarray(format="rgb24")
    if count != 73 or set(selected) != set(FRAME_SAMPLES):
        raise RuntimeError(f"Unable to sample every requested native frame from {target}")
    return selected


def compensated_difference(previous, following):
    from content_engine.temporal import phase_correlation

    previous = np.asarray(Image.fromarray(previous).resize((160, 90)), dtype=np.uint8)
    following = np.asarray(Image.fromarray(following).resize((160, 90)), dtype=np.uint8)
    previous_gray = previous.astype(np.float32).mean(axis=2)
    following_gray = following.astype(np.float32).mean(axis=2)
    motion = phase_correlation(previous_gray, following_gray)
    x, y = int(round(motion["dx"])), int(round(motion["dy"]))
    if abs(x) >= 160 or abs(y) >= 90:
        return {"difference": None, "dx": x, "dy": y, "confidence": motion["confidence"], "reliable": False}
    previous_x = slice(max(0, -x), min(160, 160 - x))
    following_x = slice(max(0, x), min(160, 160 + x))
    previous_y = slice(max(0, -y), min(90, 90 - y))
    following_y = slice(max(0, y), min(90, 90 + y))
    aligned_previous = previous[previous_y, previous_x].astype(np.int16)
    aligned_following = following[following_y, following_x].astype(np.int16)
    return {
        "difference": float(np.abs(aligned_previous - aligned_following).mean()),
        "dx": x, "dy": y, "confidence": motion["confidence"], "reliable": motion["confidence"] >= 0.015,
    }


endpoints_by_shot = {
    shot["shot"]: endpoints(clip_root / shot["fileName"])
    for shot in continuity["shots"]
}
sheet = Image.new("RGB", (768, 286 * len(continuity["boundaries"])), (12, 16, 20))
draw = ImageDraw.Draw(sheet)
for row, boundary in enumerate(continuity["boundaries"]):
    previous = endpoints_by_shot[boundary["fromShot"]][1]
    following = endpoints_by_shot[boundary["toShot"]][0]
    y = row * 286
    sheet.paste(Image.fromarray(previous).resize((384, 256)), (0, y))
    sheet.paste(Image.fromarray(following).resize((384, 256)), (384, y))
    draw.text((10, y + 264), f"Shot {boundary['fromShot']} final frame", fill=(235, 235, 235))
    draw.text((394, y + 264), f"Shot {boundary['toShot']} first frame | difference {boundary['boundaryMeanAbsoluteDifference']:.2f}", fill=(235, 235, 235))
boundary_sheet = DIAGNOSTICS / f"ltx-cinema-15s-{LABEL}-boundaries.jpg"
sheet.save(boundary_sheet, quality=93)

motion_by_shot = {
    shot["shot"]: sample_frames(clip_root / shot["fileName"])
    for shot in continuity["shots"]
}
motion_sheet = Image.new("RGB", (192 * len(FRAME_SAMPLES), 30 + 164 * len(motion_by_shot)), (12, 16, 20))
motion_draw = ImageDraw.Draw(motion_sheet)
motion_draw.text((8, 9), f"{LABEL} | seven native frames per shot | no crossfades", fill=(235, 235, 235))
for row, (shot_number, sampled) in enumerate(motion_by_shot.items()):
    y = 30 + row * 164
    motion_draw.text((8, y + 3), f"Shot {shot_number}", fill=(235, 235, 235))
    for column, frame_number in enumerate(FRAME_SAMPLES):
        x = column * 192
        motion_sheet.paste(Image.fromarray(sampled[frame_number]).resize((192, 128)), (x, y + 18))
        motion_draw.text((x + 6, y + 149), f"Frame {frame_number}", fill=(210, 215, 220))
motion_sheet_path = DIAGNOSTICS / f"ltx-cinema-15s-{LABEL}-motion.jpg"
motion_sheet.save(motion_sheet_path, quality=94)

old_continuity = json.loads((DIAGNOSTICS / "ltx-cinema-15s-anchor20-continuity.json").read_text(encoding="utf-8"))
old_benchmark = json.loads((DIAGNOSTICS / "cinema-benchmark-anchor20-result.json").read_text(encoding="utf-8"))
old_clip_root = DIAGNOSTICS / "cinema-benchmark-anchor20-data" / "content_engine" / "projects" / old_benchmark["projectId"] / "clips" / "clean"
old_endpoints = {shot["shot"]: endpoints(old_clip_root / shot["fileName"]) for shot in old_continuity["shots"]}
old_aligned = [compensated_difference(old_endpoints[item["fromShot"]][1], old_endpoints[item["toShot"]][0]) for item in old_continuity["boundaries"]]
new_aligned = [compensated_difference(endpoints_by_shot[item["fromShot"]][1], endpoints_by_shot[item["toShot"]][0]) for item in continuity["boundaries"]]
old_values = [item["boundaryMeanAbsoluteDifference"] for item in old_continuity["boundaries"]]
new_values = [item["boundaryMeanAbsoluteDifference"] for item in continuity["boundaries"]]
old_aligned_values = [item["difference"] for item in old_aligned]
new_aligned_values = [item["difference"] for item in new_aligned]
old_mean = float(np.mean(old_values))
new_mean = float(np.mean(new_values))
old_aligned_mean = float(np.mean(old_aligned_values))
new_aligned_mean = float(np.mean(new_aligned_values))
comparison = {
    "schema": "content-engine/structure-benchmark-comparison-v2",
    "previous": {
        "label": "anchor20",
        "projectId": old_benchmark["projectId"],
        "conditioning": "20% latent-blended persistent anchor with six-frame dissolves",
        "boundaryMeanAbsoluteDifferences": old_values,
        "averageBoundaryMeanAbsoluteDifference": old_mean,
        "translationCompensatedBoundaries": old_aligned,
        "averageTranslationCompensatedDifference": old_aligned_mean,
    },
    "candidate": {
        "label": LABEL,
        "projectId": benchmark["projectId"],
        "conditioning": "Separate immediate start and persistent end keyframes with clean cuts",
        "boundaryMeanAbsoluteDifferences": new_values,
        "averageBoundaryMeanAbsoluteDifference": new_mean,
        "translationCompensatedBoundaries": new_aligned,
        "averageTranslationCompensatedDifference": new_aligned_mean,
        "master": benchmark["master"],
        "contactSheet": benchmark["contactSheet"],
        "boundarySheet": str(boundary_sheet),
        "motionSheet": str(motion_sheet_path),
        "motionSheetFrames": list(FRAME_SAMPLES),
        "continuityReport": benchmark["continuityReport"],
    },
    "change": {
        "averageBoundaryDifferencePercent": (new_mean - old_mean) / old_mean * 100,
        "averageTranslationCompensatedDifferencePercent": (new_aligned_mean - old_aligned_mean) / old_aligned_mean * 100,
        "perBoundaryDifference": [new - old for new, old in zip(new_values, old_values)],
        "reviewBoundaryCountChange": continuity["reviewBoundaries"] - old_continuity["reviewBoundaries"],
    },
    "limitations": {
        "pixelDifference": "Raw boundary difference also responds to translation, waves, lighting, and intentional cuts. The candidate's higher average is not evidence of a numerical quality improvement or a geometry-quality score.",
        "translationCompensation": f"Only {sum(item['reliable'] for item in old_aligned + new_aligned)} of {len(old_aligned + new_aligned)} compensated measurements meet the 0.015 confidence threshold. Confidences are approximately 0.002-0.005, so compensated values are unreliable and must not be used as quality evidence.",
        "temporalScreening": "Secondary motion peaks, residuals, and boundary metrics are review signals, not proof of ghosting, identity consistency, geometry stability, or cinema quality.",
        "visualScope": "Contact, boundary, and sampled motion sheets were inspected. Full-motion playback was not visually reviewed, so this is not a claim that the complete video was watched.",
    },
    "visualReview": {
        "assessment": "Substantially improved draft quality; not cinema-ready",
        "previous": "Severe smearing, doubled structures, and changing hull and sail geometry were visible in the anchor20 contact and boundary sheets.",
        "candidate": "One coherent red hull, mast, and sail is visible across all five shots, with much clearer rigging and no prominent doubled structures in the inspected sheets.",
        "remaining": "Minor scale, position, mast, rigging, and water-detail drift remains.",
    },
}
if LABEL == "structure20":
    strength100 = json.loads((DIAGNOSTICS / "cinema-benchmark-structure100-result.json").read_text(encoding="utf-8"))
    strength100_continuity = json.loads(Path(strength100["continuityReport"]).read_text(encoding="utf-8"))
    strength100_values = [item["boundaryMeanAbsoluteDifference"] for item in strength100_continuity["boundaries"]]
    comparison["referenceStrengthExperiment"] = {
        "candidate": {"referenceStrength": 0.85, "averageBoundaryMeanAbsoluteDifference": new_mean},
        "alternative": {
            "label": "structure100",
            "projectId": strength100["projectId"],
            "referenceStrength": strength100["referenceStrength"],
            "averageBoundaryMeanAbsoluteDifference": float(np.mean(strength100_values)),
            "master": strength100["master"],
        },
        "observation": "The 100% immediate-reference alternative produced nearly identical inspected imagery and did not improve the raw boundary metric.",
        "selection": "Keep 85% as the default to preserve more freedom for motion; this is not a claim of cinema-quality identity locking.",
    }
comparison_path = DIAGNOSTICS / f"cinema-benchmark-{LABEL}-comparison.json"
comparison_path.write_text(json.dumps(comparison, indent=2), encoding="utf-8")
print(json.dumps({"boundarySheet": str(boundary_sheet), "motionSheet": str(motion_sheet_path), "comparison": comparison}, indent=2))
