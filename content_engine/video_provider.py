from __future__ import annotations

import base64
import hashlib
import json
import mimetypes
import os
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable


class VideoProviderError(RuntimeError):
    """A connected video provider could not complete the requested shot."""


def compact_prompt(prompt: str, limit: int = 1000) -> str:
    """Fit a providers prompt into its character limit without cutting the contracts in half:
    drop the continuity appendix first, then the visual tail, never the camera/continuity contract."""
    if len(prompt) <= limit:
        return prompt
    camera_index = prompt.find("\nCAMERA CONTRACT")
    continuity_index = prompt.find("\nCONTINUITY CONTRACT")
    if camera_index < 0 or continuity_index < 0 or continuity_index < camera_index:
        return prompt[: max(1, limit - 1)] + "…"
    visual = prompt[:camera_index]
    camera = prompt[camera_index:continuity_index]
    continuity = prompt[continuity_index:]
    fixed_end = continuity.find("morphing structures.")
    if fixed_end >= 0:
        fixed_length = fixed_end + len("morphing structures.")
        fixed, appendix = continuity[:fixed_length], continuity[fixed_length:]
    else:
        fixed, appendix = continuity, ""

    def assemble(visual_text: str, appendix_text: str) -> str:
        return f"{visual_text}{camera}{fixed}{appendix_text}"

    def trim_words(text: str, room: int) -> str:
        if len(text) <= room:
            return text
        words = text.split()
        kept: list[str] = []
        used = 0
        for word in words:
            extra = len(word) + (1 if kept else 0)
            if used + extra + 1 > room:
                break
            kept.append(word)
            used += extra
        return (" ".join(kept) + "…") if kept else text[: max(1, room - 1)] + "…"

    base = assemble("", "")
    if len(base) >= limit:
        return base[: max(1, limit - 1)] + "…"
    room = limit - len(base) - 1
    visual_text = trim_words(visual, room)
    appendix_text = appendix if len(visual_text) + len(appendix) <= room else trim_words(appendix, max(1, room - len(visual_text)))
    return assemble(visual_text, appendix_text)


