import json
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
DIAGNOSTICS = ROOT / "diagnostics"
baseline = json.loads((DIAGNOSTICS / "ltx-cinema-15s-boundaries.json").read_text(encoding="utf-8"))
candidate = json.loads((DIAGNOSTICS / "ltx-cinema-15s-strength85-boundaries.json").read_text(encoding="utf-8"))
benchmark = json.loads((DIAGNOSTICS / "cinema-benchmark-strength85-result.json").read_text(encoding="utf-8"))


def differences(record):
    return [boundary["previousFinalToNextFirstMeanAbsoluteDifference"] for boundary in record["boundaries"]]


baseline_values = differences(baseline)
candidate_values = differences(candidate)
baseline_mean = sum(baseline_values) / len(baseline_values)
candidate_mean = sum(candidate_values) / len(candidate_values)
comparison = {
    "schema": "content-engine/cinema-benchmark-comparison-v1",
    "baseline": {
        "projectId": baseline["projectId"],
        "referenceStrength": 1.0,
        "seamBlending": False,
        "boundaryMeanAbsoluteDifferences": baseline_values,
        "averageBoundaryMeanAbsoluteDifference": baseline_mean,
        "master": str(DIAGNOSTICS / "ltx-cinema-15s-master.mp4"),
        "contactSheet": str(DIAGNOSTICS / "ltx-cinema-15s-contact.jpg"),
        "boundarySheet": str(DIAGNOSTICS / "ltx-cinema-15s-boundaries.jpg"),
    },
    "candidate": {
        "projectId": candidate["projectId"],
        "referenceStrength": 0.85,
        "seamBlending": True,
        "seamFrames": 6,
        "boundaryMeanAbsoluteDifferences": candidate_values,
        "averageBoundaryMeanAbsoluteDifference": candidate_mean,
        "boundaryScreening": benchmark["boundaryQuality"],
        "master": benchmark["master"],
        "contactSheet": benchmark["contactSheet"],
        "boundarySheet": str(DIAGNOSTICS / "ltx-cinema-15s-strength85-boundaries.jpg"),
    },
    "change": {
        "averageBoundaryDifferencePercent": (candidate_mean - baseline_mean) / baseline_mean * 100,
        "perBoundaryDifference": [candidate_value - baseline_value for baseline_value, candidate_value in zip(baseline_values, candidate_values)],
    },
    "visualReview": {
        "qualityAssessment": "Draft-quality generative video; not cinema-ready.",
        "observedImprovement": "The candidate midpoint frames do not show the prominent figure-like forms seen in baseline midpoint shots 4 and 5.",
        "remainingArtifacts": [
            "Boat scale and geometry drift across shots.",
            "Distorted sails, rigging, and fine structures.",
            "Visible shot-to-shot changes remain despite six-frame dissolves.",
        ],
        "scope": "Midpoint and boundary contact sheets were inspected alongside numerical metrics. This is not an exhaustive full-motion review or subject-identity certification.",
    },
    "interpretation": "The 0.85 reference-strength control and six-frame dissolves work mechanically, but this A/B render does not demonstrate an overall reduction in boundary differences or a cinema-quality result.",
}
target = DIAGNOSTICS / "cinema-benchmark-comparison.json"
target.write_text(json.dumps(comparison, indent=2), encoding="utf-8")
print(json.dumps(comparison, indent=2))
