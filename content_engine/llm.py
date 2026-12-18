from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from typing import Any


class LLMClient:
    """Optional OpenAI-compatible JSON generator with deterministic fallbacks."""

    def __init__(self, local_model: str = "") -> None:
        self.local_model = local_model
        self.api_key = os.environ.get("CONTENT_MACHINE_LLM_API_KEY", "")
        self.base_url = os.environ.get(
            "CONTENT_MACHINE_LLM_BASE_URL", "https://api.openai.com/v1"
        ).rstrip("/")
        self.model = os.environ.get("CONTENT_MACHINE_LLM_MODEL", "gpt-4o-mini")
        self.timeout = int(os.environ.get("CONTENT_MACHINE_LLM_TIMEOUT", "45"))

    @property
    def enabled(self) -> bool:
        return bool(self.local_model or self.api_key)

    def generate_json(self, system: str, user: str) -> dict[str, Any] | None:
        if self.local_model:
            return self.local_story(self.local_model, system, user)
        if not self.enabled:
            return None
        attempts = max(1, min(4, int(os.environ.get("CONTENT_MACHINE_LLM_RETRIES", "3"))))
        role = system.split(",", 1)[0]
        for attempt in range(attempts):
            payload = {
                "model": self.model,
                "temperature": 0.8 if attempt == 0 else 0.2,
                "response_format": {"type": "json_object"},
                "messages": [
                    {"role": "system", "content": f"{system} Return only one strict, valid JSON object with no markdown or commentary."},
                    {"role": "user", "content": user},
                ],
            }
            request = urllib.request.Request(
                f"{self.base_url}/chat/completions",
                data=json.dumps(payload).encode("utf-8"),
                headers={
                    "Authorization": f"Bearer {self.api_key}",
                    "Content-Type": "application/json",
                },
                method="POST",
            )
            try:
                with urllib.request.urlopen(request, timeout=self.timeout) as response:
                    result = json.loads(response.read().decode("utf-8"))
                text = result["choices"][0]["message"]["content"]
                if isinstance(text, list):
                    text = "".join(str(part.get("text", "")) for part in text if isinstance(part, dict))
                return self._parse_json(text)
            except urllib.error.HTTPError as exc:
                detail = exc.read().decode("utf-8", errors="replace")[:400]
                print(f"LLM {role} attempt {attempt + 1}/{attempts}: HTTP {exc.code}: {detail}", file=sys.stderr, flush=True)
            except (urllib.error.URLError, TimeoutError, KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
                print(f"LLM {role} attempt {attempt + 1}/{attempts}: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
            if attempt + 1 < attempts:
                time.sleep(1)
        return None

    @staticmethod
    def local_story(model: str, system: str, user: str, *, images: list[str] | None = None,
                    schema: dict | None = None) -> dict[str, Any]:
        """Request a local storyboard and release its GPU allocation before diffusion."""
        payload = {
            "model": model, "format": schema or "json", "stream": False, "keep_alive": 0, "think": False,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "options": {"num_ctx": 8192, "temperature": 0 if images else 0.45},
        }
        if images:
            payload["messages"][1]["images"] = images
        request = urllib.request.Request("http://127.0.0.1:11434/api/chat", data=json.dumps(payload).encode(),
                                         headers={"Content-Type": "application/json"}, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=480) as response:
                return LLMClient._parse_json(json.load(response)["message"]["content"])
        except (OSError, ValueError, KeyError, TypeError) as error:
            raise RuntimeError(f"Local Ollama model {model} could not return valid film data: {error}") from error

    @staticmethod
    def _parse_json(text: str) -> dict[str, Any]:
        if not isinstance(text, str) or not text.strip():
            raise ValueError("Model response did not contain JSON text")
        try:
            value = json.loads(text)
        except json.JSONDecodeError:
            match = re.search(r"\{.*\}", text, re.DOTALL)
            if not match:
                raise
            value = json.loads(match.group(0))
        if not isinstance(value, dict):
            raise ValueError("Model response must be a JSON object")
        return value
