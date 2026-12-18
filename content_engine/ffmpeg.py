from __future__ import annotations

import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path


@dataclass
class MediaInfo:
    duration_seconds: float
    has_audio: bool
    has_video: bool
    width: int = 0
    height: int = 0


class FFmpeg:
    """Small standalone FFmpeg locator and media probe for the Content Engine."""

    def __init__(self, root: Path) -> None:
        for directory in (root / ".deps", Path(__file__).resolve().parent.parent / ".deps"):
            if directory.exists() and str(directory) not in sys.path:
                sys.path.insert(0, str(directory))
        self.binary = self._locate()

    @staticmethod
    def _locate() -> str:
        # Prefer the bundled FFmpeg (known-good build with -fps_mode and rf64 support) over any
        # arbitrary ffmpeg on PATH, which is often an older build on Windows and fails obscurely.
        try:
            import imageio_ffmpeg
            return imageio_ffmpeg.get_ffmpeg_exe()
        except (ImportError, RuntimeError):
            pass
        binary = shutil.which("ffmpeg")
        if binary:
            return binary
        raise RuntimeError("FFmpeg is unavailable; install imageio-ffmpeg in .deps")

    def probe(self, source: Path) -> MediaInfo:
        result = subprocess.run([self.binary, "-hide_banner", "-i", str(source)], capture_output=True, text=True)
        text = result.stderr
        match = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", text)
        duration = 0.0
        if match:
            duration = int(match.group(1)) * 3600 + int(match.group(2)) * 60 + float(match.group(3))
        has_video = bool(re.search(r"Stream .*Video:", text))
        has_audio = bool(re.search(r"Stream .*Audio:", text))
        if not has_video or duration <= 0:
            raise ValueError("No readable video stream or duration found")
        dimensions = re.search(r"Stream .*Video:.*?\b(\d{2,5})x(\d{2,5})\b", text)
        width, height = (int(dimensions.group(1)), int(dimensions.group(2))) if dimensions else (0, 0)
        return MediaInfo(duration, has_audio, has_video, width, height)
