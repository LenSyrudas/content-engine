from __future__ import annotations

import hashlib
import json
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

from .local_voice import KOKORO_MODEL, LocalVoiceClient
from .models import ProductionSpec, Shot


class AudioMixer:
    """Generate narration and master music, voice, and effects as one PCM mix."""

    # Speech is fitted to its shot at a mild pace and trimmed at a word boundary
    # when it still cannot fit, so captions can always match what is audible.
    FIT_RATIO = 1.15
    HARD_TEMPO = 2.0
    FIT_VERSION = 2

    def __init__(self, ffmpeg: str) -> None:
        self.ffmpeg = ffmpeg
        self.local_speech = LocalVoiceClient()

    def mix(self, job_root: Path, spec: ProductionSpec, shots: list[Shot], settings: dict[str, Any], score: Path) -> tuple[Path, dict[str, Any]]:
        settings = {
            "narrationMode": "none", "voice": "marin", "localVoice": self.local_speech.voice,
            "localVoiceRate": 1.0, "localVoiceVariation": 0.35, "localVoicePitch": 1.0,
            "musicVolume": 0.72, "narrationVolume": 1.0, "effectsVolume": 0.65,
            "ducking": True, "loudness": "web", **settings,
        }
        narration_dir = job_root / "narration"
        narration_dir.mkdir(exist_ok=True)
        narration: Path | None = None
        provider = None
        narration_voice = None
        cache_hits = 0
        cache_misses = 0
        spoken_texts: dict[int, str] = {}
        trimmed_shots: list[int] = []
        if settings["narrationMode"] in {"ai", "local"}:
            local = settings["narrationMode"] == "local"
            segments: list[Path] = []
            for shot in shots:
                if not shot.voiceover.strip():
                    continue
                narration_voice = str(settings["localVoice"] or self.local_speech.voice) if local else str(settings["voice"])
                pitch = float(settings["localVoicePitch"]) if local else 1.0
                key_material = {
                    "schema": "content-engine/narration-segment-v1", "text": shot.voiceover,
                    "provider": "local" if local else KOKORO_MODEL, "voice": narration_voice,
                    "rate": float(settings["localVoiceRate"]) if local else 1.0,
                    "variation": float(settings["localVoiceVariation"]) if local else 0.0,
                    "pitch": pitch, "duration": shot.duration, "sampleRate": 48000,
                    "fitVersion": self.FIT_VERSION,
                }
                key = hashlib.sha256(json.dumps(key_material, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()
                cache_dir = narration_dir / "cache"
                cache_dir.mkdir(exist_ok=True)
                cached = cache_dir / f"{key}.wav"
                fitted = narration_dir / f"shot-{shot.number:02d}.wav"
                record = self._read_narration_cache(cached)
                if record is not None:
                    cache_hits += 1
                    spoken_text = str(record.get("spokenText") or shot.voiceover)
                    trimmed = bool(record.get("trimmed"))
                else:
                    cache_misses += 1
                    raw = narration_dir / f"shot-{shot.number:02d}-source.wav"
                    rendering = cache_dir / f"{key}.rendering.wav"
                    spoken_text, trimmed = self._render_segment(
                        local, settings, shot, narration_voice, pitch, raw, rendering,
                    )
                    rendering.replace(cached)
                    self._write_narration_cache(cached, key_material, spoken_text, trimmed)
                shutil.copy2(cached, fitted)
                segments.append(fitted)
                spoken_texts[shot.number] = spoken_text
                if trimmed:
                    trimmed_shots.append(shot.number)
            if segments:
                narration = narration_dir / "narration-track.wav"
                self._place_narration(segments, shots, narration, spec.duration)
                provider = f"Local neural voice · {narration_voice}" if local else KOKORO_MODEL
        elif settings["narrationMode"] == "upload":
            narration = self._input(job_root, settings.get("voiceoverAsset"), "voiceover")

        music = self._input(job_root, settings.get("musicAsset"), "music") if settings.get("musicAsset") else score
        effects = self._input(job_root, settings.get("effectsAsset"), "effects") if settings.get("effectsAsset") else None
        sources = [music] + ([narration] if narration else []) + ([effects] if effects else [])
        output = job_root / "mixed-audio.wav"
        loudness = {"web": -14, "film": -16, "broadcast": -23}.get(settings["loudness"], -14)
        filters = [f"[0:a]aresample=48000,volume={self._volume(settings['musicVolume'])}[music]"]
        mix_labels = ["[music]"]
        if narration:
            filters.append(f"[1:a]aresample=48000,volume={self._volume(settings['narrationVolume'])},asplit=2[narration][sidechain]")
            if settings.get("ducking", True):
                filters.append("[music][sidechain]sidechaincompress=threshold=0.02:ratio=8:attack=20:release=350[ducked]")
                mix_labels[0] = "[ducked]"
            else:
                filters.append("[sidechain]anull[unused]")
            mix_labels.append("[narration]")
        if effects:
            index = len(sources) - 1
            filters.append(f"[{index}:a]aresample=48000,volume={self._volume(settings['effectsVolume'])}[effects]")
            mix_labels.append("[effects]")
        exact_samples = spec.duration * 48000
        # amix/atrim cannot lengthen a short uploaded stem. Pad and trim AFTER all
        # processing as well, in exact samples, so a short music/effects upload can
        # never shorten the PCM master or (through ffmpeg -shortest) the picture.
        filters.append(
            f"{''.join(mix_labels)}amix=inputs={len(mix_labels)}:normalize=0,"
            f"apad=whole_len={exact_samples},atrim=end_sample={exact_samples},"
            f"highpass=f=35,lowpass=f=16000,loudnorm=I={loudness}:TP=-1.5:LRA=11,"
            # loudnorm runs internally at 192 kHz. Return to 48 kHz BEFORE applying
            # sample counts, or N samples represents N/4 seconds rather than N/48,000.
            f"aresample=48000,apad=whole_len={exact_samples},atrim=end_sample={exact_samples}[out]"
        )
        command = [self.ffmpeg, "-hide_banner", "-loglevel", "error", "-y"]
        for source in sources:
            command.extend(["-i", str(source)])
        temporary = job_root / "mixed-audio.rendering.wav"
        command.extend(["-filter_complex", ";".join(filters), "-map", "[out]", "-ar", "48000", "-ac", "2", "-c:a", "pcm_s24le", "-rf64", "auto", str(temporary)])
        result = subprocess.run(command, capture_output=True, text=True)
        if result.returncode or not temporary.exists():
            raise RuntimeError(f"Audio mixing failed: {result.stderr[-1400:]}")
        measurement = self._measure_loudness(temporary, loudness)
        temporary.replace(output)
        local_narration = settings["narrationMode"] == "local" and bool(provider)
        return output, {
            "narrationMode": settings["narrationMode"], "narrationProvider": provider,
            "narrationVoice": narration_voice if provider else None,
            "aiVoiceDisclosure": "This production uses locally generated synthetic narration." if local_narration else "This production uses AI-generated narration." if provider else None,
            "musicSource": "Uploaded licensed asset" if settings.get("musicAsset") else "Original synthesized score",
            "loudnessTargetLKFS": loudness, "truePeakTargetDBTP": -1.5, **measurement,
            "sampleRate": 48000, "sampleFormat": "PCM 24-bit",
            "narrationCache": {"hits": cache_hits, "generated": cache_misses, "resumeSafe": True},
            "spokenTextByShot": {str(number): value for number, value in spoken_texts.items()},
            "narrationTrimmedShots": sorted(trimmed_shots),
            "localVoiceControls": (
                {
                    "rate": float(settings["localVoiceRate"]),
                    "variation": float(settings["localVoiceVariation"]),
                    "pitch": float(settings["localVoicePitch"]),
                    "variationHonored": self.local_speech.variation_honored,
                }
                if settings["narrationMode"] == "local"
                else None
            ),
            "ducking": bool(settings.get("ducking", True)) and bool(narration),
            "captionTiming": "Each generated narration line is time-conformed to its approved shot and SRT cue; captions show the spoken text exactly as rendered." if provider else "Approved shot timing; uploaded narration may require manual caption review.",
        }

    @staticmethod
    def _file_sha256(target: Path) -> str:
        digest = hashlib.sha256()
        with target.open("rb") as source:
            while chunk := source.read(1024 * 1024):
                digest.update(chunk)
        return digest.hexdigest()

    @classmethod
    def _read_narration_cache(cls, target: Path) -> dict[str, Any] | None:
        try:
            record = json.loads(target.with_suffix(".json").read_text(encoding="utf-8"))
            with target.open("rb") as source:
                if source.read(4) != b"RIFF":
                    return None
            if record.get("sha256") == cls._file_sha256(target) and record.get("sizeBytes") == target.stat().st_size:
                return record if isinstance(record, dict) else None
        except (OSError, ValueError, TypeError, json.JSONDecodeError):
            return None
        return None

    def _render_segment(self, local: bool, settings: dict[str, Any], shot: Shot, narration_voice: str, pitch: float, raw: Path, target: Path) -> tuple[str, bool]:
        """Synthesize narration and fit it to the shot, trimming at a word boundary when it cannot fit."""

        def synthesize(text: str) -> None:
            if local:
                self.local_speech.synthesize(
                    text, narration_voice, raw,
                    rate=float(settings["localVoiceRate"]), variation=float(settings["localVoiceVariation"]),
                )
            else:
                # The named studio voices ride the local Kokoro presets at a fixed pace.
                self.local_speech.synthesize(text, narration_voice, raw, rate=1.0, variation=0.0)

        spoken_text = shot.voiceover
        trimmed = False
        synthesize(spoken_text)
        speech_duration = self._probe_duration(raw)
        allowed = max(0.5, shot.duration * self.FIT_RATIO)
        if speech_duration > allowed:
            spoken_text = self._trim_text(shot.voiceover, allowed / max(speech_duration, 0.1))
            trimmed = True
            synthesize(spoken_text)
            speech_duration = self._probe_duration(raw)
        self._fit_speech(raw, target, shot.duration, pitch=pitch)
        return spoken_text, trimmed

    @staticmethod
    def _trim_text(text: str, ratio: float) -> str:
        words = text.split()
        keep = max(1, int(len(words) * max(0.02, min(1.0, ratio))))
        return " ".join(words[:keep]).rstrip(" ,;:-") + "…"

    @classmethod
    def _write_narration_cache(cls, target: Path, key_material: dict[str, Any], spoken_text: str, trimmed: bool) -> None:
        record = {
            "key": key_material, "sizeBytes": target.stat().st_size, "sha256": cls._file_sha256(target),
            "spokenText": spoken_text, "trimmed": trimmed,
        }
        marker = target.with_suffix(".json")
        temporary = target.with_suffix(".tmp")
        temporary.write_text(json.dumps(record, indent=2, ensure_ascii=False), encoding="utf-8")
        temporary.replace(marker)

    def _measure_loudness(self, target: Path, loudness: float) -> dict[str, Any]:
        result = subprocess.run([
            self.ffmpeg, "-hide_banner", "-nostats", "-i", str(target),
            "-af", f"loudnorm=I={loudness}:TP=-1.5:LRA=11:print_format=json", "-f", "null", "-",
        ], capture_output=True, text=True)
        matches = re.findall(r'\{\s*"input_i".*?\}', result.stderr, flags=re.DOTALL)
        if result.returncode or not matches:
            raise RuntimeError(f"Could not measure the final mix loudness: {result.stderr[-1000:]}")
        try:
            measured = json.loads(matches[-1])
            values = {
                "measuredIntegratedLUFS": float(measured["input_i"]),
                "measuredTruePeakDBTP": float(measured["input_tp"]),
                "measuredLoudnessRangeLU": float(measured["input_lra"]),
                "measuredThresholdLUFS": float(measured["input_thresh"]),
            }
        except (KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
            raise RuntimeError("FFmpeg returned invalid final-mix loudness measurements.") from exc
        return {**values, "loudnessMeasurement": "FFmpeg EBU R128 loudnorm analysis of the completed PCM master; measured values are distinct from the requested target."}

    def _probe_duration(self, source: Path) -> float:
        result = subprocess.run([self.ffmpeg, "-hide_banner", "-i", str(source)], capture_output=True, text=True)
        match = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", result.stderr)
        if not match:
            raise RuntimeError("Could not inspect generated narration.")
        return int(match.group(1)) * 3600 + int(match.group(2)) * 60 + float(match.group(3))

    def _fit_speech(self, source: Path, target: Path, duration: float, pitch: float = 1.0) -> None:
        speech_duration = self._probe_duration(source)
        ratio = max(0.5, min(self.HARD_TEMPO, speech_duration / max(0.5, duration)))
        pitch = max(0.75, min(1.25, pitch))
        pitch_filter = f"aresample=48000,asetrate=48000*{pitch:.5f},aresample=48000,atempo={1 / pitch:.5f}," if pitch != 1.0 else ""
        command = [self.ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-i", str(source), "-af", f"{pitch_filter}atempo={ratio:.5f},apad,atrim=0:{duration:.3f}", "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", str(target)]
        completed = subprocess.run(command, capture_output=True, text=True)
        if completed.returncode:
            raise RuntimeError(f"Could not align narration: {completed.stderr[-800:]}")

    def _place_narration(self, segments: list[Path], shots: list[Shot], target: Path, duration: int) -> None:
        """Concatenate shot-length speech and silence without one FFmpeg input per shot."""
        segment_by_shot = {int(segment.stem.split("-")[1]): segment for segment in segments}
        silence_by_duration: dict[float, Path] = {}
        entries = []
        for shot in shots:
            segment = segment_by_shot.get(shot.number)
            if segment is None:
                if shot.duration not in silence_by_duration:
                    silence = target.parent / f"silence-{shot.duration:g}.wav"
                    command = [
                        self.ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
                        "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
                        "-t", f"{shot.duration:.3f}", "-ar", "48000", "-ac", "2",
                        "-c:a", "pcm_s16le", "-rf64", "auto", str(silence),
                    ]
                    result = subprocess.run(command, capture_output=True, text=True)
                    if result.returncode:
                        raise RuntimeError(f"Could not create narration spacing: {result.stderr[-800:]}")
                    silence_by_duration[shot.duration] = silence
                segment = silence_by_duration[shot.duration]
            entries.append(self._concat_entry(segment))
        concat = target.parent / "concat.txt"
        concat.write_text("".join(entries), encoding="utf-8")
        command = [
            self.ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
            "-f", "concat", "-safe", "0", "-i", str(concat),
            "-af", f"aresample=48000,apad,atrim=0:{duration}", "-ar", "48000", "-ac", "2",
            "-c:a", "pcm_s16le", "-rf64", "auto", str(target),
        ]
        result = subprocess.run(command, capture_output=True, text=True)
        if result.returncode:
            raise RuntimeError(f"Could not assemble narration: {result.stderr[-800:]}")

    @staticmethod
    def _concat_entry(path: Path) -> str:
        # FFmpeg's concat demuxer reads single-quoted paths; escape embedded quotes safely.
        escaped = path.as_posix().replace("'", "'\\''")
        return f"file '{escaped}'\n"

    @staticmethod
    def _input(job_root: Path, value: str | None, kind: str) -> Path:
        if not value or Path(value).name != value:
            raise RuntimeError(f"Invalid {kind} asset.")
        source = job_root / "inputs" / value
        if not source.exists():
            raise RuntimeError(f"The uploaded {kind} asset is missing.")
        return source

    @staticmethod
    def _volume(value: Any) -> float:
        return max(0.0, min(2.0, float(value)))
