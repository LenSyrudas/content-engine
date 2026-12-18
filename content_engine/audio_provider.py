from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from pathlib import Path


class SpeechClient:
    """Speech API narration with explicit provider failures and retry handling."""

    VOICES = ["marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"]

    def __init__(self) -> None:
        llm_is_local = os.environ.get("CONTENT_MACHINE_LLM_BASE_URL", "").rstrip("/") == "http://127.0.0.1:11434/v1"
        fallback_key = "" if llm_is_local else os.environ.get("CONTENT_MACHINE_LLM_API_KEY", "")
        self.api_key = os.environ.get("CONTENT_ENGINE_AUDIO_API_KEY") or fallback_key
        self.base_url = os.environ.get("CONTENT_ENGINE_AUDIO_BASE_URL", "https://api.openai.com/v1").rstrip("/")
        self.model = os.environ.get("CONTENT_ENGINE_AUDIO_MODEL", "gpt-4o-mini-tts")
        self.timeout = int(os.environ.get("CONTENT_ENGINE_AUDIO_TIMEOUT", "120"))

    @property
    def enabled(self) -> bool:
        return bool(self.api_key)

    def synthesize(self, text: str, voice: str, target: Path, instructions: str = "Deliver natural, intelligible cinematic narration with controlled pacing.") -> Path:
        if not self.enabled:
            raise RuntimeError("Configure a speech provider before enabling AI narration.")
        if voice not in self.VOICES:
            raise ValueError("Choose a supported narration voice.")
        if not text.strip():
            raise ValueError("Narration text cannot be empty.")
        payload = {
            "model": self.model,
            "voice": voice,
            "input": text,
            "instructions": instructions,
            "response_format": "wav",
        }
        for attempt in range(4):
            request = urllib.request.Request(
                f"{self.base_url}/audio/speech",
                data=json.dumps(payload).encode("utf-8"),
                headers={"Authorization": f"Bearer {self.api_key}", "Content-Type": "application/json"},
                method="POST",
            )
            try:
                with urllib.request.urlopen(request, timeout=self.timeout) as response:
                    content = response.read()
                if len(content) < 100:
                    raise RuntimeError("The speech provider returned an empty recording.")
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(content)
                return target
            except urllib.error.HTTPError as exc:
                detail = exc.read().decode("utf-8", errors="replace")[:800]
                if not (exc.code == 429 or exc.code >= 500) or attempt == 3:
                    raise RuntimeError(f"Speech provider HTTP {exc.code}: {detail}") from exc
            except (urllib.error.URLError, TimeoutError) as exc:
                if attempt == 3:
                    raise RuntimeError(f"Speech provider connection failed: {exc}") from exc
            time.sleep(2 ** attempt)
        raise RuntimeError("Speech generation failed.")