class VideoClient:
    """Runway text/image-to-video client using only the Python standard library."""

    def __init__(self) -> None:
        self.api_key = os.environ.get("CONTENT_ENGINE_VIDEO_API_KEY") or os.environ.get("RUNWAYML_API_SECRET", "")
        self.base_url = os.environ.get("CONTENT_ENGINE_VIDEO_BASE_URL", "https://api.dev.runwayml.com/v1").rstrip("/")
        self.model = os.environ.get("CONTENT_ENGINE_VIDEO_MODEL", "gen4.5")
        self.version = os.environ.get("CONTENT_ENGINE_VIDEO_API_VERSION", "2024-11-06")
        self.timeout = int(os.environ.get("CONTENT_ENGINE_VIDEO_TIMEOUT", "1800"))

    @property
    def enabled(self) -> bool:
        return bool(self.api_key)

    def estimate(self, shots: int, seconds: float) -> dict[str, float | int | None]:
        billable_seconds = sum(5 if seconds / shots <= 5 else 10 for _ in range(shots))
        rate = os.environ.get("CONTENT_ENGINE_VIDEO_COST_PER_SECOND", "")
        return {
            "shots": shots,
            "providerSeconds": billable_seconds,
            "estimatedCost": round(billable_seconds * float(rate), 2) if rate else None,
            "currency": "USD" if rate else None,
        }

    def generate(
        self,
        prompt: str,
        aspect_ratio: str,
        duration: float,
        target: Path,
        reference: Path | None = None,
        progress: Callable[[str, int], None] | None = None,
        checkpoint: Path | None = None,
    ) -> dict[str, str | int]:
        if not self.enabled:
            raise VideoProviderError("Configure a Runway API key before enabling AI video.")
        ratio = "720:1280" if aspect_ratio in {"9:16", "4:5"} else "1280:720"
        provider_duration = 5 if duration <= 5 else 10
        payload: dict[str, object] = {
            "model": self.model,
            "promptText": compact_prompt(prompt),
            "ratio": ratio,
            "duration": provider_duration,
        }
        endpoint = "text_to_video"
        if reference:
            mime = mimetypes.guess_type(reference.name)[0] or "image/png"
            encoded = base64.b64encode(reference.read_bytes()).decode("ascii")
            payload["promptImage"] = f"data:{mime};base64,{encoded}"
            endpoint = "image_to_video"
        prompt_sha = hashlib.sha256(prompt.encode("utf-8")).hexdigest()
        task_id = ""
        created: dict = {}
        if checkpoint and checkpoint.exists():
            try:
                saved = json.loads(checkpoint.read_text(encoding="utf-8"))
                task_id = str(saved["taskId"])
                if saved.get("promptSha256") not in (None, prompt_sha):
                    raise ValueError("checkpointed prompt no longer matches the shot")
                created = self._request("GET", f"/tasks/{task_id}")
            except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError):
                checkpoint.unlink(missing_ok=True)
                task_id = ""
        if not task_id:
            created = self._request("POST", f"/{endpoint}", payload)
            task_id = str(created.get("id") or "")
            if not task_id:
                raise VideoProviderError("The video provider did not return a task ID.")
            if checkpoint:
                checkpoint.write_text(json.dumps({"taskId": str(task_id), "model": self.model, "promptSha256": prompt_sha}), encoding="utf-8")
        started = time.monotonic()
        task = created
        while time.monotonic() - started < self.timeout:
            state = task.get("status", "PENDING")
            if progress:
                progress(str(state), int(task.get("progress", 0) or 0))
            if state == "SUCCEEDED":
                outputs = task.get("output") or []
                if not outputs:
                    raise VideoProviderError("The video provider completed without a video URL.")
                self._download(outputs[0], target)
                return {"taskId": str(task_id), "model": self.model, "providerSeconds": provider_duration}
            if state in {"FAILED", "CANCELLED"}:
                if checkpoint:
                    checkpoint.unlink(missing_ok=True)
                raise VideoProviderError(str(task.get("failure") or task.get("error") or f"Video generation {state.lower()}."))
            time.sleep(float(os.environ.get("CONTENT_ENGINE_VIDEO_POLL_INTERVAL", "10")))
            task = self._request("GET", f"/tasks/{task_id}")
        raise VideoProviderError(f"Video generation timed out; provider task {task_id} may still be running.")

    def _request(self, method: str, endpoint: str, payload: dict | None = None) -> dict:
        body = json.dumps(payload).encode("utf-8") if payload is not None else None
        for attempt in range(4):
            request = urllib.request.Request(
                f"{self.base_url}{endpoint}", data=body, method=method,
                headers={
                    "Authorization": f"Bearer {self.api_key}",
                    "X-Runway-Version": self.version,
                    "Content-Type": "application/json",
                },
            )
            try:
                with urllib.request.urlopen(request, timeout=120) as response:
                    return json.loads(response.read().decode("utf-8"))
            except urllib.error.HTTPError as exc:
                detail = exc.read().decode("utf-8", errors="replace")[:800]
                retryable = exc.code == 429 or exc.code >= 500
                if not retryable or attempt == 3:
                    raise VideoProviderError(f"Video provider HTTP {exc.code}: {detail}") from exc
            except (urllib.error.URLError, TimeoutError) as exc:
                if attempt == 3:
                    raise VideoProviderError(f"Video provider connection failed: {exc}") from exc
            time.sleep(2 ** attempt)
        raise VideoProviderError("Video provider request failed.")

    def _download(self, url: str, target: Path) -> None:
        try:
            with urllib.request.urlopen(url, timeout=180) as response, target.open("wb") as output:
                while chunk := response.read(1024 * 1024):
                    output.write(chunk)
        except (urllib.error.URLError, TimeoutError) as exc:
            raise VideoProviderError(f"Could not download the generated video: {exc}") from exc
