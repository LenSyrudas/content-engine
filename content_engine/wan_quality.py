"""Evaluate the visible part of a Wan take before it becomes motion context."""
from __future__ import annotations

import base64
import hashlib
import io
import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

from .llm import LLMClient
from .temporal import analyze_frames
from .cadence import stalled_frames


REVIEW_FORMAT = {
    "type": "object",
    "properties": {
        "severity": {"type": "string", "enum": ["none", "minor", "major"]},
        "actionMatches": {"type": "boolean"},
        "actionScore": {"type": "integer", "minimum": 0, "maximum": 10},
        "physicsScore": {"type": "integer", "minimum": 0, "maximum": 10},
        "observation": {"type": "string"},
        "correction": {"type": "string"},
    },
    "required": ["observation", "severity", "actionMatches", "actionScore", "physicsScore", "correction"],
}


def _sample(ffmpeg, path, skip, count, portrait):
    width, height = (180, 320) if portrait else (320, 180)
    result = subprocess.run([
        ffmpeg, "-v", "error", "-i", str(path), "-an", "-vf",
        f"trim=start_frame={skip}:end_frame={skip + count},setpts=PTS-STARTPTS,"
        f"scale={width}:{height}:force_original_aspect_ratio=decrease,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2",
        "-fps_mode", "passthrough", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
    ], capture_output=True, check=True)
    return np.frombuffer(result.stdout, dtype=np.uint8).reshape(-1, height, width, 3)


