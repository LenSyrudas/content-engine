import json
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
DIAGNOSTICS = ROOT / "diagnostics"


def boundaries(label):
    suffix = "" if label == "baseline" else f"-{label}"
    record = json.loads((DIAGNOSTICS / f"ltx-cinema-15s{suffix}-boundaries.json").read_text(encoding="utf-8"))
    values = [item["previousFinalToNextFirstMeanAbsoluteDifference"] for item in record["boundaries"]]
    return record, values, sum(values) / len(values)


baseline, baseline_values, baseline_mean = boundaries("baseline")
strength85, strength85_values, strength85_mean = boundaries("strength85")
anchor20, anchor20_values, anchor20_mean = boundaries("anchor20")
benchmark = json.loads((DIAGNOSTICS / "cinema-benchmark-anchor20-result.json").read_text(encoding="utf-8"))
comparison = {
    "schema": "content-engine/cinema-anchor-benchmark-comparison-v1",
    "baseline": {
        "projectId": baseline["projectId"], "referenceStrength": 1.0, "subjectAnchorStrength": 0.0,
        "boundaryMeanAbsoluteDifferences": baseline_values, "averageBoundaryMeanAbsoluteDifference": baseline_mean,
    },
    "strength85": {
        "projectId": strength85["projectId"], "referenceStrength": 0.85, "subjectAnchorStrength": 0.0,
        "boundaryMeanAbsoluteDifferences": strength85_values, "averageBoundaryMeanAbsoluteDifference": strength85_mean,
    },
    "anchor20": {
        "projectId": anchor20["projectId"], "referenceStrength": 0.85, "subjectAnchorStrength": 0.20,
        "boundaryMeanAbsoluteDifferences": anchor20_values, "averageBoundaryMeanAbsoluteDifference": anchor20_mean,
        "boundaryScreening": benchmark["boundaryQuality"], "continuityWarnings": benchmark["continuityWarnings"],
        "master": benchmark["master"], "contactSheet": benchmark["contactSheet"],
        "boundarySheet": str(DIAGNOSTICS / "ltx-cinema-15s-anchor20-boundaries.jpg"),
        "continuityReport": benchmark["continuityReport"],
    },
    "change": {
        "averageBoundaryDifferencePercentVsBaseline": (anchor20_mean - baseline_mean) / baseline_mean * 100,
        "averageBoundaryDifferencePercentVsStrength85": (anchor20_mean - strength85_mean) / strength85_mean * 100,
        "perBoundaryDifferenceVsStrength85": [new - old for new, old in zip(anchor20_values, strength85_values)],
    },
    "visualReview": {
        "qualityAssessment": "Draft-quality generative video; not cinema-ready.",
        "observed": "A red-hulled boat remains visible in all five midpoint frames with broadly consistent golden sky and turquoise water. This is not subject-identity certification.",
        "remainingArtifacts": [
            "Boat scale, hull geometry, sail arrangement, and rigging still change between shots.",
            "Sails, rigging, and fine structures remain smeared or distorted, especially in later shots.",
            "Later midpoint and boundary frames show ghosted or doubled structures; this inspection does not establish their cause.",
            "Shot-to-shot changes remain visible despite six-frame dissolves.",
        ],
        "scope": "Anchor20 midpoint and boundary sheets were inspected and compared with the strength85 midpoint sheet alongside numerical metrics. This is not an exhaustive full-motion review or an identity/geometry certification.",
    },
    "interpretation": "The 20% persistent anchor reduced average endpoint pixel difference in this render compared with both earlier renders, but the result still has substantial visual artifacts and does not demonstrate cinema-ready identity or geometry continuity.",
}
target = DIAGNOSTICS / "cinema-benchmark-anchor20-comparison.json"
target.write_text(json.dumps(comparison, indent=2), encoding="utf-8")
print(json.dumps(comparison, indent=2))
