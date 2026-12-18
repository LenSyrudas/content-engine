import argparse
from datetime import datetime
import hashlib
import json
import math
from pathlib import Path
import statistics
import subprocess
import sys
import wave

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / ".deps"))
import re
from PIL import Image, ImageDraw, ImageFont
from content_engine.ffmpeg import FFmpeg


def load_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def parse_time(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(8 * 1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def median(values):
    return statistics.median(values) if values else None


def memory_analysis(samples, jobs):
    if not jobs:
        return {"assessed": False, "reason": "No completed job establishes a post-warm-up baseline."}
    first_completion = parse_time(jobs[0]["completedAt"])
    eligible = [
        sample for sample in samples
        if sample.get("at") and parse_time(sample["at"]) >= first_completion
        and isinstance(sample.get("appWorkingSetBytes"), (int, float))
    ]
    if len(eligible) < 4:
        return {"assessed": False, "samples": len(eligible), "reason": "At least four post-first-job samples are required."}
    count = min(5, len(eligible) // 2)
    baseline = median([sample["appWorkingSetBytes"] for sample in eligible[:count]])
    final = median([sample["appWorkingSetBytes"] for sample in eligible[-count:]])
    values = [sample["appWorkingSetBytes"] for sample in eligible]
    per_job = []
    for job in jobs:
        start, end = parse_time(job["startedAt"]), parse_time(job["completedAt"])
        job_values = [sample["appWorkingSetBytes"] for sample in eligible if start <= parse_time(sample["at"]) <= end]
        if job_values:
            per_job.append({"productionId": job["productionId"], "samples": len(job_values), "medianWorkingSetBytes": round(median(job_values)), "maximumWorkingSetBytes": max(job_values)})
    return {
        "assessed": True,
        "samples": len(eligible),
        "baselineBytes": round(baseline),
        "finalBytes": round(final),
        "growthRatio": (final - baseline) / baseline if baseline else None,
        "minimumBytes": min(values),
        "maximumBytes": max(values),
        "perJob": per_job,
        "note": "Post-first-job comparison only; investigate growth above 10%. This is not proof of presence or absence of a leak.",
    }


def probe(path, count_frames=False):
    ffmpeg = FFmpeg(ROOT).binary
    frame_args = [] if count_frames else ["-frames:v", "1"]
    result = subprocess.run([
        ffmpeg, "-hide_banner", "-i", str(path), "-map", "0:v:0", "-vf", "showinfo",
        *frame_args, "-f", "null", "-",
    ], capture_output=True, text=True, timeout=60)
    text = result.stderr
    duration_match = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", text)
    video_match = re.search(r"Stream .*Video:\s*([^,]+).*?\b(\d{2,5})x(\d{2,5})\b.*?([\d.]+)\s*fps", text)
    audio_match = re.search(r"Stream .*Audio:\s*([^,]+).*?(\d+)\s*Hz,\s*([^,]+)", text)
    if not duration_match or not video_match:
        raise ValueError(f"No readable video stream or duration found in {path}: {text[-1500:]}")
    color = {}
    for key in ("color_space", "color_primaries", "color_trc"):
        match = re.search(rf"\b{key}:([^\s]+)", text)
        color[key] = match.group(1) if match else None
    channels = audio_match.group(3).strip() if audio_match else None
    frames = re.findall(r"showinfo.*?\bn:\s*(\d+)", text) if count_frames else []
    return {
        "path": str(path),
        "bytes": path.stat().st_size,
        "durationSeconds": int(duration_match.group(1)) * 3600 + int(duration_match.group(2)) * 60 + float(duration_match.group(3)),
        "width": int(video_match.group(2)),
        "height": int(video_match.group(3)),
        "fps": float(video_match.group(4)),
        "videoFrames": int(frames[-1]) + 1 if frames else None,
        "videoCodec": video_match.group(1).strip(),
        "colorPrimaries": color["color_primaries"],
        "colorTransfer": color["color_trc"],
        "colorSpace": color["color_space"],
        "audio": None if not audio_match else {
            "codec": audio_match.group(1).strip(),
            "sampleRate": int(audio_match.group(2)),
            "channels": channels,
        },
    }


def probe_wav(path):
    with wave.open(str(path), "rb") as handle:
        return {
            "path": str(path),
            "durationSeconds": handle.getnframes() / handle.getframerate(),
            "sampleRate": handle.getframerate(),
            "sampleWidthBytes": handle.getsampwidth(),
            "channels": handle.getnchannels(),
        }


def media_checks(run_root, report):
    records = []
    for job in report.get("jobs", []):
        project_root = run_root / "data" / "content_engine" / "projects" / job["productionId"]
        project = load_json(project_root / "project.json")
        expected = project.get("spec", {})
        expected_width = expected.get("width", 1920 if expected.get("quality") == "cinema" else 1280)
        expected_height = expected.get("height", 1080 if expected.get("quality") == "cinema" else 720)
        for name, digest_key in (("master", "masterSha256"), ("cleanMaster", "cleanMasterSha256")):
            path = project_root / ("master.mp4" if name == "master" else "clean-master.mp4")
            media = probe(path)
            actual_hash = sha256(path)
            checks = {
                "duration": abs(media["durationSeconds"] - report["configuration"]["productionSeconds"]) <= 0.2,
                "dimensions": (media["width"], media["height"]) == (expected_width, expected_height),
                "fps": media["fps"] == 24,
                "bt709": media["colorPrimaries"] == "bt709" and media["colorTransfer"] == "bt709" and media["colorSpace"] == "bt709",
                "audio48kHz": bool(media["audio"] and media["audio"]["sampleRate"] == 48000),
                "hashMatchesJobRecord": actual_hash == job[digest_key],
            }
            records.append({"productionId": job["productionId"], "kind": name, "sha256": actual_hash, "media": media, "checks": checks, "passed": all(checks.values())})
        mixed = probe_wav(project_root / "mixed-audio.wav")
        records.append({"productionId": job["productionId"], "kind": "mixedAudio", "media": mixed, "passed": mixed["sampleRate"] == 48000 and mixed["sampleWidthBytes"] == 3})
    return records


def copied_master_checks(report):
    checks = []
    for label, job, copy_path in (
        ("first", report["jobs"][0], report["workload"]["firstMaster"]),
        ("latest", report["jobs"][-1], report["workload"]["lastMaster"]),
    ):
        if not copy_path:
            continue
        target = Path(copy_path)
        actual = sha256(target)
        checks.append({"kind": label, "path": str(target), "expectedSha256": job["masterSha256"], "actualSha256": actual, "passed": actual == job["masterSha256"]})
    return checks


def native_clip_checks(run_root, report):
    records = []
    for job in report.get("jobs", []):
        project_root = run_root / "data" / "content_engine" / "projects" / job["productionId"]
        failures = []
        native_frames = 0
        workflow_hashes = set()
        for shot in range(1, job["shots"] + 1):
            try:
                clips = project_root / "clips"
                shot_name = f"shot-{shot:02d}"
                provider = load_json(clips / f"{shot_name}.provider.json")
                native_path = clips / "clean" / f"{shot_name}-native.mp4"
                native = probe(native_path, count_frames=True)
                checks = {
                    "comfyProvider": provider.get("provider") == "ComfyUI",
                    "nativeVideoName": provider.get("nativeVideoName") == native_path.name,
                    "declaredFrames": provider.get("generationFrames") == 25,
                    "decodedFrames": native["videoFrames"] == 25,
                    "nativeFps": provider.get("generationFps") == 24 and native["fps"] == 24,
                    "nativeDimensions": (native["width"], native["height"]) == (provider.get("generationWidth"), provider.get("generationHeight")),
                    "workflowIdentity": bool(provider.get("workflowIdentity")),
                    "workflowHash": bool(re.fullmatch(r"[0-9a-f]{64}", provider.get("workflowSha256", ""))),
                    "checkpoint": bool(provider.get("checkpointName", "").endswith(".safetensors")),
                    "generationSeed": isinstance(provider.get("generationSeed"), int),
                    "directionHash": bool(re.fullmatch(r"[0-9a-f]{64}", provider.get("directionSha256", ""))),
                }
                if report["configuration"]["model"] == "ltx13b":
                    checks["native13BModel"] = "13B" in provider.get("model", "")
                for kind, directory in (("branded", clips), ("clean", clips / "clean")):
                    media_path = directory / f"{shot_name}.mp4"
                    marker = load_json(directory / f"{shot_name}.complete.json")
                    checks[f"{kind}Marker"] = marker.get("schema") == "content-engine/clip-checkpoint-v1" and marker.get("shot") == shot
                    checks[f"{kind}Size"] = media_path.stat().st_size == marker.get("sizeBytes")
                    checks[f"{kind}Hash"] = sha256(media_path) == marker.get("sha256")
                if not all(checks.values()):
                    failures.append({"shot": shot, "checks": checks})
                native_frames += native["videoFrames"] or 0
                workflow_hashes.add(provider.get("workflowSha256"))
            except Exception as error:
                failures.append({"shot": shot, "error": str(error)})
        records.append({
            "productionId": job["productionId"],
            "checkedShots": job["shots"],
            "decodedNativeFrames": native_frames,
            "workflowHashes": sorted(value for value in workflow_hashes if value),
            "failures": failures,
            "passed": not failures and native_frames == job["nativeFrames"],
        })
    return records


def contact_sheets(run_root, report):
    source = Path(report["workload"]["lastMaster"])
    duration = report["jobs"][-1]["durationSeconds"]
    ffmpeg = FFmpeg(ROOT).binary
    output_root = run_root / "artifacts" / "visual-review"
    output_root.mkdir(parents=True, exist_ok=True)
    font = ImageFont.load_default(size=16)
    small = ImageFont.load_default(size=13)
    segment_length = 60 if duration > 60 else duration
    segment_count = max(1, math.ceil(duration / segment_length))
    manifest = []
    for segment in range(segment_count):
        start = segment * segment_length
        end = min(duration, start + segment_length)
        count = 12 if end - start > 10 else 6
        columns = 4 if count == 12 else 3
        rows = math.ceil(count / columns)
        width, image_height, label_height, header = 384, 216, 30, 48
        sheet = Image.new("RGB", (columns * width, header + rows * (image_height + label_height)), "#10131d")
        draw = ImageDraw.Draw(sheet)
        draw.text((14, 14), f"Native {report['configuration']['model']} technical review | {start:.0f}-{end:.0f}s | Not creative approval", fill="#f4f0e8", font=font)
        frames = []
        for index in range(count):
            seconds = start + ((index + 0.5) / count) * (end - start)
            target = output_root / f"frame-{start:06.1f}-{index:02d}.jpg"
            result = subprocess.run([
                ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-ss", f"{seconds:.3f}", "-i", str(source),
                "-frames:v", "1", "-vf", f"scale={width}:{image_height}:force_original_aspect_ratio=decrease,pad={width}:{image_height}:(ow-iw)/2:(oh-ih)/2:black", "-q:v", "2", str(target),
            ], capture_output=True, text=True, timeout=30)
            if result.returncode or not target.exists():
                raise RuntimeError(f"Frame extraction failed at {seconds}: {result.stderr}")
            with Image.open(target) as image:
                sheet.paste(image.convert("RGB"), ((index % columns) * width, header + (index // columns) * (image_height + label_height)))
            x, y = (index % columns) * width, header + (index // columns) * (image_height + label_height) + image_height
            draw.text((x + 8, y + 7), f"{seconds:.3f}s | frame {index + 1}/{count}", fill="#d8a85c", font=small)
            frames.append({"seconds": round(seconds, 3), "path": str(target)})
        sheet_path = output_root / f"contact-sheet-{start:06.1f}-{end:06.1f}.jpg"
        sheet.save(sheet_path, quality=90, optimize=True)
        manifest.append({"startSeconds": start, "endSeconds": end, "path": str(sheet_path), "frames": frames, "reviewStatus": "automated-extraction-only-human-frame-and-motion-review-required"})
    (output_root / "contact-sheet-manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return manifest


def main():
    parser = argparse.ArgumentParser(description="Validate native soak media and produce post-warm-up evidence.")
    parser.add_argument("--run-root", required=True)
    parser.add_argument("--contact-sheets", action="store_true")
    args = parser.parse_args()
    run_root = Path(args.run_root)
    if not run_root.is_absolute():
        run_root = ROOT / run_root
    run_root = run_root.resolve()
    report = load_json(run_root / "soak-report.json")
    samples = [json.loads(line) for line in (run_root / "telemetry.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    media = media_checks(run_root, report)
    copies = copied_master_checks(report)
    native_clips = native_clip_checks(run_root, report)
    errors = [sample for sample in samples if sample.get("telemetryError")]
    required = {
        "runnerPassed": report["status"] == "passed",
        "goalReached": report["goalReached"] is True,
        "noFailedJobs": report["workload"]["failedJobs"] == 0,
        "noRetries": not report["workload"]["retries"],
        "noTelemetryErrors": not errors,
        "cleanupVerified": bool(report.get("cleanup", {}).get("servicesStopped")),
        "allMediaChecksPassed": bool(media) and all(item["passed"] for item in media),
        "copiedMastersVerified": bool(copies) and all(item["passed"] for item in copies),
        "allNativeClipChecksPassed": bool(native_clips) and all(item["passed"] for item in native_clips),
    }
    if report["configuration"]["productionSeconds"] >= 300:
        required["nativeLongFormCoverage"] = report.get("nativeLongFormCoverage") is True
        if report["configuration"].get("maxJobs") == 1:
            required["exactlyOneCompletedLongFormJob"] = report["workload"]["completedJobs"] == 1
        if report["configuration"]["model"] == "ltx13b" and report["configuration"]["quality"] == "cinema":
            required["oneSecondShotCoverage"] = report["workload"]["completedShots"] == report["configuration"]["productionSeconds"]
            required["expectedNativeFrames"] = report["workload"]["completedNativeFrames"] == report["configuration"]["productionSeconds"] * 25
    if report["configuration"].get("requireThermal") or report["configuration"].get("maxGpuTemperatureCelsius") is not None:
        thermal = report.get("thermalEvidence", {})
        required["thermalTelemetryPresent"] = thermal.get("samples", 0) > 0
        if report["configuration"].get("maxGpuTemperatureCelsius") is not None:
            required["configuredTemperatureLimit"] = thermal.get("withinConfiguredLimit") is True
    summary = {
        "schema": "content-engine/soak-acceptance-summary-v1",
        "status": "passed" if all(required.values()) else "failed",
        "runId": report["runId"],
        "elapsedActiveSeconds": report["elapsedActiveSeconds"],
        "configuration": report["configuration"],
        "workload": report["workload"],
        "requiredChecks": required,
        "postFirstJobMemory": memory_analysis(samples, report["jobs"]),
        "telemetrySamples": len(samples),
        "telemetryErrors": len(errors),
        "copiedMasterChecks": copies,
        "nativeClipChecks": native_clips,
        "mediaChecks": media,
        "thermalAssessment": report["thermalAssessment"],
        "creativeApprovalStatus": "not-assessed-human-frame-motion-and-sound-review-required",
        "contactSheets": contact_sheets(run_root, report) if args.contact_sheets else [],
        "limitations": [
            "Technical acceptance is not cinema-quality, creative, thermal, accessibility, rights, consent, legal, or deployment approval.",
            "Contact sheets sample frames and cannot establish motion quality or full-program continuity.",
        ],
    }
    target = run_root / "acceptance-summary.json"
    target.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(json.dumps({key: value for key, value in summary.items() if key not in {"mediaChecks", "contactSheets"}}, indent=2))
    if summary["status"] != "passed":
        raise SystemExit(1)


if __name__ == "__main__":
    main()
