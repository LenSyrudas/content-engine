from __future__ import annotations

import base64
import json
import os
import urllib.request
from pathlib import Path


class ImageClient:
    """Optional OpenAI-compatible keyframe generator; callers retain a local fallback."""

    def __init__(self) -> None:
        llm_is_local = os.environ.get("CONTENT_MACHINE_LLM_BASE_URL", "").rstrip("/") == "http://127.0.0.1:11434/v1"
        fallback_key = "" if llm_is_local else os.environ.get("CONTENT_MACHINE_LLM_API_KEY", "")
        self.api_key = os.environ.get("CONTENT_MACHINE_IMAGE_API_KEY") or fallback_key
        self.base_url = os.environ.get("CONTENT_MACHINE_IMAGE_BASE_URL", os.environ.get("CONTENT_MACHINE_LLM_BASE_URL", "https://api.openai.com/v1")).rstrip("/")
        self.model = os.environ.get("CONTENT_MACHINE_IMAGE_MODEL", "gpt-image-1")
        self.timeout = int(os.environ.get("CONTENT_MACHINE_IMAGE_TIMEOUT", "120"))

    @property
    def enabled(self) -> bool:
        return bool(self.api_key)

    def generate(self, prompt: str, aspect_ratio: str, target: Path) -> Path:
        if not self.enabled:
            raise RuntimeError("AI keyframes are not configured.")
        size = "1024x1024"
        if aspect_ratio in {"9:16", "4:5"}:
            size = "1024x1536"
        elif aspect_ratio in {"16:9", "2.39:1"}:
            size = "1536x1024"
        payload = {"model": self.model, "prompt": prompt, "size": size, "quality": "high", "n": 1}
        request = urllib.request.Request(
            f"{self.base_url}/images/generations",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Authorization": f"Bearer {self.api_key}", "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=self.timeout) as response:
            result = json.loads(response.read().decode("utf-8"))
        item = result["data"][0]
        if item.get("b64_json"):
            content = base64.b64decode(item["b64_json"])
        elif item.get("url"):
            with urllib.request.urlopen(item["url"], timeout=self.timeout) as response:
                content = response.read()
        else:
            raise RuntimeError("The image provider returned no image data.")
        target.write_bytes(content)
        return target
