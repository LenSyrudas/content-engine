from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import statistics

ROOT = Path(__file__).resolve().parents[1]
GIB = 1024 ** 3


def metric(samples, key):
    values = [sample[key] for sample in samples if isinstance(sample.get(key), (int, float))]
    if not values:
        return None
    return {
        "minimum": min(values),
        "maximum": max(values),
        "average": statistics.fmean(values),
        "first": values[0],
        "last": values[-1],
        "samples": len(values),
    }


def slope_per_hour(samples, key, cutoff_hours):
    eligible = [
        (sample["elapsedActiveSeconds"] / 3600, sample[key])
        for sample in samples
        if sample.get("elapsedActiveSeconds", 0) >= cutoff_hours * 3600
        and isinstance(sample.get(key), (int, float))
    ]
    if len(eligible) < 2:
        return {"assessed": False, "samples": len(eligible)}
    origin = eligible[0][0]
    points = [(hour - origin, value) for hour, value in eligible]
    mean_x = statistics.fmean(point[0] for point in points)
    mean_y = statistics.fmean(point[1] for point in points)
    denominator = sum((x - mean_x) ** 2 for x, _ in points)
    if not denominator:
        return {"assessed": False, "samples": len(points), "reason": "No elapsed-time variance."}
    slope = sum((x - mean_x) * (y - mean_y) for x, y in points) / denominator
    return {"assessed": True, "samples": len(points), "slopePerHour": slope, "interceptAtCutoff": mean_y - slope * (mean_x + origin)}


