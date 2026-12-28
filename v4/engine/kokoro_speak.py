"""Local Kokoro-82M narration worker for Content Engine v4.

Runs inside the bundled engine runtime (CPU ONNX, no network). Reads one JSON request from stdin:
  {"model": "...onnx", "voices": "...bin", "segments": [{"id": "shot-01", "text": "...", "voice": "marin", "speed": 1.0, "output": "C:/.../shot-01.wav"}]}
and writes one JSON result line to stdout:
  {"segments": [{"id": "shot-01", "output": "...", "sampleRate": 24000, "durationSeconds": 3.2, "voice": "af_sarah"}]}
Diagnostics go to stderr only.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import soundfile as sf

VOICE_ALIASES = {
    "marin": "af_sarah",
    "cedar": "am_michael",
    "alloy": "af_alloy",
    "ash": "am_liam",
    "ballad": "bf_emma",
    "coral": "af_bella",
    "echo": "am_echo",
    "fable": "bm_fable",
    "nova": "af_nova",
    "onyx": "am_onyx",
    "sage": "bm_george",
    "shimmer": "af_sky",
    "verse": "am_adam",
}
SUPPORTED_VOICES = set(VOICE_ALIASES.values())


def resolve_voice(requested: str) -> str:
    voice = VOICE_ALIASES.get(requested, requested)
    if voice not in SUPPORTED_VOICES:
        raise ValueError(f"Unsupported Kokoro voice: {requested}")
    return voice


def main() -> int:
    request = json.loads(sys.stdin.read())
    model_path = Path(request["model"])
    voices_path = Path(request["voices"])
    segments = request.get("segments") or []
    if not segments:
        print(json.dumps({"segments": []}))
        return 0

    # Import lazily so --help/empty requests and import errors are reported cleanly.
    from kokoro_onnx import Kokoro

    kokoro = Kokoro(str(model_path), str(voices_path))
    results = []
    for segment in segments:
        text = str(segment.get("text", "")).strip()
        if not text:
            raise ValueError(f"Narration segment {segment.get('id')} has no text.")
        output = Path(segment["output"])
        output.parent.mkdir(parents=True, exist_ok=True)
        voice = resolve_voice(str(segment.get("voice") or "marin"))
        speed = float(segment.get("speed") or 1.0)
        if not 0.5 <= speed <= 2.0:
            raise ValueError("Kokoro speed must be between 0.5 and 2.0.")
        language = "en-gb" if voice.startswith("b") else "en-us"
        samples, sample_rate = kokoro.create(text, voice=voice, speed=speed, lang=language)
        samples = np.asarray(samples, dtype=np.float32)
        if samples.size == 0:
            raise RuntimeError("Kokoro returned an empty recording.")
        sf.write(str(output), samples, int(sample_rate), format="WAV", subtype="PCM_16")
        results.append({
            "id": segment.get("id"),
            "output": str(output),
            "voice": voice,
            "sampleRate": int(sample_rate),
            "durationSeconds": round(float(samples.shape[0]) / float(sample_rate), 3),
            "text": text,
        })
    print(json.dumps({"segments": results}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:  # surface a single clear error to the Node caller
        print(f"Kokoro narration failed: {error}", file=sys.stderr)
        sys.exit(1)