def _sheet(frames):
    height, width = frames.shape[1:3]
    columns = 4 if width > height else 6
    sheet = Image.new("RGB", (width * columns, height * (12 // columns)))
    for i, index in enumerate(np.linspace(0, len(frames) - 1, 12).round().astype(int)):
        sheet.paste(Image.fromarray(frames[index]), (i % columns * width, i // columns * height))
    return sheet


def _encode(image):
    buffer = io.BytesIO()
    image.save(buffer, format="JPEG", quality=90)
    return base64.b64encode(buffer.getvalue()).decode("ascii")


def compare_takes(ffmpeg, paths, shot, spec, context_frames):
    """Compare tied takes against the current action, without asking for later story beats."""
    sheets = [_sheet(_sample(ffmpeg, path, context_frames, round(shot.duration * 24),
                             spec.dimensions[1] > spec.dimensions[0])) for path in paths]
    width, height = sheets[0].size
    pair = Image.new("RGB", (width, 2 * height + 20))
    pair.paste(sheets[0])
    pair.paste(sheets[1], (0, height + 20))
    pair.thumbnail((1536, 1536))
    result = LLMClient.local_story(
        spec.vision_model,
        "Compare two alternate takes of ONE shot. Above the black separator is take 1, below it take 2. "
        "Each half contains twelve frames in chronological reading order. Which take better performs the "
        "specified action, even if neither completes it? Prefer coherent physical movement, correct spatial "
        "relationships and visible progress toward the end pose. Ignore events outside this shot. "
        "Choose 1 or 2, or 0 if indistinguishable. Give a one-sentence visual observation.",
        json.dumps({"action": shot.motion, "camera": shot.camera, "scene": shot.visual_prompt}),
        images=[_encode(pair)], schema={"type": "object", "properties": {
            "observation": {"type": "string"}, "preferred": {"type": "integer", "enum": [0, 1, 2]}},
            "required": ["observation", "preferred"]},
    )
    if type(result.get("preferred")) is not int or result["preferred"] not in (0, 1, 2):
        raise ValueError("Invalid take comparison")
    return {"preferred": result["preferred"], "observation": str(result.get("observation", ""))[:400]}


def assess(ffmpeg, path, shot, spec, context_frames, reference):
    expected = round(shot.duration * 24)
    frames = _sample(ffmpeg, path, context_frames, expected, spec.dimensions[1] > spec.dimensions[0])
    flags = []
    if len(frames) != expected:
        return {"penalty": 1000, "retry": True, "flags": ["incomplete clip"], "frames": len(frames)}
    gray = [np.asarray(Image.fromarray(frame).convert("L").resize((160, 90))) for frame in frames]
    metrics, _ = analyze_frames(gray[::2])
    penalty = 0
    if len(gray) > 1:
        deltas = np.abs(np.diff(np.stack(gray).astype(np.int16), axis=0)).mean(axis=(1, 2))
        if len(gray) >= 24 and deltas.max() < 0.1:
            flags.append("frozen picture")
            penalty += 80
        if context_frames:
            with Image.open(reference) as sequence:
                sequence.seek(context_frames - 1)
                prior = ImageOps.pad(sequence.convert("L"), (frames.shape[2], frames.shape[1]))
                first = np.asarray(prior.resize((160, 90)), dtype=np.int16)
                jump = float(np.abs(gray[0] - first).mean())
                if jump > max(12, float(np.median(deltas)) * 8):
                    flags.append("continuation jump")
                    penalty += 35
    stalls = stalled_frames(np.asarray(gray))
    if len(stalls) >= max(3, len(gray) // 16):
        flags.append("uneven frame pacing")
        penalty += min(18, len(stalls))
    warps = metrics["warpReviewPairs"] + metrics["ambiguousMotionPairs"]
    if warps or metrics["motionSpikes"]:
        flags.append("motion irregularity")
        penalty += min(30, 6 * warps + 3 * metrics["motionSpikes"])
    visual = None
    if spec.vision_model:
        try:
            visual = LLMClient.local_story(
                spec.vision_model,
                "You are a film continuity reviewer. The image shows twelve evenly spaced frames, read left to right "
                "then top to bottom. Evaluate only visible evidence against the requested action. Major means a clear "
                "missing or wrong action, identity switch, impossible body deformation or physical discontinuity. "
                "Check chronological order: reject reactions before contact, action replay, sudden reversals, "
                "gliding feet, subjects passing through objects or vanishing, implausible gravity and changing geometry. "
                "For walking check actual travel against fixed landmarks, alternating foot plants and weight transfer. "
                "For falling check that loss of support precedes the descent and impacts follow body contact. "
                "Score actionScore from 0 (none of the action) to 5 (partial action) to 10 (all essential action). "
                "Score physicsScore from 0 (impossible geometry) to 10 (fully natural movement and contact). "
                "Only judge the supplied shot action. Give partial credit for visible progress toward the end pose. "
                "Do not penalize motion blur, water spray, occlusion or missing moments between samples. If uncertain "
                "choose minor and actionMatches=true. Give one brief observation and a short, positive, concrete "
                "direction for another take, preserving the subject, location, camera and action. No new story events.",
                json.dumps({"scene": shot.visual_prompt, "action": shot.motion,
                            "continuity": spec.continuity_bible}),
                images=[_encode(_sheet(frames))], schema=REVIEW_FORMAT,
            )
            if visual.get("severity") not in ("none", "minor", "major") or type(visual.get("actionMatches")) is not bool:
                raise ValueError("Invalid visual review")
            if any(type(visual.get(key)) is not int or not 0 <= visual[key] <= 10 for key in ("actionScore", "physicsScore")):
                raise ValueError("Invalid visual scores")
            visual = {"severity": visual["severity"], "actionMatches": visual["actionMatches"],
                      "actionScore": visual["actionScore"], "physicsScore": visual["physicsScore"],
                      "observation": str(visual.get("observation", ""))[:450],
                      "correction": str(visual.get("correction", "")).strip()}
            penalty += 3 * (10 - visual["actionScore"]) + 4 * (10 - visual["physicsScore"])
            if visual["severity"] != "none":
                flags.append(f"{visual['severity']} visual defect")
                penalty += 25 if visual["severity"] == "major" else 2
            if not visual["actionMatches"]:
                flags.append("action mismatch")
                penalty += 25
            if visual["physicsScore"] <= 5 or visual["actionScore"] <= 5:
                flags.append("low visual score")
                penalty = max(penalty, 25)
        except (RuntimeError, ValueError):
            visual = None
            flags.append("vision unavailable")
    return {"frames": len(frames), "cadenceStalls": len(stalls), "penalty": penalty, "retry": penalty >= 25, "flags": flags,
            "vision": visual, "motionSpikes": metrics["motionSpikes"], "warpSignals": warps}


def choose_take(ffmpeg, spec, shot, target: Path, checkpoint: Path, direction, reference,
                context_frames, generate, progress, resume):
    """Keep separate native files and prompt checkpoints until the winning take is known."""
    reviews = []
    candidates = []
    retry_error = None
    for index in range(2):
        seed = (shot.seed + index * 2654435761) % 2**32
        prompt = direction
        take = target.with_name(f"{target.stem}-take-{index + 1}.mp4")
        task = checkpoint if not index else checkpoint.with_suffix(".retake.json")
        record = take.with_suffix(".json")
        if index:
            instruction = (reviews[0].get("vision") or {}).get("correction")
            prompt = direction + " " + (instruction or "Keep a stable camera, coherent body proportions and smooth, continuous movement.")
            progress({"stage": "render", "message": f"Shot {shot.number}: rendering one alternate take"})
        fingerprint = hashlib.sha256(json.dumps([prompt, seed, shot.duration, spec.quality, spec.aspect_ratio,
                                                context_frames], ensure_ascii=False).encode())
        if reference:
            fingerprint.update(reference.read_bytes())
        fingerprint.update(spec.vision_model.encode())
        key = fingerprint.hexdigest()
        cached = None
        if resume and record.exists() and take.exists():
            try:
                saved = json.loads(record.read_text(encoding="utf-8"))
                if saved["key"] == key and saved["bytes"] == take.stat().st_size:
                    cached = saved
            except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError):
                # A torn cache record must cost one regeneration, not crash the resume.
                cached = None
        if cached:
            details, review = cached["details"], cached["review"]
        else:
            if not resume or record.exists():
                task.unlink(missing_ok=True)
            record.unlink(missing_ok=True)
            try:
                details = generate(prompt, take, task, seed)
                progress({"stage": "render", "message": f"Shot {shot.number}: checking take {index + 1} for motion and visual defects"})
                try:
                    review = assess(ffmpeg, take, shot, spec, context_frames, reference)
                except subprocess.CalledProcessError:
                    review = {"frames": 0, "penalty": 1000, "retry": True, "flags": ["unreadable video"]}
            except RuntimeError as exc:
                if not candidates or reviews[0]["penalty"] >= 1000:
                    raise
                retry_error = str(exc)[:350]
                break
            temp = record.with_suffix(".tmp")
            temp.write_text(json.dumps({"key": key, "bytes": take.stat().st_size, "details": details, "review": review}), encoding="utf-8")
            temp.replace(record)
        reviews.append({
            **review, "take": index + 1, "seed": seed, "file": take.name,
            "directionSha256": hashlib.sha256(prompt.encode("utf-8")).hexdigest(),
        })
        candidates.append((take, details, prompt))
        if not review["retry"]:
            break

    winner = 0
    comparison = None
    if len(reviews) == 2:
        comparable = not reviews[0].get("vision") or reviews[1].get("vision") or reviews[0]["penalty"] >= 1000
        if comparable and reviews[1]["penalty"] < reviews[0]["penalty"]:
            winner = 1
        elif reviews[0]["penalty"] == reviews[1]["penalty"] and all(r.get("vision") for r in reviews):
            try:
                comparison = compare_takes(ffmpeg, [c[0] for c in candidates], shot, spec, context_frames)
                if comparison["preferred"] == 2:
                    winner = 1
            except (RuntimeError, ValueError, subprocess.CalledProcessError):
                comparison = {"preferred": 0, "observation": "Comparison unavailable. Kept the original."}
    best = reviews[winner]
    if best["penalty"] >= 1000:
        # Explicitly retrying a failed job must request fresh outputs, not replay two corrupt files.
        for candidate, _, _ in candidates:
            candidate.with_suffix(".json").unlink(missing_ok=True)
        checkpoint.unlink(missing_ok=True)
        checkpoint.with_suffix(".retake.json").unlink(missing_ok=True)
        raise RuntimeError(f"Wan did not deliver enough readable frames for shot {shot.number} on either take.")
    take, details, prompt = candidates[winner]
    shutil.copyfile(take, target)
    details["qualityReview"] = {
        "model": spec.vision_model or None, "selectedTake": winner + 1, "takes": reviews,
        "status": "review" if best["retry"] or "vision unavailable" in best["flags"] else "pass",
        "retryError": retry_error, "comparison": comparison,
    }
    return details, prompt, best["seed"]