def analyze(run_root):
    samples = [json.loads(line) for line in (run_root / "telemetry.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    if not samples:
        raise RuntimeError("No telemetry samples found.")
    report_path = run_root / "soak-report.json"
    soak = json.loads(report_path.read_text(encoding="utf-8")) if report_path.exists() else {}
    free_memory = [sample["systemFreeMemoryBytes"] for sample in samples if isinstance(sample.get("systemFreeMemoryBytes"), (int, float))]
    thresholds = {}
    for gib in (1, 2, 4, 8):
        count = sum(value < gib * GIB for value in free_memory)
        thresholds[f"below{gib}GiB"] = {"samples": count, "percent": count * 100 / len(free_memory)}
    private = metric(samples, "appPrivateMemoryBytes")
    handles = metric(samples, "appHandleCount")
    working_set = metric(samples, "appWorkingSetBytes")
    trends = {}
    for cutoff in (20, 24, 36):
        trends[f"after{cutoff}Hours"] = {
            "appPrivateMemoryBytes": slope_per_hour(samples, "appPrivateMemoryBytes", cutoff),
            "appWorkingSetBytes": slope_per_hour(samples, "appWorkingSetBytes", cutoff),
            "appHandleCount": slope_per_hour(samples, "appHandleCount", cutoff),
        }
    proposed_free_commit = math.ceil((private["maximum"] + 8 * GIB) / GIB) if private else None
    return {
        "schema": "content-engine/memory-pressure-analysis-v1",
        "runId": soak.get("runId"),
        "sourceTelemetry": str(run_root / "telemetry.jsonl"),
        "sourceReport": str(report_path) if report_path.exists() else None,
        "model": soak.get("configuration", {}).get("model"),
        "samples": len(samples),
        "telemetryElapsedSeconds": samples[-1].get("elapsedActiveSeconds"),
        "reportedActiveSeconds": soak.get("elapsedActiveSeconds"),
        "completedJobs": soak.get("workload", {}).get("completedJobs"),
        "systemTotalMemoryBytes": metric(samples, "systemTotalMemoryBytes"),
        "systemFreeMemoryBytes": metric(samples, "systemFreeMemoryBytes"),
        "appWorkingSetBytes": working_set,
        "appPrivateMemoryBytes": private,
        "appHandleCount": handles,
        "freePhysicalMemoryThresholds": thresholds,
        "lateRunTrends": trends,
        "historicalGpuTemperatureSamples": sum(isinstance(sample.get("gpuTemperatureCelsius"), (int, float)) for sample in samples),
        "postFirstJobAssessment": {
            "available": soak.get("workload", {}).get("completedJobs", 0) > 1,
            "reason": "Only one job completed; post-first-job repeated-workload analysis is unavailable." if soak.get("workload", {}).get("completedJobs") == 1 else "Use the existing post-first-job acceptance analysis.",
        },
        "proposedPreflight": {
            "implementedInProduct": False,
            "minimumFreeCommitGiB": proposed_free_commit,
            "minimumFreePhysicalMemoryGiB": 48,
            "basis": "Observed peak application private commit plus 8 GiB engineering headroom; 48 GiB free physical RAM is a conservative scheduling target, not a measured universal requirement.",
            "note": "These are proposed workstation preflight targets, not an implemented or tested application guard.",
        },
        "interpretation": [
            "Application private commit exceeds physical RAM late in the run, so paging and commit availability are material constraints.",
            "Private commit and handle growth broadly flatten in late-run windows, which argues against an unbounded late-run leak but does not prove leak absence.",
            "Severe low-free-RAM intervals remain an operational risk regardless of leak interpretation.",
            "This one-job run cannot establish repeated-job post-warm-up memory behavior.",
            "The historical telemetry contains no GPU temperature history; later NVAPI capability does not retroactively supply it.",
        ],
        "limitations": [
            "This is observational telemetry analysis, not a controlled allocator, handle, or leak diagnosis.",
            "This report does not approve unattended hour-scale rendering, thermal operation, creative quality, or studio deployment.",
        ],
    }


def gib(value):
    return "Unavailable" if not isinstance(value, (int, float)) else f"{value / GIB:.2f} GiB"


def slope(value, key, divisor=1, unit=""):
    item = value.get(key, {})
    return "Unavailable" if not item.get("assessed") else f"{item['slopePerHour'] / divisor:.6f} {unit}/hour ({item['samples']:,} samples)"


def markdown(analysis):
    private = analysis["appPrivateMemoryBytes"]
    working = analysis["appWorkingSetBytes"]
    handles = analysis["appHandleCount"]
    free = analysis["systemFreeMemoryBytes"]
    rows = []
    for label, item in analysis["freePhysicalMemoryThresholds"].items():
        rows.append(f"| {label.replace('below', 'Below ').replace('GiB', ' GiB')} | {item['samples']:,} | {item['percent']:.2f}% |")
    trends = analysis["lateRunTrends"]
    trend_rows = []
    for window, values in trends.items():
        trend_rows.append(
            f"| {window.replace('after', 'After ').replace('Hours', ' hours')} | "
            f"{slope(values, 'appPrivateMemoryBytes', GIB, 'GiB')} | "
            f"{slope(values, 'appWorkingSetBytes', GIB, 'GiB')} | "
            f"{slope(values, 'appHandleCount', unit='handles')} |"
        )
    return f"""# Native 13B memory-pressure analysis

**Source:** `{analysis['sourceTelemetry']}`  
**Run:** `{analysis['runId']}`  
**Samples:** {analysis['samples']:,}  
**Reported active processing:** {analysis['reportedActiveSeconds'] / 3600:.2f} hours

This is a retrospective technical analysis of the completed five-minute native 13B production. It is not a controlled leak diagnosis or authorization for unattended hour-scale rendering.

## Observed memory and handles

| Metric | First | Maximum | Final / last |
|---|---:|---:|---:|
| System RAM | {gib(analysis['systemTotalMemoryBytes']['first'])} | {gib(analysis['systemTotalMemoryBytes']['maximum'])} | {gib(analysis['systemTotalMemoryBytes']['last'])} |
| Free physical RAM | {gib(free['first'])} | {gib(free['maximum'])} | {gib(free['last'])} |
| Application working set | {gib(working['first'])} | {gib(working['maximum'])} | {gib(working['last'])} |
| Application private commit | {gib(private['first'])} | {gib(private['maximum'])} | {gib(private['last'])} |
| Application handles | {handles['first']:,} | {handles['maximum']:,} | {handles['last']:,} |

| Free-RAM condition | Samples | Share of valid samples |
|---|---:|---:|
{chr(10).join(rows)}

## Late-run linear trends

Slopes describe observed samples, not a prediction. Working-set movement is strongly affected by paging.

| Window | Private-commit slope | Working-set slope | Handle slope |
|---|---:|---:|---:|
{chr(10).join(trend_rows)}

Private commit and handles broadly flatten in the late-run windows. This argues against an unbounded late-run leak, but it does not prove the absence of a leak. Severe physical-memory pressure remains regardless of that interpretation.

## Operational gate

- Proposed future preflight: **at least {analysis['proposedPreflight']['minimumFreeCommitGiB']} GiB free system commit** and **48 GiB free physical RAM** before repeating this workload.
- The commit target is the observed application private-commit peak plus 8 GiB, rounded up. It is a conservative engineering proposal, not a universal model requirement.
- **No product memory-headroom guard has been implemented or tested.** These values are operator recommendations only.
- Do not repeat the hour-scale 13B workload while unrelated GPU/LLM workloads consume the required resources.
- The one-job run cannot provide post-first-job repeated-workload analysis. Use a dedicated multi-job campaign for that gate.
- Historical GPU temperature samples: **{analysis['historicalGpuTemperatureSamples']}**. NVAPI support discovered later does not add thermal evidence to this historical run.

## Limits

This analysis does not grant thermal, studio-deployment, unattended-operation, cinema-quality, or human creative approval. A future sustained 13B campaign must collect temperature and commit telemetry from startup and pass on the intended studio workstation.
"""


def main():
    parser = argparse.ArgumentParser(description="Analyze Content Engine soak memory pressure without modifying the run.")
    parser.add_argument("--run-root", required=True)
    args = parser.parse_args()
    run_root = Path(args.run_root)
    if not run_root.is_absolute():
        run_root = ROOT / run_root
    run_root = run_root.resolve()
    analysis = analyze(run_root)
    json_path = run_root / "memory-pressure-analysis.json"
    markdown_path = run_root / "memory-pressure-analysis.md"
    json_path.write_text(json.dumps(analysis, indent=2), encoding="utf-8")
    markdown_path.write_text(markdown(analysis), encoding="utf-8")
    print(json.dumps({"json": str(json_path), "markdown": str(markdown_path), "samples": analysis["samples"], "proposedPreflight": analysis["proposedPreflight"]}, indent=2))


if __name__ == "__main__":
    main()
