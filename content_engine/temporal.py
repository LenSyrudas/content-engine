from __future__ import annotations

import math
import subprocess
from pathlib import Path
from typing import Any

import numpy as np


ANALYSIS_WIDTH = 160
ANALYSIS_HEIGHT = 90
SAMPLING_FPS = 12
CONFIDENCE_THRESHOLD = 0.015
WARP_DISAGREEMENT_THRESHOLD = 2.0
WARP_RESIDUAL_THRESHOLD = 8.0
MOTION_SPEED_THRESHOLD = 3.0
AMBIGUOUS_PEAK_RATIO_THRESHOLD = 0.65
REGIONS = (
    (0, 0, 160, 90),
    (40, 13, 80, 64),
    (0, 0, 80, 64),
    (80, 0, 80, 64),
    (40, 26, 80, 64),
)


def phase_correlation(previous: np.ndarray, current: np.ndarray) -> dict[str, float]:
    """Estimate translation and whether another strong motion peak competes with it."""
    if previous.shape != current.shape or previous.ndim != 2:
        raise ValueError("Phase correlation requires equally sized grayscale frames.")
    height, width = previous.shape
    first = previous.astype(np.float32)
    second = current.astype(np.float32)
    if float(first.std()) < 0.5 or float(second.std()) < 0.5:
        return {"dx": 0.0, "dy": 0.0, "confidence": 0.0, "peak": 0.0, "secondaryPeakRatio": 0.0}
    window = np.outer(np.hanning(height), np.hanning(width)).astype(np.float32)
    first = (first - float(first.mean())) * window
    second = (second - float(second.mean())) * window
    first_fft = np.fft.fft2(first)
    second_fft = np.fft.fft2(second)
    cross = first_fft * np.conj(second_fft)
    magnitude = np.abs(cross)
    normalized = np.divide(cross, magnitude, out=np.zeros_like(cross), where=magnitude > 1e-8)
    correlation = np.fft.ifft2(normalized).real
    peak_y, peak_x = np.unravel_index(int(np.argmax(correlation)), correlation.shape)
    peak = float(correlation[peak_y, peak_x])
    dx = int(peak_x - (width if peak_x > width // 2 else 0))
    dy = int(peak_y - (height if peak_y > height // 2 else 0))
    # A previous-to-current right/down shift appears at a negative wrapped peak.
    dx, dy = -dx, -dy
    positive = np.maximum(correlation, 0)
    confidence = max(0.0, min(1.0, peak / float(positive.sum() + 1e-8))) if peak > 0 else 0.0
    yy, xx = np.indices(correlation.shape)
    distance_y = np.minimum((yy - peak_y) % height, (peak_y - yy) % height)
    distance_x = np.minimum((xx - peak_x) % width, (peak_x - xx) % width)
    secondary = correlation.copy()
    secondary[(distance_y <= 3) & (distance_x <= 3)] = -np.inf
    secondary_peak = float(np.max(secondary))
    secondary_ratio = max(0.0, secondary_peak / peak) if peak > 0 else 0.0
    return {
        "dx": float(dx), "dy": float(dy), "confidence": float(confidence), "peak": peak,
        "secondaryPeakRatio": float(secondary_ratio),
    }


def translation_residual(previous: np.ndarray, current: np.ndarray, dx: float, dy: float) -> float:
    """Mean grayscale error after integer translation, excluding wrapped edges."""
    height, width = previous.shape
    x, y = int(round(dx)), int(round(dy))
    if abs(x) >= width or abs(y) >= height:
        return 255.0
    previous_x = slice(max(0, -x), min(width, width - x))
    current_x = slice(max(0, x), min(width, width + x))
    previous_y = slice(max(0, -y), min(height, height - y))
    current_y = slice(max(0, y), min(height, height + y))
    first = previous[previous_y, previous_x].astype(np.float32)
    second = current[current_y, current_x].astype(np.float32)
    return float(np.abs(first - second).mean())


def _percentile(values: list[float], percentile: float) -> float:
    return round(float(np.percentile(np.asarray(values, dtype=np.float32), percentile)), 6) if values else 0.0


def analyze_frames(frames: list[np.ndarray]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    pairs: list[dict[str, Any]] = []
    center_x, center_y, center_width, center_height = REGIONS[1]
    center_region = (slice(center_y, center_y + center_height), slice(center_x, center_x + center_width))
    for frame_index, (previous, current) in enumerate(zip(frames, frames[1:]), start=1):
        measurements = []
        center_measurement = None
        for region_index, (x, y, width, height) in enumerate(REGIONS):
            region = (slice(y, y + height), slice(x, x + width))
            measurement = phase_correlation(previous[region], current[region])
            if region_index == 1:
                center_measurement = measurement
            if measurement["confidence"] >= CONFIDENCE_THRESHOLD:
                measurements.append(measurement)
        if measurements:
            vectors = np.asarray([[item["dx"], item["dy"]] for item in measurements], dtype=np.float32)
            vector = np.median(vectors, axis=0)
            disagreement = float(np.median(np.linalg.norm(vectors - vector, axis=1)))
            confidence = float(np.median([item["confidence"] for item in measurements]))
        else:
            vector = np.zeros(2, dtype=np.float32)
            disagreement = 0.0
            confidence = 0.0
        dx, dy = float(vector[0]), float(vector[1])
        speed = float(math.hypot(dx, dy))
        residual = translation_residual(previous, current, dx, dy)
        center_residual = translation_residual(previous[center_region], current[center_region], dx, dy)
        secondary_peak_ratio = center_measurement["secondaryPeakRatio"] if center_measurement else 0.0
        ambiguous_motion = bool(
            center_measurement and center_measurement["confidence"] >= CONFIDENCE_THRESHOLD
            and secondary_peak_ratio >= AMBIGUOUS_PEAK_RATIO_THRESHOLD
            and center_residual > WARP_RESIDUAL_THRESHOLD
        )
        warp_review = len(measurements) >= 2 and disagreement > WARP_DISAGREEMENT_THRESHOLD and residual > WARP_RESIDUAL_THRESHOLD
        pairs.append({
            "frame": frame_index,
            "dx": round(dx, 4), "dy": round(dy, 4), "speed": round(speed, 6),
            "confidence": round(confidence, 6), "reliableRegions": len(measurements),
            "regionalDisagreement": round(disagreement, 6),
            "postTranslationResidual": round(residual, 6),
            "centerPostTranslationResidual": round(center_residual, 6),
            "centerSecondaryPeakRatio": round(secondary_peak_ratio, 6),
            "ambiguousMotionReview": ambiguous_motion,
            "warpReview": warp_review,
        })

    reliable = [pair for pair in pairs if pair["reliableRegions"]]
    speeds = [pair["speed"] for pair in reliable]
    baseline = float(np.median(speeds)) if speeds else 0.0
    spike_threshold = max(MOTION_SPEED_THRESHOLD, baseline * 4)
    spikes = [pair["frame"] for pair in reliable if pair["speed"] > spike_threshold]
    for pair in pairs:
        pair["motionSpike"] = pair["frame"] in spikes
    disagreements = [pair["regionalDisagreement"] for pair in reliable]
    residuals = [pair["postTranslationResidual"] for pair in reliable]
    center_residuals = [pair["centerPostTranslationResidual"] for pair in reliable]
    peak_ratios = [pair["centerSecondaryPeakRatio"] for pair in reliable]
    confidences = [pair["confidence"] for pair in reliable]
    warp_reviews = [pair["frame"] for pair in pairs if pair["warpReview"]]
    ambiguous_reviews = [pair["frame"] for pair in pairs if pair["ambiguousMotionReview"]]
    metrics = {
        "analysisWidth": ANALYSIS_WIDTH, "analysisHeight": ANALYSIS_HEIGHT,
        "samplingFps": SAMPLING_FPS, "analyzedFrames": len(frames), "analyzedPairs": len(pairs),
        "medianMotionPixels": _percentile(speeds, 50), "p95MotionPixels": _percentile(speeds, 95),
        "medianMotionConfidence": _percentile(confidences, 50),
        "medianRegionalDisagreementPixels": _percentile(disagreements, 50),
        "p95PostTranslationResidual": _percentile(residuals, 95),
        "p95CenterPostTranslationResidual": _percentile(center_residuals, 95),
        "medianCenterSecondaryPeakRatio": _percentile(peak_ratios, 50),
        "ambiguousMotionPairs": len(ambiguous_reviews), "ambiguousMotionFrames": ambiguous_reviews,
        "motionSpikes": len(spikes), "motionSpikeFrames": spikes,
        "motionSpikeThresholdPixels": round(spike_threshold, 6),
        "unreliableMeasurements": len(pairs) - len(reliable),
        "warpReviewPairs": len(warp_reviews), "warpReviewFrames": warp_reviews,
        "status": "review" if spikes or warp_reviews or ambiguous_reviews else "pass" if pairs else "not-applicable",
    }
    return metrics, pairs


def compare_boundary_motion(previous: dict[str, Any], following: dict[str, Any]) -> dict[str, Any]:
    previous_pairs = previous.get("_temporalPairs") or []
    following_pairs = following.get("_temporalPairs") or []
    if not previous_pairs or not following_pairs:
        return {"status": "insufficient-data", "reason": "No adjacent motion measurements."}
    first = previous_pairs[-1]
    second = following_pairs[0]
    if not first["reliableRegions"] or not second["reliableRegions"]:
        return {"status": "insufficient-data", "reason": "Low-confidence motion beside the boundary."}
    speed_change = abs(first["speed"] - second["speed"])
    dot = first["dx"] * second["dx"] + first["dy"] * second["dy"]
    denominator = first["speed"] * second["speed"]
    direction_change = math.degrees(math.acos(max(-1.0, min(1.0, dot / denominator)))) if denominator > 0.05 else 0.0
    speeds = [pair["speed"] for pair in previous_pairs + following_pairs if pair["reliableRegions"]]
    baseline = float(np.median(speeds)) if speeds else 0.0
    speed_discontinuity = speed_change > max(MOTION_SPEED_THRESHOLD, baseline * 5)
    direction_discontinuity = direction_change > 120 and min(first["speed"], second["speed"]) > 0.75
    return {
        "fromMotion": {key: first[key] for key in ("dx", "dy", "speed", "confidence")},
        "toMotion": {key: second[key] for key in ("dx", "dy", "speed", "confidence")},
        "speedChangePixels": round(speed_change, 6),
        "directionChangeDegrees": round(direction_change, 4),
        "status": "review" if speed_discontinuity or direction_discontinuity else "pass",
        "note": "Abrupt motion can be an intentional cut; review the pictures before treating it as a defect.",
    }


class TemporalAnalyzer:
    def __init__(self, ffmpeg: str) -> None:
        self.ffmpeg = ffmpeg

    def analyze_clip(self, target: Path, shot_number: int) -> dict[str, Any]:
        frame_bytes = ANALYSIS_WIDTH * ANALYSIS_HEIGHT
        process = subprocess.Popen([
            self.ffmpeg, "-hide_banner", "-loglevel", "error", "-i", str(target),
            "-an", "-vf", f"fps={SAMPLING_FPS},scale={ANALYSIS_WIDTH}:{ANALYSIS_HEIGHT},format=gray",
            "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1",
        ], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        frames = []
        try:
            while data := process.stdout.read(frame_bytes):
                if len(data) != frame_bytes:
                    raise RuntimeError(f"Temporal analysis received an incomplete frame for shot {shot_number}.")
                frames.append(np.frombuffer(data, dtype=np.uint8).reshape(ANALYSIS_HEIGHT, ANALYSIS_WIDTH).copy())
            stderr = process.stderr.read().decode(errors="replace")
            returncode = process.wait()
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
            process.stdout.close()
            process.stderr.close()
        if returncode or not frames:
            raise RuntimeError(f"Temporal analysis failed for shot {shot_number}: {stderr[-800:]}")
        metrics, pairs = analyze_frames(frames)
        metrics["_temporalPairs"] = pairs
        return metrics
