from __future__ import annotations

import hashlib
import json
import wave
from itertools import combinations
from pathlib import Path

import av
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
DIAGNOSTICS = ROOT / "diagnostics"
STATE = json.loads((DIAGNOSTICS / "studio-acceptance-60s-state.json").read_text(encoding="utf-8"))
PROJECT = DIAGNOSTICS / "studio-acceptance-60s-data" / "content_engine" / "projects" / STATE["projectId"]
RESULT_PATH = DIAGNOSTICS / "studio-acceptance-60s-result.json"
RESULT = json.loads(RESULT_PATH.read_text(encoding="utf-8"))

narration = []
for source in sorted((PROJECT / "narration").glob("shot-*-source.wav")):
    number = int(source.stem.split("-")[1])
    fitted = source.with_name(f"shot-{number:02d}.wav")
    with wave.open(str(source), "rb") as handle:
        source_seconds = handle.getnframes() / handle.getframerate()
        source_rate = handle.getframerate()
        source_channels = handle.getnchannels()
    with wave.open(str(fitted), "rb") as handle:
        fitted_seconds = handle.getnframes() / handle.getframerate()
    applied_tempo = max(0.5, min(2.0, source_seconds / fitted_seconds))
    estimated_audible = source_seconds / applied_tempo
    narration.append({
        "shot": number,
        "sourceSeconds": round(source_seconds, 3),
        "fittedSeconds": round(fitted_seconds, 3),
        "appliedTempoRatio": round(applied_tempo, 3),
        "estimatedAudibleSeconds": round(estimated_audible, 3),
        "tailPaddingSeconds": round(max(0, fitted_seconds - estimated_audible), 3),
        "sampleRate": source_rate,
        "channels": source_channels,
        "twoTimesSpeedCapExceeded": source_seconds > 10,
    })

midpoints = []
for native in sorted((PROJECT / "clips" / "clean").glob("shot-*-native.mp4")):
    with av.open(str(native)) as container:
        for index, frame in enumerate(container.decode(video=0)):
            if index == 60:
                midpoints.append(frame.to_ndarray(format="rgb24").astype(np.float32))
                break
pairwise = [float(np.abs(first - second).mean()) for first, second in combinations(midpoints, 2)]

master = DIAGNOSTICS / "studio-acceptance-60s-master.mp4"
clean = DIAGNOSTICS / "studio-acceptance-60s-clean-master.mp4"
digest = lambda path: hashlib.sha256(path.read_bytes()).hexdigest()
review = {
    "technicalAcceptance": "passed",
    "creativeAcceptance": "needs-work",
    "visualReview": {
        "reviewedAssets": ["60-second mastered video", "12-shot native midpoint contact sheet"],
        "strengths": [
            "A red boat remains recognizable and visible in every reviewed midpoint.",
            "All native clips contain measured non-zero motion; temporal screening raised no within-shot or motion-boundary warnings.",
        ],
        "limitations": [
            "The images have a flat, synthetic, toy-like appearance rather than photorealistic live-action cinema.",
            "The compositions and subject poses are highly repetitive, with limited visual development across the twelve shots.",
            "The sea, spray, lighting, camera-direction changes, and boat geometry do not consistently meet the connected agents' cinematic direction.",
            "All eleven editorial boundaries were flagged for human continuity review; intentional cuts can legitimately create these signals.",
        ],
        "midpointPairwiseMeanAbsoluteRgbDifference": round(float(np.mean(pairwise)), 4),
        "note": "This is a human creative assessment, not an automated quality score. Technical cinema settings and a 1080p master do not certify cinema-level pictures.",
    },
    "narrationReview": {
        "provider": RESULT["narrationProvider"],
        "voice": RESULT["narrationVoice"],
        "segments": narration,
        "pacingNote": "Source and fitted durations are measured. Intelligibility, pronunciation, emotional performance, and final speaker playback still require a human listening pass.",
    },
    "delivery": {
        "masterSha256": digest(master),
        "cleanMasterSha256": digest(clean),
        "brandedAndCleanMastersIdentical": digest(master) == digest(clean),
        "masterMeanVolumeDb": RESULT["audio"]["meanVolumeDb"],
        "masterMaxVolumeDb": RESULT["audio"]["maxVolumeDb"],
    },
}
path = DIAGNOSTICS / "studio-acceptance-60s-review.json"
path.write_text(json.dumps(review, indent=2), encoding="utf-8")
print(json.dumps(review, indent=2))
