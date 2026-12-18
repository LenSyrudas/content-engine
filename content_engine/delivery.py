from __future__ import annotations

import hashlib
import json
import re
import shutil
import subprocess
import time
import zipfile
from pathlib import Path
from typing import Any, Callable

from .ffmpeg import FFmpeg
from .models import ProductionSpec, Shot


UHD_DIMENSIONS = {
    "16:9": (3840, 2160),
    "9:16": (2160, 3840),
    "1:1": (3840, 3840),
    "4:5": (3072, 3840),
    "2.39:1": (3840, 1608),
}


class DeliveryExporter:
    """Creates platform-specific files from preserved branded or clean masters."""

    def __init__(self, project_root: Path) -> None:
        self.project_root = project_root
        self.ffmpeg = FFmpeg(project_root)

    def export(self, job_root: Path, spec: ProductionSpec, package: dict[str, Any], settings: dict[str, Any], progress: Callable[[dict], None]) -> dict[str, Any]:
        preset = settings.get("preset", "social")
        resolution = settings.get("resolution", "source")
        captions = settings.get("captions", "sidecar")
        picture = settings.get("picture", "clean")
        if preset not in {"social", "web", "prores"}:
            raise ValueError("Choose social H.264, web H.264, or ProRes delivery.")
        if resolution not in {"source", "4k"} or captions not in {"sidecar", "burned"} or picture not in {"clean", "branded"}:
            raise ValueError("The delivery settings are invalid.")
        release = package.get("studioRelease") or {}
        approval = release.get("humanApproval") or {}
        required = {"picture", "sound", "accessibility", "rightsConsent", "legal"}
        if not approval.get("approvedAt") or not approval.get("approver") or not all((approval.get("checklist") or {}).get(key) is True for key in required):
            raise RuntimeError("Final delivery requires a recorded human picture, sound, accessibility, rights/consent, and legal approval.")

        delivery = job_root / "delivery"
        delivery.mkdir(parents=True, exist_ok=True)
        source = job_root / ("clean-master.mp4" if picture == "clean" else "master.mp4")
        if not source.exists():
            raise RuntimeError(f"The {picture} master is missing. Regenerate the production before exporting.")
        dimensions = spec.dimensions if resolution == "source" else UHD_DIMENSIONS[spec.aspect_ratio]
        suffix = "mov" if preset == "prores" else "mp4"
        stem = f"{preset}-{picture}{'-4k' if resolution == '4k' else ''}"
        output = delivery / f"{stem}.{suffix}"
        temporary = delivery / f"{stem}.rendering.{suffix}"

        self._caption_files(job_root, delivery, package, dimensions)
        filters = []
        if resolution == "4k":
            filters.append(f"scale={dimensions[0]}:{dimensions[1]}:flags=lanczos")
        if captions == "burned":
            filters.append("ass=delivery/captions.ass")
        if preset != "prores":
            filters.append("format=yuv420p")
        # A source-resolution H.264 delivery with sidecar captions is already the master; copying
        # streams keeps it byte-identical instead of spending a full re-encode pass on no changes.
        passthrough = preset != "prores" and resolution == "source" and captions == "sidecar"
        command = [self.ffmpeg.binary, "-hide_banner", "-loglevel", "error", "-y", "-i", str(source)]
        if passthrough:
            command.extend(["-c", "copy", "-movflags", "+faststart"])
        else:
            if filters:
                command.extend(["-vf", ",".join(filters)])
            if preset == "prores":
                command.extend(["-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-c:a", "pcm_s24le", "-ar", "48000"])
            else:
                command.extend(["-c:v", "libx264", "-preset", "medium", "-crf", "18" if preset == "web" else "19", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-bsf:v", "h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart"])
        command.append(str(temporary))
        progress({"stage": "delivery", "percent": 55, "message": f"Encoding {preset} {picture} delivery{ ' at 4K UHD' if resolution == '4k' else '' }"})
        result = subprocess.run(command, cwd=job_root, capture_output=True, text=True)
        if result.returncode or not temporary.exists() or temporary.stat().st_size < 1000:
            raise RuntimeError(f"Delivery encoding failed: {result.stderr[-1600:]}")
        temporary.replace(output)
        media = self.ffmpeg.probe(output)
        if (media.width, media.height) != dimensions:
            raise RuntimeError(f"Delivery dimensions are {media.width}×{media.height}, expected {dimensions[0]}×{dimensions[1]}.")

        mixed_audio = delivery / "mixed-audio.wav"
        shutil.copy2(job_root / "mixed-audio.wav", mixed_audio)
        shutil.copy2(job_root / "poster.jpg", delivery / "poster.jpg")
        checksums = []
        archive_files = [output, delivery / "captions.srt", delivery / "captions.vtt", mixed_audio, delivery / "poster.jpg"]
        for name in ["screenplay.txt", "post-copy.txt", "package.json", "content-machine.json", "provenance.json", "continuity-report.json", "studio-release.json"]:
            source_file = job_root / name
            if source_file.exists():
                shutil.copy2(source_file, delivery / name)
                archive_files.append(delivery / name)
        metadata = {
            "schema": "content-engine/delivery-v1",
            "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "preset": preset,
            "picture": picture,
            "sourceMaster": source.name,
            "resolution": resolution,
            "width": dimensions[0],
            "height": dimensions[1],
            "durationSeconds": round(media.duration_seconds, 3),
            "captions": captions,
            "captionSafeMargins": "8% horizontal and vertical for burned captions",
            "fileName": output.name,
            "sizeBytes": output.stat().st_size,
            "videoCodec": "ProRes 422 HQ" if preset == "prores" else "H.264",
            "audioCodec": "PCM 24-bit" if preset == "prores" else "AAC 192 kbps",
            "audioSampleRate": 48000,
            "audioQC": package.get("media", {}).get("audio", {}),
            "colorSpace": "BT.709",
            "finishing": package.get("media", {}).get("finishing"),
            "humanApproval": approval,
            "productionDeclarations": release.get("declarations"),
            "upscaled": resolution == "4k" and spec.dimensions != dimensions,
            "note": "4K delivery uses high-quality Lanczos scaling from the preserved production master; it is not newly generated native 4K provider footage.",
        }
        (delivery / "delivery-manifest.json").write_text(json.dumps(metadata, indent=2), encoding="utf-8")
        archive_files.append(delivery / "delivery-manifest.json")
        for file in archive_files:
            checksums.append(f"{self._file_sha256(file)}  {file.name}")
        (delivery / "SHA256SUMS.txt").write_text("\n".join(checksums) + "\n", encoding="utf-8")
        archive_files.append(delivery / "SHA256SUMS.txt")
        archive = delivery / "delivery-package.zip"
        # Media payloads are already compressed; storing them uncompressed keeps multi-GB
        # ProRes and WAV deliveries from spending hours re-compressing in-process.
        stored_types = {".mp4", ".mov", ".m4v", ".webm", ".wav", ".jpg", ".jpeg", ".png"}
        with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as bundle:
            for file in archive_files:
                bundle.write(file, file.name, compress_type=zipfile.ZIP_STORED if file.suffix.lower() in stored_types else zipfile.ZIP_DEFLATED)
        metadata["archiveBytes"] = archive.stat().st_size
        (delivery / "delivery-manifest.json").write_text(json.dumps(metadata, indent=2), encoding="utf-8")
        progress({"stage": "complete", "percent": 100, "message": "Delivery exports, captions, checksums, and ZIP are ready"})
        return metadata

    @staticmethod
    def _file_sha256(path: Path) -> str:
        digest = hashlib.sha256()
        with path.open("rb") as source:
            while chunk := source.read(1024 * 1024):
                digest.update(chunk)
        return digest.hexdigest()

    @staticmethod
    def _caption_files(job_root: Path, delivery: Path, package: dict[str, Any], dimensions: tuple[int, int]) -> None:
        shots = [Shot(**shot) for shot in package["shots"]]
        srt = job_root / "captions.srt"
        shutil.copy2(srt, delivery / "captions.srt")
        vtt = "WEBVTT\n\n" + re.sub(r"(\d{2}:\d{2}:\d{2}),(\d{3})", r"\1.\2", srt.read_text(encoding="utf-8"))
        (delivery / "captions.vtt").write_text(vtt, encoding="utf-8")

        def timestamp(seconds: float) -> str:
            centiseconds = int(round(seconds * 100))
            hours, centiseconds = divmod(centiseconds, 360000)
            minutes, centiseconds = divmod(centiseconds, 6000)
            secs, centiseconds = divmod(centiseconds, 100)
            return f"{hours}:{minutes:02d}:{secs:02d}.{centiseconds:02d}"

        width, height = dimensions
        margin_x = int(width * 0.08)
        margin_y = int(height * 0.08)
        header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {width}
PlayResY: {height}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,Arial,{max(22, int(height * 0.042))},&H00FFFFFF,&H00FFFFFF,&H00101010,&H80000000,0,0,0,0,100,100,0,0,1,2,0,2,{margin_x},{margin_x},{margin_y},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
        events = []
        at = 0.0
        for shot in shots:
            end = at + shot.duration
            text = shot.voiceover.replace("\r", " ").replace("\n", "\\N")
            if text.strip():
                events.append(f"Dialogue: 0,{timestamp(at)},{timestamp(end)},Caption,,0,0,0,,{text}")
            at = end
        (delivery / "captions.ass").write_text(header + "\n".join(events) + "\n", encoding="utf-8-sig")
