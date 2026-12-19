from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from pathlib import Path

from .config import loopback_endpoint

KOKORO_MODEL = "kokoro-82m"


class LocalVoiceClient:
    """Offline neural narration through the managed loopback Kokoro (or compatible) service."""

    def __init__(self) -> None:
        self.base_url = loopback_endpoint(os.environ.get("CONTENT_ENGINE_LOCAL_VOICE_BASE_URL", ""))
        self.voice = os.environ.get("CONTENT_ENGINE_LOCAL_VOICE_NAME", "en_US-lessac-medium")
        self.timeout = int(os.environ.get("CONTENT_ENGINE_LOCAL_VOICE_TIMEOUT", "180"))
        self.variation_supported: bool | None = None

    @property
    def enabled(self) -> bool:
        return bool(self.base_url)

    @property
    def model(self) -> str:
        return f"Local neural voice · {self.voice}"

    def synthesize(self, text: str, voice: str, target: Path, rate: float = 1.0, variation: float = 0.35) -> Path:
        if not self.enabled:
            raise RuntimeError("Install local narration (Kokoro) in AI provider setup before choosing generated narration.")
        if not text.strip():
            raise ValueError("Narration text cannot be empty.")
        selected_voice = voice.strip() or self.voice
        if len(selected_voice) > 120:
            raise ValueError("The local voice name is too long.")
        payload = {
            "text": text,
            "voice": selected_voice,
            "speed": round(max(0.5, min(2.0, float(rate))), 5),
            "length_scale": round(1 / max(0.75, min(1.25, rate)), 5),
            "noise_scale": round(max(0, min(1, variation)), 5),
            "noise_w_scale": round(max(0, min(1, variation * 1.2)), 5),
        }
        for attempt in range(3):
            request = urllib.request.Request(
                f"{self.base_url}/synthesize", data=json.dumps(payload).encode("utf-8"),
                headers={"Content-Type": "application/json"}, method="POST",
            )
            try:
                with urllib.request.urlopen(request, timeout=self.timeout) as response:
                    content = response.read()
                    variation_header = (response.headers.get("X-Content-Engine-Variation") or "").strip().lower()
                if variation_header in {"supported", "applied"}:
                    self.variation_supported = True
                elif variation_header in {"unsupported", "ignored"}:
                    self.variation_supported = False
                if len(content) < 100 or not content.startswith(b"RIFF"):
                    raise RuntimeError("The local voice service returned an invalid WAV recording.")
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(content)
                return target
            except urllib.error.HTTPError as exc:
                detail = exc.read().decode("utf-8", errors="replace")[:800]
                raise RuntimeError(f"Local voice HTTP {exc.code}: {detail}") from exc
            except (urllib.error.URLError, TimeoutError) as exc:
                if attempt == 2:
                    raise RuntimeError(f"Local voice service is not reachable at {self.base_url}: {exc}") from exc
                time.sleep(2 ** attempt)
        raise RuntimeError("Local voice generation failed.")

    @property
    def variation_honored(self) -> bool | None:
        """True/False from a service that reports capability (managed Kokoro reports False); None when unknown."""
        return self.variation_supported
