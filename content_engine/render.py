from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Callable

import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont

from .ffmpeg import FFmpeg
from .audio import AudioMixer

from .images import ImageClient
from .comfy import ComfyUIClient
from .models import ProductionSpec, Shot
from .temporal import (
    AMBIGUOUS_PEAK_RATIO_THRESHOLD, CONFIDENCE_THRESHOLD, MOTION_SPEED_THRESHOLD, SAMPLING_FPS,
    WARP_DISAGREEMENT_THRESHOLD, WARP_RESIDUAL_THRESHOLD,
    TemporalAnalyzer, compare_boundary_motion,
)
from .video_provider import VideoClient
from .wan_quality import choose_take
from .cadence import normalize_wan, smooth_playback, verify_timeline


Progress = Callable[[dict], None]


def _rgb(value: str) -> tuple[int, int, int]:
    value = value.lstrip("#")
    return tuple(int(value[index:index + 2], 16) for index in (0, 2, 4))


def _palette(spec: ProductionSpec, shot: Shot) -> list[str]:
    branded = spec.brand_kit.get("colors", [])
    return branded if len(branded) == 3 else shot.palette


def _font(size: int, bold: bool = False, custom: Path | None = None) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        *([custom] if custom else []),
        Path("C:/Windows/Fonts/segoeuib.ttf" if bold else "C:/Windows/Fonts/segoeui.ttf"),
        Path("C:/Windows/Fonts/arialbd.ttf" if bold else "C:/Windows/Fonts/arial.ttf"),
        Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
    ]
    for candidate in candidates:
        if candidate.exists():
            return ImageFont.truetype(str(candidate), size=size)
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def _wrap(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.ImageFont, width: int) -> list[str]:
    lines: list[str] = []
    current = ""
    for word in text.split():
        candidate = f"{current} {word}".strip()
        if current and draw.textlength(candidate, font=font) > width:
            lines.append(current)
            current = word
        else:
            current = candidate
    if current:
        lines.append(current)
    return lines


class CinematicRenderer:
    """Builds real animated films from production shots with local FFmpeg mastering."""

    def __init__(self, project_root: Path) -> None:
        self.project_root = project_root
        self.ffmpeg = FFmpeg(project_root).binary
        self.images = ImageClient()
        self.comfy = ComfyUIClient()
        self.video = VideoClient()

    def render(self, job_root: Path, spec: ProductionSpec, shots: list[Shot], sound: dict, progress: Progress, shot_indexes: set[int] | None = None, audio_settings: dict | None = None, resume: bool = False, finishing_look: str = "neutral") -> dict:
        if finishing_look not in {"neutral", "filmic"}:
            raise ValueError("Finishing look must be neutral or filmic.")
        frames_dir = job_root / "frames"
        clips_dir = job_root / "clips"
        clean_clips_dir = clips_dir / "clean"
        frames_dir.mkdir(parents=True, exist_ok=True)
        clean_clips_dir.mkdir(parents=True, exist_ok=True)
        width, height = spec.dimensions
        ai_failures: list[str] = []

        for index, shot in enumerate(shots):
            if shot_indexes is not None and index not in shot_indexes:
                continue
            progress({"stage": "render", "percent": round(62 + index / len(shots) * 19, 1), "message": f"Creating keyframe {index + 1} of {len(shots)}", "currentShot": index + 1, "shotCount": len(shots)})
            frame_path = frames_dir / f"shot-{index + 1:02d}.png"
            clean_frame_path = frames_dir / f"scene-{index + 1:02d}.png"
            if resume and frame_path.exists() and clean_frame_path.exists():
                continue
            ai_path = frames_dir / f"ai-{index + 1:02d}.png"
            source = self._reference(job_root, spec, shot)
            if source and source.suffix.lower() in {".mp4", ".mov", ".webm", ".m4v"}:
                extracted = frames_dir / f"reference-{index + 1:02d}.png"
                self._extract_reference_frame(source, extracted)
                source = extracted
            if not source and spec.use_ai_images and not self._wan_continues(spec, shot, index):
                try:
                    if spec.image_provider == "comfy":
                        init_image = None
                        if spec.consistency_mode == "high" and index > 0:
                            previous_keyframe = frames_dir / f"ai-{index:02d}.png"
                            if previous_keyframe.exists():
                                init_image = previous_keyframe
                        source = self.comfy.generate_image(
                            shot.visual_prompt, spec.aspect_ratio, ai_path, seed=index + 1,
                            init_image=init_image,
                            denoise=float(os.environ.get("CONTENT_ENGINE_KEYFRAME_REFINE", "0.68")) if init_image else 1.0,
                        )
                    elif self.images.enabled:
                        source = self.images.generate(shot.visual_prompt, spec.aspect_ratio, ai_path)
                    else:
                        raise RuntimeError("The selected AI image provider is not configured.")
                except Exception as exc:
                    ai_failures.append(f"Shot {index + 1}: {type(exc).__name__}")
            clean_frame = self._keyframe(spec, shot, index, source, job_root, branded=False)
            temporary_clean = frames_dir / f"scene-{index + 1:02d}.rendering.png"
            clean_frame.save(temporary_clean, optimize=True)
            temporary_clean.replace(clean_frame_path)
            frame = self._keyframe(spec, shot, index, source, job_root)
            temporary_frame = frames_dir / f"shot-{index + 1:02d}.rendering.png"
            frame.save(temporary_frame, optimize=True)
            temporary_frame.replace(frame_path)

        poster = Image.open(frames_dir / f"shot-{min(2, len(shots)):02d}.png").convert("RGB")
        poster.save(job_root / "poster.jpg", quality=94, subsampling=0)
        progress({"stage": "sound", "percent": 82, "message": "Synthesizing the original score and transition cues"})
        score_path = job_root / "original-score.wav"
        self._score(score_path, spec, shots, sound)
        mixed_audio, audio_metadata = AudioMixer(self.ffmpeg).mix(job_root, spec, shots, audio_settings or {}, score_path)
        self._captions(job_root / "captions.srt", shots, audio_metadata.get("spokenTextByShot"))

        generated_clips: list[dict] = []
        for provider_path in sorted(clips_dir.glob("shot-*.provider.json")):
            try:
                record = json.loads(provider_path.read_text(encoding="utf-8"))
                if isinstance(record, dict) and isinstance(record.get("shot"), int):
                    generated_clips.append(record)
            except (OSError, json.JSONDecodeError):
                # An interrupted legacy write must not discard otherwise valid clip checkpoints.
                continue
        video_failures: list[str] = []
        subject_anchor: Path | None = None
        subject_anchor_source: str | None = None
        if spec.video_mode == "ai-video" and spec.video_provider == "comfy" and spec.subject_anchor_strength > 0:
            if spec.subject_anchor_asset:
                supplied_anchor = self._asset_reference(job_root, spec, spec.subject_anchor_asset)
                if supplied_anchor:
                    if supplied_anchor.suffix.lower() in {".mp4", ".mov", ".webm", ".m4v"}:
                        subject_anchor = frames_dir / "subject-anchor.png"
                        if not subject_anchor.exists():
                            self._extract_reference_frame(supplied_anchor, subject_anchor)
                    else:
                        subject_anchor = supplied_anchor
                    subject_anchor_source = "supplied-asset"
            else:
                automatic_anchor = frames_dir / "subject-anchor.png"
                first_native = clean_clips_dir / "shot-01-native.mp4"
                if not automatic_anchor.exists() and first_native.exists():
                    self._extract_reference_frame(first_native, automatic_anchor)
                if automatic_anchor.exists():
                    subject_anchor = automatic_anchor
                    subject_anchor_source = "first-shot-first-frame"
        for index, shot in enumerate(shots):
            if shot_indexes is not None and index not in shot_indexes:
                continue
            required_bytes = max(512 * 1024 ** 2, min(4 * 1024 ** 3, int(shot.duration * (4 if spec.quality == "draft" else 12) * 1024 ** 2 + 256 * 1024 ** 2)))
            free_bytes = shutil.disk_usage(job_root).free
            if free_bytes < required_bytes:
                raise RuntimeError(f"Insufficient disk space before shot {shot.number}: {required_bytes / 1024 ** 3:.1f} GB required for the next render checkpoint, {free_bytes / 1024 ** 3:.1f} GB available. Free space and resume; completed clips are preserved.")
            progress({"stage": "render", "percent": round(83 + index / len(shots) * 12, 1), "message": f"Animating shot {index + 1} of {len(shots)}", "currentShot": index + 1, "shotCount": len(shots), "freeDiskBytes": free_bytes})
            target = clips_dir / f"shot-{index + 1:02d}.mp4"
            clean_target = clean_clips_dir / f"shot-{index + 1:02d}.mp4"
            complete_marker = clips_dir / f"shot-{index + 1:02d}.complete.json"
            clean_marker = clean_clips_dir / f"shot-{index + 1:02d}.complete.json"
            fingerprint = self._shot_fingerprint(shot, spec.continuity_bible)
            branded_complete = self._clip_complete(target, complete_marker, shot, resume, fingerprint)
            clean_complete = self._clip_complete(clean_target, clean_marker, shot, resume, fingerprint)
            if branded_complete and clean_complete:
                continue
            generated = False
            uploaded_reference = self._reference(job_root, spec, shot)
            if spec.video_mode == "ai-video":
                try:
                    reference = None
                    reference_source = None
                    context_frames = 0
                    if uploaded_reference:
                        if uploaded_reference.suffix.lower() in {".mp4", ".mov", ".webm", ".m4v"}:
                            extracted = frames_dir / f"reference-{index + 1:02d}.png"
                            if not extracted.exists():
                                self._extract_reference_frame(uploaded_reference, extracted)
                            reference = extracted
                        else:
                            reference = uploaded_reference
                        reference_source = "supplied-reference"
                    ai_reference = frames_dir / f"ai-{index + 1:02d}.png"
                    if reference is None and ai_reference.exists() and not self._wan_continues(spec, shot, index):
                        reference = ai_reference
                        reference_source = "ai-keyframe"
                    previous_clip = clean_clips_dir / f"shot-{index:02d}.mp4"
                    uses_previous = shot.continuity_mode in {"previous-and-anchor", "previous-only"}
                    uses_anchor = shot.continuity_mode in {"previous-and-anchor", "anchor-only"}
                    if reference is None and spec.video_provider == "comfy" and index > 0 and uses_previous:
                        if not previous_clip.exists():
                            raise RuntimeError(f"Shot {shot.number} requires the previous shot's final frame, but shot {index} is missing. Render the earlier shot or choose another continuity mode.")
                        reference = frames_dir / f"continuity-{index + 1:02d}.png"
                        if spec.wan_movie:
                            prior = next((item for item in generated_clips if item["shot"] == index), {})
                            native = clean_clips_dir / f"shot-{index:02d}-native.mp4"
                            if native.exists() and prior.get("model") == "Wan 2.2 TI2V-5B":
                                offset = int(prior.get("motionContextFrames", 0) or 0)
                                if not prior:
                                    # A lost provider record must not silently shift the motion
                                    # context to the wrong frames: derive it from the native clip.
                                    offset = max(0, self._decoded_frame_count(native) - round(shots[index - 1].duration * 24))
                                context_frames = self._wan_context(native, shots[index - 1], reference, offset)
                            else:
                                context_frames = self._wan_context(previous_clip, shots[index - 1], reference)
                        else:
                            self._extract_reference_frame(previous_clip, reference, last=True)
                        reference_source = "previous-shot-final-frame"
                    anchor_role = None
                    if reference is None and uses_anchor and subject_anchor is not None:
                        reference = subject_anchor
                        reference_source = "subject-anchor"
                        anchor_role = "primary-reference"
                    if reference is None and spec.video_provider != "comfy":
                        scene_reference = frames_dir / f"scene-{index + 1:02d}.png"
                        reference = scene_reference if scene_reference.exists() else None
                        reference_source = "scene-keyframe" if reference else None
                    active_anchor = subject_anchor if uses_anchor and shot.continuity_mode == "previous-and-anchor" and subject_anchor and reference and subject_anchor.resolve() != reference.resolve() else None
                    direction = shot.generation_prompt(spec.continuity_bible)
                    if spec.wan_movie:
                        visual = shot.visual_prompt
                        if visual.startswith(f"An original {spec.style} frame inspired by: "):
                            visual = spec.prompt
                            if spec.autonomous and ". The story unfolds through " in visual:
                                visual = f"{visual.split(';', 1)[0]}. {spec.creative_direction}"
                        framing = (f"{shot.shot_size} shot, {shot.camera_angle} view."
                                   if not context_frames else "Continuous movement from the supplied frames, same camera angle.")
                        if not context_frames and shot.subject_placement != "centered":
                            framing += f" Subject on the {shot.subject_placement}."
                        travel = "" if shot.screen_direction == "static / no travel" else f" Travel {shot.screen_direction}."
                        direction = (
                            f"Live-action {spec.style} footage. {framing} Camera: {shot.camera.rstrip('.')}. "
                            f"{spec.continuity_bible} {visual.rstrip('.')}. {shot.motion.rstrip('.')}.{travel} "
                            "One unbroken take in real time. Natural weight, inertia and contact, realistic textures, steady exposure."
                        ).strip()
                    provider_progress = lambda state, percent: progress({
                        "stage": "render",
                        "message": f"AI video · shot {index + 1}: {state}" + (f" · sampler {percent}%" if percent is not None else ""),
                        "providerState": state,
                        "providerPercent": percent,
                    })
                    checkpoint = clips_dir / f"shot-{index + 1:02d}.task.json"
                    if not resume:
                        checkpoint.unlink(missing_ok=True)
                    if spec.video_provider == "comfy":
                        def generate(prompt, output, task, seed):
                            return self.comfy.generate_video(
                                prompt, spec.aspect_ratio, shot.duration, output, reference, provider_progress, task,
                                seed=seed, quality=spec.quality, reference_strength=spec.reference_strength,
                                subject_anchor=active_anchor, subject_anchor_strength=spec.subject_anchor_strength,
                                video_model=spec.video_model, motion_context_frames=context_frames,
                            )

                        if spec.wan_movie and spec.auto_retake:
                            details, direction, used_seed = choose_take(
                                self.ffmpeg, spec, shot, clean_target, checkpoint, direction, reference,
                                context_frames, generate, progress, resume,
                            )
                        else:
                            used_seed = shot.seed
                            details = generate(direction, clean_target, checkpoint, used_seed)
                        details["referenceSource"] = reference_source if details.get("referenceGuided") else "text-only"
                        anchor_applied = bool(details.get("subjectAnchorGuided") or anchor_role)
                        details["subjectAnchorSource"] = subject_anchor_source if anchor_applied else None
                        details["subjectAnchorRole"] = "persistent-secondary-reference" if details.get("subjectAnchorGuided") else anchor_role
                        details["subjectAnchorAsset"] = spec.subject_anchor_asset or None if anchor_applied else None
                        details["continuityMode"] = shot.continuity_mode
                        details["cameraDirection"] = shot.camera_direction()
                        details["generationSeed"] = used_seed
                        details["directionSha256"] = hashlib.sha256(direction.encode("utf-8")).hexdigest()
                        native_target = clean_clips_dir / f"shot-{index + 1:02d}-native.mp4"
                        shutil.copy2(clean_target, native_target)
                        details["nativeVideoName"] = native_target.name
                        if index == 0 and subject_anchor is None and spec.subject_anchor_strength > 0 and not spec.subject_anchor_asset:
                            subject_anchor = frames_dir / "subject-anchor.png"
                            self._extract_reference_frame(native_target, subject_anchor)
                            subject_anchor_source = "first-shot-first-frame"
                    else:
                        details = self.video.generate(direction, spec.aspect_ratio, shot.duration, clean_target, reference, provider_progress, checkpoint=checkpoint)
                    if spec.wan_movie:
                        progress({"stage": "render", "message": f"Checking frame cadence for shot {shot.number}"})
                        normalized = clean_target.with_suffix(".normalized.mp4")
                        details["cadence"] = normalize_wan(self.ffmpeg, clean_target, normalized, (width, height),
                                                           context_frames, round(shot.duration * 24))
                        normalized.replace(clean_target)
                        self._mark_clip_complete(clean_target, shot, fingerprint)
                    else:
                        self._normalize_generated_shot(clean_target, shot, (width, height), fingerprint=fingerprint)
                    shutil.copy2(clean_target, target)
                    self._mark_clip_complete(target, shot, fingerprint)
                    provider_record = {"shot": shot.number, "provider": "ComfyUI" if spec.video_provider == "comfy" else "Runway", **details}
                    generated_clips = [item for item in generated_clips if item["shot"] != shot.number]
                    generated_clips.append(provider_record)
                    provider_path = clips_dir / f"shot-{index + 1:02d}.provider.json"
                    provider_temporary = clips_dir / f"shot-{index + 1:02d}.provider.tmp"
                    provider_temporary.write_text(json.dumps(provider_record, indent=2), encoding="utf-8")
                    provider_temporary.replace(provider_path)
                    generated = True
                except Exception as exc:
                    if not spec.provider_fallback:
                        raise
                    video_failures.append(f"Shot {shot.number}: {type(exc).__name__}: {exc}")
            if not generated:
                if uploaded_reference and uploaded_reference.suffix.lower() in {".mp4", ".mov", ".webm", ".m4v"}:
                    if not clean_complete:
                        self._normalize_generated_shot(clean_target, shot, (width, height), uploaded_reference, fingerprint=fingerprint)
                    if not branded_complete:
                        shutil.copy2(clean_target, target)
                        self._mark_clip_complete(target, shot, fingerprint)
                else:
                    if not branded_complete:
                        self._encode_shot(frames_dir / f"shot-{index + 1:02d}.png", target, shot, index, (width, height), fingerprint)
                    if not clean_complete:
                        self._encode_shot(frames_dir / f"scene-{index + 1:02d}.png", clean_target, shot, index, (width, height), fingerprint)

        master = job_root / "master.mp4"
        clean_master = job_root / "clean-master.mp4"
        generated_clips.sort(key=lambda item: item["shot"])
        blend_seams = bool(generated_clips) and spec.video_provider == "comfy" and spec.seam_blending and len(shots) > 1
        for label, directory, output in (("branded", clips_dir, master), ("clean", clean_clips_dir, clean_master)):
            progress({"stage": "master", "percent": 96, "message": f"Mastering the {label} film and synchronized audio"})
            self._assemble_master(job_root, directory, output, mixed_audio, shots, spec, blend_seams, label, finishing_look)
        smooth = None
        if spec.wan_movie and spec.smooth_playback:
            progress({"stage": "master", "percent": 97, "message": "Creating 60 fps motion-interpolated playback"})
            smooth = smooth_playback(self.ffmpeg, master, (width, height), shots, progress)
        if generated_clips and spec.video_model == "wan22":
            self._extract_reference_frame(clean_master, job_root / "poster.jpg")
        continuity_report = self._continuity_report(job_root, spec, shots, clean_clips_dir, blend_seams)
        continuity_warnings = []
        reviews = [{"shot": item["shot"], **item["qualityReview"]} for item in generated_clips if "qualityReview" in item]
        reviews.sort(key=lambda review: review["shot"])
        for review in reviews:
            if review["status"] == "review":
                continuity_warnings.append(f"Shot {review['shot']} still needs visual review. See the automatic take comparison.")
        if continuity_report:
            boundary_numbers = [str(boundary["toShot"]) for boundary in continuity_report["boundaries"] if boundary["status"] == "review"]
            if boundary_numbers:
                continuity_warnings.append(f"Review shot-boundary continuity before shots {', '.join(boundary_numbers)}; pixel changes exceeded the screening threshold. This is not a provider failure or an identity certification.")
            temporal_shots = [str(shot["shot"]) for shot in continuity_report["shots"] if shot["temporal"]["status"] == "review"]
            if temporal_shots:
                continuity_warnings.append(f"Review temporal motion in shots {', '.join(temporal_shots)}; regional disagreement, competing motion peaks, residual error, or motion spikes exceeded screening thresholds. These can indicate ghosting or unstable fine structures, but can also have legitimate creative causes.")
            temporal_boundaries = [str(boundary["toShot"]) for boundary in continuity_report["boundaries"] if boundary["temporalMotion"]["status"] == "review"]
            if temporal_boundaries:
                continuity_warnings.append(f"Review motion continuity before shots {', '.join(temporal_boundaries)}; abrupt direction or speed changes may be intentional cuts, not provider failures.")
        media = FFmpeg(self.project_root).probe(master)
        progress({"stage": "complete", "percent": 100, "message": "Branded and clean masters are ready"})
        return {
            "videoName": master.name,
            "cleanVideoName": clean_master.name,
            "posterName": "poster.jpg",
            "scoreName": score_path.name,
            "captionsName": "captions.srt",
            "durationSeconds": round(media.duration_seconds, 2),
            "sizeBytes": master.stat().st_size,
            "aiKeyframes": sum(1 for path in frames_dir.glob("ai-*.png") if path.exists()),
            "aiKeyframeProvider": spec.image_provider if spec.use_ai_images else None,
            "aiKeyframeWarnings": ai_failures,
            "aiVideoShots": generated_clips,
            "qualityReviews": reviews,
            "smoothPlayback": smooth,
            "frameTiming": {
                "verifiedFrames": spec.duration * 24, "fps": 24,
                "repaired": sum(len(record.get("cadence", {}).get("interpolatedFrames", [])) for record in generated_clips),
            } if spec.wan_movie else None,
            "aiVideoWarnings": video_failures,
            "continuityReportName": "continuity-report.json" if continuity_report else None,
            "continuity": {key: continuity_report[key] for key in ("status", "referenceStrength", "subjectAnchorStrength", "subjectAnchorAsset", "seamBlending", "seamFrames", "reviewThreshold", "reviewBoundaries", "temporalReviewShots", "temporalReviewBoundaries", "disclaimer")} if continuity_report else None,
            "continuityWarnings": continuity_warnings,
            "seamBlending": blend_seams,
            "seamFrames": 6 if blend_seams else 0,
            "videoGenerationMode": ("ComfyUI AI video" if spec.video_provider == "comfy" else "Runway AI video") if generated_clips and not video_failures else "Mixed AI/local" if generated_clips else "Local animated keyframes",
            "audioName": mixed_audio.name,
            "audio": audio_metadata,
            "finishing": {"look": finishing_look, "grainAndVignette": finishing_look == "filmic", "colorPrimaries": "BT.709", "transferCharacteristics": "BT.709", "matrixCoefficients": "BT.709", "audioSampleRate": 48000},
        }

    @staticmethod
    def _seam_is_hard_cut(shots: list[Shot], index: int) -> bool:
        """Should the boundary between shots[index] and shots[index + 1] cut without a dissolve?
        Continuation shots stitch one unbroken action across the join, and a dissolve there ghosts
        the motion exactly mid-action. A labeled cut is also a cut. Only genuine transition labels
        get the six-frame crossfade."""
        incoming, outgoing = shots[index + 1], shots[index]
        if incoming.continuity_mode == "previous-only" or outgoing.continuity_mode == "previous-only":
            return True
        label = (incoming.transition or "").strip().lower()
        return (not label) or "cut" in label or label.startswith("continuous")

    def _assemble_master(self, job_root: Path, directory: Path, output: Path, mixed_audio: Path, shots: list[Shot], spec: ProductionSpec, blend_seams: bool, label: str, finishing_look: str = "neutral") -> None:
        temporary = job_root / f"{output.stem}.rendering.mp4"
        filter_script_path: Path | None = None
        look_filter = "noise=alls=3:allf=t+u,vignette=PI/7," if finishing_look == "filmic" else ""
        color_flags = ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-bsf:v", "h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1"]
        if not blend_seams:
            concat = directory / "concat.txt"
            concat.write_text("".join(self._concat_entry(directory / f"shot-{index + 1:02d}.mp4") for index in range(len(shots))), encoding="utf-8")
            command = [
                self.ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
                "-f", "concat", "-safe", "0", "-i", str(concat), "-i", str(mixed_audio),
                "-vf", ("settb=1/24,setpts=N," if spec.wan_movie else "") + f"{look_filter}format=yuv420p",
                "-af", "aresample=48000",
                "-r", "24",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", *color_flags,
                "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-shortest", "-movflags", "+faststart", str(temporary),
            ]
        else:
            command = [self.ffmpeg, "-hide_banner", "-loglevel", "error", "-y"]
            for index in range(len(shots)):
                command.extend(["-i", str(directory / f"shot-{index + 1:02d}.mp4")])
            command.extend(["-i", str(mixed_audio)])
            filters = []
            hard_cuts = [self._seam_is_hard_cut(shots, index) for index in range(len(shots) - 1)]
            for index in range(len(shots)):
                filters.append(f"[{index}:v]tpad=stop_mode=clone:stop_duration=0.25,settb=AVTB,setpts=PTS-STARTPTS,fps=24[v{index}]")
            previous = "v0"
            elapsed = 0.0
            for index in range(1, len(shots)):
                elapsed += shots[index - 1].duration
                joined = f"mix{index}"
                # A zero-duration xfade is an exact frame-boundary cut; only joins that mean a
                # real transition get the six-frame crossfade (which ghosts mid-action otherwise).
                fade = 0.0 if hard_cuts[index - 1] else 0.25
                filters.append(f"[{previous}][v{index}]xfade=transition=fade:duration={fade:.6f}:offset={elapsed:.6f}[{joined}]")
                previous = joined
            filters.append(f"[{previous}]trim=duration={spec.duration},setpts=PTS-STARTPTS,fps=24,{look_filter}format=yuv420p[video]")
            filters.append(f"[{len(shots)}:a]aresample=48000[audio]")
            graph = ";".join(filters)
            # Long films can push a filtergraph past the Windows command-line limit; the same
            # graph built externally stays bounded regardless of shot count. Only fall back to
            # -filter_complex_script (not supported by every ffmpeg build) for genuinely large
            # graphs - smaller ones use the universally supported inline -filter_complex.
            if len(graph) < 24000:
                graph_args = ["-filter_complex", graph]
            else:
                filter_script_path = job_root / f"{output.stem}.filters.args"
                filter_script_path.write_text(graph, encoding="utf-8")
                graph_args = ["-filter_complex_script", str(filter_script_path)]
            command.extend([
                *graph_args,
                "-map", "[video]", "-map", "[audio]",
                "-t", str(spec.duration), "-frames:v", str(spec.duration * 24), "-r", "24",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", *color_flags,
                "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", str(temporary),
            ])
        result = subprocess.run(command, capture_output=True, text=True)
        if filter_script_path:
            filter_script_path.unlink(missing_ok=True)
        if result.returncode or not temporary.exists() or temporary.stat().st_size < 1000:
            raise RuntimeError(f"Final {label} mastering failed: {result.stderr[-1200:]}")
        if spec.wan_movie:
            verify_timeline(self.ffmpeg, temporary, spec.duration * 24)
        temporary.replace(output)

    def _continuity_report(self, job_root: Path, spec: ProductionSpec, shots: list[Shot], clean_clips_dir: Path, blend_seams: bool) -> dict | None:
        if spec.video_mode != "ai-video" or spec.video_provider != "comfy" or not list(clean_clips_dir.glob("shot-*-native.mp4")):
            return None
        shot_metrics = []
        temporal_analyzer = TemporalAnalyzer(self.ffmpeg)
        for shot in shots:
            native = clean_clips_dir / f"shot-{shot.number:02d}-native.mp4"
            # Wan native clips include repeated conditioning frames outside the edit.
            target = native if native.exists() and not spec.wan_movie else clean_clips_dir / f"shot-{shot.number:02d}.mp4"
            metrics = self._frame_metrics(target, shot.number, "native-ai-video" if target == native else "edited-wan" if spec.wan_movie else "mastered-fallback")
            metrics["temporal"] = temporal_analyzer.analyze_clip(target, shot.number)
            shot_metrics.append(metrics)
        boundaries = []
        review_threshold = 8.0
        for previous, following in zip(shot_metrics, shot_metrics[1:]):
            difference = float(np.abs(previous["_finalFrame"].astype(np.int16) - following["_firstFrame"].astype(np.int16)).mean())
            comparisons = previous["_comparisons"] + following["_comparisons"]
            baseline = (previous["_motionTotal"] + following["_motionTotal"]) / comparisons if comparisons else 0.0
            ratio = difference / baseline if baseline > 0.000001 else None
            next_shot = shots[len(boundaries) + 1]
            cut = spec.wan_movie and (next_shot.continuity_mode == "text-only" or bool(next_shot.reference_asset))
            needs_review = not cut and difference > 0.1 and (ratio is None or ratio > review_threshold)
            motion = compare_boundary_motion(previous["temporal"], following["temporal"])
            if cut:
                motion["status"] = "intentional-cut"
            boundaries.append({
                "fromShot": previous["shot"], "toShot": following["shot"],
                "boundaryMeanAbsoluteDifference": round(difference, 6),
                "withinShotMeanAbsoluteDifference": round(baseline, 6),
                "boundaryRatio": round(ratio, 6) if ratio is not None else None,
                "status": "intentional-cut" if cut else "review" if needs_review else "pass",
                "temporalMotion": motion,
            })
        for metrics in shot_metrics:
            for private in ("_firstFrame", "_finalFrame", "_motionTotal", "_comparisons"):
                metrics.pop(private)
            metrics["temporal"].pop("_temporalPairs")
        review_count = sum(boundary["status"] == "review" for boundary in boundaries)
        temporal_review_shots = sum(shot["temporal"]["status"] == "review" for shot in shot_metrics)
        temporal_review_boundaries = sum(boundary["temporalMotion"]["status"] == "review" for boundary in boundaries)
        ambiguous_motion_shots = sum(shot["temporal"]["ambiguousMotionPairs"] > 0 for shot in shot_metrics)
        report = {
            "schema": "content-engine/continuity-v1",
            "status": "review" if review_count or temporal_review_shots or temporal_review_boundaries else "pass" if boundaries or shot_metrics else "not-applicable",
            "referenceStrength": spec.reference_strength,
            "subjectAnchorStrength": spec.subject_anchor_strength,
            "subjectAnchorAsset": spec.subject_anchor_asset or None,
            "seamBlending": blend_seams,
            "seamFrames": 6 if blend_seams else 0,
            "analysis": "Bundled FFmpeg raw RGB decoding at 160 × 90; unblended shot files are compared before mastering. NumPy FFT phase correlation screens regional translation, competing center-region motion peaks, and residual error at 12 fps.",
            "reviewThreshold": review_threshold,
            "reviewBoundaries": review_count,
            "temporalReviewShots": temporal_review_shots,
            "temporalReviewBoundaries": temporal_review_boundaries,
            "temporal": {
                "method": "Five-region grayscale FFT phase correlation with median vectors, regional disagreement, secondary center-region motion peaks, and post-translation residual error.",
                "samplingFps": SAMPLING_FPS,
                "confidenceThreshold": CONFIDENCE_THRESHOLD,
                "warpDisagreementThresholdPixels": WARP_DISAGREEMENT_THRESHOLD,
                "warpResidualThreshold": WARP_RESIDUAL_THRESHOLD,
                "ambiguousPeakRatioThreshold": AMBIGUOUS_PEAK_RATIO_THRESHOLD,
                "motionSpeedThresholdPixels": MOTION_SPEED_THRESHOLD,
                "ambiguousMotionShots": ambiguous_motion_shots,
                "reviewShots": temporal_review_shots,
                "reviewBoundaries": temporal_review_boundaries,
            },
            "shots": shot_metrics,
            "boundaries": boundaries,
            "disclaimer": "Pixel-difference and motion screening flags changes for human review; it does not certify subject identity, temporal stability, geometry, or cinema quality. Competing motion peaks can indicate ghosting or unstable fine structures, but repetitive textures and intentional motion can produce the same signals.",
        }
        temporary = job_root / "continuity-report.tmp"
        temporary.write_text(json.dumps(report, indent=2), encoding="utf-8")
        temporary.replace(job_root / "continuity-report.json")
        return report

    def _frame_metrics(self, target: Path, shot_number: int, source: str) -> dict:
        analysis_width, analysis_height = 160, 90
        frame_bytes = analysis_width * analysis_height * 3
        process = subprocess.Popen([
            self.ffmpeg, "-hide_banner", "-loglevel", "error", "-i", str(target),
            "-an", "-vf", f"scale={analysis_width}:{analysis_height}", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
        ], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            first = previous = None
            frame_count = motion_total = comparisons = 0
            while data := process.stdout.read(frame_bytes):
                if len(data) != frame_bytes:
                    raise RuntimeError(f"Continuity analysis received an incomplete frame for shot {shot_number}.")
                frame = np.frombuffer(data, dtype=np.uint8).reshape(analysis_height, analysis_width, 3).copy()
                if first is None:
                    first = frame
                if previous is not None:
                    motion_total += float(np.abs(frame.astype(np.int16) - previous.astype(np.int16)).mean())
                    comparisons += 1
                previous = frame
                frame_count += 1
            stderr = process.stderr.read().decode(errors="replace")
            returncode = process.wait()
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
            process.stdout.close()
            process.stderr.close()
        if returncode or not frame_count:
            raise RuntimeError(f"Continuity analysis failed for shot {shot_number}: {stderr[-800:]}")

        def frame_data(frame: np.ndarray) -> dict:
            return {"sha256": hashlib.sha256(frame.tobytes()).hexdigest(), "meanRgb": [round(float(value), 4) for value in frame.mean(axis=(0, 1))]}

        return {
            "shot": shot_number, "fileName": target.name, "source": source,
            "frameCount": frame_count, "analysisWidth": analysis_width, "analysisHeight": analysis_height,
            "meanAdjacentDifference": round(motion_total / comparisons, 6) if comparisons else 0.0,
            "firstFrame": frame_data(first), "finalFrame": frame_data(previous),
            "_firstFrame": first, "_finalFrame": previous, "_motionTotal": motion_total, "_comparisons": comparisons,
        }

    def _keyframe(self, spec: ProductionSpec, shot: Shot, index: int, source: Path | None, job_root: Path, branded: bool = True) -> Image.Image:
        width, height = spec.dimensions
        if source:
            image = Image.open(source).convert("RGB")
            scale = max(width / image.width, height / image.height)
            resized = image.resize((math.ceil(image.width * scale), math.ceil(image.height * scale)), Image.Resampling.LANCZOS)
            left = (resized.width - width) // 2
            top = (resized.height - height) // 2
            image = resized.crop((left, top, left + width, top + height))
            image = ImageEnhance.Color(image).enhance(0.88)
            image = ImageEnhance.Contrast(image).enhance(1.08)
        else:
            image = self._procedural_plate(spec, shot, index)
        if not branded:
            return image.convert("RGB")

        # A soft lower-third exposure ramp keeps typography readable without hiding the scene.
        ramp = np.zeros((height, width, 4), dtype=np.uint8)
        start = 0.30 if index == 0 else 0.38
        alpha = np.clip((np.linspace(0, 1, height, dtype=np.float32) - start) / (1 - start), 0, 1) ** 1.6
        ramp[:, :, 3] = (alpha[:, None] * 220).astype(np.uint8)
        image = Image.alpha_composite(image.convert("RGBA"), Image.fromarray(ramp, "RGBA"))
        draw = ImageDraw.Draw(image)
        brand = spec.brand_kit
        margin = max(34, int(width * float(brand.get("safeMarginPercent", 6.5)) / 100))
        small = max(15, int(width * 0.014))
        title_size = max(38, int(width * (0.066 if height > width else 0.052)))
        custom_font = job_root / "inputs" / brand["fontFile"] if brand.get("fontFile") else None
        title_font = _font(title_size, bold=True, custom=custom_font)
        label_font = _font(small, bold=True, custom=custom_font)
        meta_font = _font(max(13, int(small * 0.82)), custom=custom_font)

        palette = _palette(spec, shot)
        accent = _rgb(palette[1] if len(palette) > 1 else "#D8A85C")
        supporting = brand.get("intro") if index == 0 and brand.get("intro") else shot.supporting_text
        draw.rectangle((margin, margin, margin + max(28, width // 24), margin + max(2, width // 500)), fill=accent)
        draw.text((margin, margin + small), f"{supporting.upper()}  /  {shot.number:02d}", font=label_font, fill=(*accent, 255))
        right_label = f"{spec.style.upper()}  •  24 FPS"
        label_width = draw.textlength(right_label, font=meta_font)
        draw.text((width - margin - label_width, margin + small), right_label, font=meta_font, fill=(220, 225, 230, 170))

        lines = _wrap(draw, shot.headline, title_font, width - margin * 2)
        lines = lines[:4]
        line_height = int(title_size * 1.10)
        text_height = len(lines) * line_height
        y = height - margin - text_height - int(small * 3.4)
        draw.rectangle((margin, y - int(small * 1.8), margin + max(3, width // 260), height - margin), fill=accent)
        text_x = margin + max(18, width // 42)
        for line in lines:
            # A subtle shadow is part of the plate and remains legible after H.264 compression.
            draw.text((text_x + 2, y + 3), line, font=title_font, fill=(0, 0, 0, 160))
            draw.text((text_x, y), line, font=title_font, fill=(246, 244, 239, 255))
            y += line_height
        footer = str(brand.get("outro") or brand.get("cta") or shot.camera).upper()
        draw.text((text_x, height - margin - int(small * 1.2)), footer, font=meta_font, fill=(210, 215, 220, 190))
        if brand.get("logoFile"):
            try:
                logo = Image.open(job_root / "inputs" / brand["logoFile"]).convert("RGBA")
                logo.thumbnail((int(width * 0.14), int(height * 0.07)), Image.Resampling.LANCZOS)
                image.alpha_composite(logo, (width - margin - logo.width, margin + small * 3))
            except (OSError, ValueError):
                pass
        return image.convert("RGB")

    def _procedural_plate(self, spec: ProductionSpec, shot: Shot, index: int) -> Image.Image:
        width, height = spec.dimensions
        seed = int(hashlib.sha256(f"{spec.prompt}:{index}".encode("utf-8")).hexdigest()[:16], 16)
        rng = np.random.default_rng(seed)
        palette = _palette(spec, shot)
        base = np.array(_rgb(palette[0]), dtype=np.float32)
        accent = np.array(_rgb(palette[1]), dtype=np.float32)
        secondary = np.array(_rgb(palette[2]), dtype=np.float32)
        x = np.linspace(0, 1, width, dtype=np.float32)[None, :]
        y = np.linspace(0, 1, height, dtype=np.float32)[:, None]
        diagonal = np.clip(0.12 + x * 0.26 + y * 0.30, 0, 1)
        array = np.empty((height, width, 3), dtype=np.float32)
        for channel in range(3):
            array[:, :, channel] = base[channel] * (0.42 + diagonal * 0.68)

        cx = 0.22 + 0.56 * ((seed % 100) / 100)
        cy = 0.24 + 0.28 * (((seed // 100) % 100) / 100)
        glow = np.exp(-(((x - cx) / 0.34) ** 2 + ((y - cy) / 0.25) ** 2) * 2.2)
        rim = np.exp(-(((x - (1 - cx * 0.55)) / 0.48) ** 2 + ((y - 0.82) / 0.35) ** 2) * 2.8)
        for channel in range(3):
            array[:, :, channel] += glow * accent[channel] * 0.48 + rim * secondary[channel] * 0.19
        texture = rng.normal(0, 1.8, (height, width, 1)).astype(np.float32)
        array += texture
        image = Image.fromarray(np.clip(array, 0, 255).astype(np.uint8), "RGB").convert("RGBA")

        atmosphere = Image.new("RGBA", (width, height), (0, 0, 0, 0))
        draw = ImageDraw.Draw(atmosphere)
        # Defocused practical lights establish depth and a film-set sense of scale.
        for orb in range(9):
            ox = int(rng.uniform(-0.05, 1.05) * width)
            oy = int(rng.uniform(0.10, 0.80) * height)
            radius = int(rng.uniform(0.018, 0.11) * width)
            color = tuple(int(value) for value in (accent if orb % 2 else secondary))
            draw.ellipse((ox - radius, oy - radius, ox + radius, oy + radius), fill=(*color, int(rng.uniform(22, 65))))
        atmosphere = atmosphere.filter(ImageFilter.GaussianBlur(max(18, width // 22)))
        image = Image.alpha_composite(image, atmosphere)

        geometry = Image.new("RGBA", (width, height), (0, 0, 0, 0))
        draw = ImageDraw.Draw(geometry)
        horizon = int(height * (0.55 + (index % 3) * 0.055))
        draw.line((0, horizon, width, horizon - int(height * 0.09)), fill=(*tuple(int(v) for v in secondary), 70), width=max(1, width // 700))
        for layer in range(5):
            inset = int(width * (0.08 + layer * 0.055))
            top = int(height * (0.15 + layer * 0.03))
            draw.rounded_rectangle((inset, top, width - inset, height - int(height * 0.12)), radius=max(12, width // 45), outline=(230, 235, 240, max(8, 40 - layer * 6)), width=max(1, width // 650))
        for particle in range(100):
            px = int(rng.uniform(0, width))
            py = int(rng.uniform(0, height))
            radius = max(1, int(rng.uniform(0.0005, 0.0023) * width))
            draw.ellipse((px - radius, py - radius, px + radius, py + radius), fill=(240, 235, 220, int(rng.uniform(25, 130))))
        image = Image.alpha_composite(image, geometry)
        return image.convert("RGB")

    def _encode_shot(self, source: Path, target: Path, shot: Shot, index: int, dimensions: tuple[int, int], fingerprint: str | None = None) -> None:
        width, height = dimensions
        zoom = "min(zoom+0.00038,1.055)" if index % 2 == 0 else "if(eq(on,1),1.055,max(1.0,zoom-0.00038))"
        pan_x = "iw/2-(iw/zoom/2)" if index % 3 else "iw/2-(iw/zoom/2)+sin(on/75)*5"
        duration = max(1, shot.duration)
        vf = (
            f"zoompan=z='{zoom}':x='{pan_x}':y='ih/2-(ih/zoom/2)':d=1:s={width}x{height}:fps=24,"
            f"fade=t=in:st=0:d=0.32,fade=t=out:st={max(0, duration - 0.28):.2f}:d=0.28,format=yuv420p"
        )
        temporary = target.with_name(f"{target.stem}.rendering.mp4")
        command = [
            self.ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-loop", "1", "-framerate", "24", "-i", str(source),
            "-vf", vf, "-t", f"{duration:.2f}", "-r", "24", "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", str(temporary),
        ]
        result = subprocess.run(command, capture_output=True, text=True)
        if result.returncode or not temporary.exists():
            raise RuntimeError(f"Shot {index + 1} animation failed: {result.stderr[-1000:]}")
        temporary.replace(target)
        self._mark_clip_complete(target, shot, fingerprint)

    @staticmethod
    def _file_sha256(target: Path) -> str:
        digest = hashlib.sha256()
        with target.open("rb") as source:
            while chunk := source.read(4 * 1024 * 1024):
                digest.update(chunk)
        return digest.hexdigest()

    @staticmethod
    def _shot_fingerprint(shot: Shot, continuity_bible: str = "") -> str:
        """Stable identity of everything that shapes this shot's footage; a changed
        fingerprint invalidates completed clips on resume instead of silently reusing them."""
        material = json.dumps({"shot": shot.as_dict(), "continuityBible": continuity_bible}, sort_keys=True, ensure_ascii=False)
        return hashlib.sha256(material.encode("utf-8")).hexdigest()

    @staticmethod
    def _mark_clip_complete(target: Path, shot: Shot, fingerprint: str | None = None) -> None:
        marker = target.with_name(f"{target.stem}.complete.json")
        temporary = target.with_name(f"{target.stem}.complete.tmp")
        record = {
            "schema": "content-engine/clip-checkpoint-v1", "shot": shot.number,
            "duration": shot.duration, "sizeBytes": target.stat().st_size,
            "sha256": CinematicRenderer._file_sha256(target),
        }
        if fingerprint:
            record["shotFingerprint"] = fingerprint
        temporary.write_text(json.dumps(record, indent=2), encoding="utf-8")
        temporary.replace(marker)

    @staticmethod
    def _clip_complete(target: Path, marker: Path, shot: Shot, resume: bool, fingerprint: str | None = None) -> bool:
        if not resume or not target.is_file() or not marker.is_file():
            return False
        try:
            record = json.loads(marker.read_text(encoding="utf-8"))
            if record.get("shot") != shot.number or record.get("duration") != shot.duration or record.get("sizeBytes") != target.stat().st_size:
                return False
            if fingerprint and record.get("shotFingerprint") and record["shotFingerprint"] != fingerprint:
                return False
            return bool(record.get("sha256")) and record["sha256"] == CinematicRenderer._file_sha256(target)
        except (OSError, ValueError, TypeError, json.JSONDecodeError):
            return False

    @staticmethod
    def _asset_reference(job_root: Path, spec: ProductionSpec, asset_id: str) -> Path | None:
        name = spec.asset_files.get(asset_id)
        if not name or Path(name).name != name:
            return None
        reference = job_root / "inputs" / name
        return reference if reference.exists() else None

    @staticmethod
    def _reference(job_root: Path, spec: ProductionSpec, shot: Shot) -> Path | None:
        return CinematicRenderer._asset_reference(job_root, spec, shot.reference_asset)

    def _extract_reference_frame(self, source: Path, target: Path, last: bool = False) -> None:
        command = [self.ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-i", str(source)]
        if last:
            # Select the final decoded frame by index instead of re-encoding every frame as a PNG.
            total = self._decoded_frame_count(source)
            if total <= 0:
                raise RuntimeError(f"No readable frames in {source.name} for continuity extraction.")
            command.extend(["-an", "-vf", f"select=eq(n\\,{total - 1})", "-frames:v", "1"])
        else:
            command.extend(["-frames:v", "1"])
        command.extend(["-update", "1", str(target)])
        result = subprocess.run(command, capture_output=True, text=True)
        if result.returncode or not target.exists():
            raise RuntimeError(f"Could not extract a reference frame: {result.stderr[-800:]}")

    @staticmethod
    def _wan_continues(spec: ProductionSpec, shot: Shot, index: int) -> bool:
        return spec.wan_movie and index > 0 and shot.continuity_mode in {"previous-and-anchor", "previous-only"}

    @staticmethod
    def _concat_entry(path: Path) -> str:
        # FFmpeg's concat demuxer reads single-quoted paths; escape embedded quotes safely.
        escaped = path.as_posix().replace("'", "'\\''")
        return f"file '{escaped}'\n"

    def _decoded_frame_count(self, source: Path) -> int:
        """Decode-count a short clip; returns -1 when the stream cannot be read."""
        result = subprocess.run(
            [self.ffmpeg, "-hide_banner", "-nostats", "-i", str(source), "-map", "0:v:0", "-an", "-f", "null", "-"],
            capture_output=True, text=True,
        )
        match = re.search(r"frame=\s*(\d+)", result.stderr)
        return int(match.group(1)) if match else -1

    def _wan_context(self, previous: Path, shot: Shot, target: Path, offset: int = 0) -> int:
        """ComfyUI LoadImage reads APNG as a batch. Five frames encode two Wan time steps."""
        length = round(shot.duration * 24)
        end = offset + length
        count = 5 if length >= 5 else 1
        command = [self.ffmpeg, "-v", "error", "-y", "-i", str(previous), "-an",
                   "-vf", f"trim=start_frame={end - count}:end_frame={end},setpts=PTS-STARTPTS,format=rgb24",
                   "-f", "apng", str(target)]
        result = subprocess.run(command, capture_output=True, text=True)
        if result.returncode:
            raise RuntimeError(f"Motion reference extraction failed: {result.stderr[-800:]}")
        with Image.open(target) as sequence:
            if sequence.n_frames != count:
                raise RuntimeError(f"Expected {count} motion frames from shot {shot.number}, got {sequence.n_frames}.")
        return count

    def _normalize_generated_shot(self, target: Path, shot: Shot, dimensions: tuple[int, int], source: Path | None = None, skip: int = 0, fingerprint: str | None = None) -> None:
        width, height = dimensions
        required_frames = round(shot.duration * 24)
        normalized = target.with_name(f"{target.stem}-normalized.mp4")
        trim = f"trim=start_frame={skip},setpts=PTS-STARTPTS," if skip else ""
        # Clone-pad past the planned length after frame-rate conversion, then cut to the exact
        # frame count: a provider clip that returns long or short masters to the planned
        # duration instead of silently shifting every later shot, the score and the captions.
        pad_seconds = max(0.25, shot.duration)
        # Optional fused detail-recovery sharpening, free on top of the normalize encode. This is
        # a lanczos+unsharp pass, not a true neural upscaler; it recovers perceived sharpness lost
        # to scaling without adding another full-film transcode.
        enhanced = os.environ.get("CONTENT_ENGINE_UPSCALE_MODE", "plain").strip().lower() == "enhanced"
        scale_filter = (
            f"scale={width}:{height}:force_original_aspect_ratio=increase:flags=lanczos,"
            f"crop={width}:{height},unsharp=5:5:0.6"
        ) if enhanced else f"scale={width}:{height}:force_original_aspect_ratio=increase,crop={width}:{height}"
        command = [
            self.ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-i", str(source or target),
            "-vf", f"{trim}{scale_filter},fps=24,tpad=stop_mode=clone:stop_duration={pad_seconds:.3f},format=yuv420p",
            "-r", "24",
            "-frames:v", str(required_frames), "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", str(normalized),
        ]
        result = subprocess.run(command, capture_output=True, text=True)
        if result.returncode or not normalized.exists():
            raise RuntimeError(f"AI shot {shot.number} mastering failed: {result.stderr[-1000:]}")
        normalized.replace(target)
        self._mark_clip_complete(target, shot, fingerprint)

    def _score(self, target: Path, spec: ProductionSpec, shots: list[Shot], sound: dict) -> None:
        """Stream a continuous stereo score in bounded chunks, regardless of film length."""
        sample_rate = 48000
        duration = spec.duration
        count = sample_rate * duration
        root = float(sound["root_hz"])
        bpm = float(sound.get("bpm", 80))
        chord = [1.0, 1.189207, 1.498307, 2.0]
        chunk_samples = sample_rate * 10
        noise_history = 79 + 173
        rng = np.random.default_rng(int(root * 1000))
        impacts = []
        at = 0.0
        for index, shot in enumerate(shots):
            if not self._wan_continues(spec, shot, index):
                impacts.append((int(at * sample_rate), index))
            at += shot.duration
        temporary = target.with_suffix(".rendering.wav")
        command = [
            self.ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
            "-f", "s16le", "-ar", str(sample_rate), "-ac", "2", "-i", "pipe:0",
            "-c:a", "pcm_s16le", "-rf64", "auto", str(temporary),
        ]
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        try:
            for start in range(0, count, chunk_samples):
                length = min(chunk_samples, count - start)
                t = (start + np.arange(length, dtype=np.float64)) / sample_rate
                fade = np.minimum(np.clip(t / 2.2, 0, 1), np.clip((duration - t) / 2.4, 0, 1))
                pulse = 0.72 + 0.28 * np.sin(2 * np.pi * (bpm / 60) * t / 2) ** 2
                left = np.zeros(length, dtype=np.float64)
                right = np.zeros(length, dtype=np.float64)
                for index, ratio in enumerate(chord):
                    frequency = root * ratio
                    slow = 0.018 + index * 0.007
                    left += np.sin(2 * np.pi * frequency * t + np.sin(2 * np.pi * slow * t) * 0.35) * (0.12 / (1 + index * 0.30))
                    right += np.sin(2 * np.pi * (frequency * 1.0018) * t + 0.4 + np.sin(2 * np.pi * slow * t) * 0.3) * (0.12 / (1 + index * 0.30))
                sub = np.sin(2 * np.pi * (root / 2) * t) * 0.075 * pulse
                left += sub
                right += sub

                # Extra samples retain the noise filter history and right-channel delay
                # across chunk boundaries without retaining the full soundtrack.
                noise = rng.normal(0, 1, length + noise_history)
                soft_noise = np.convolve(noise, np.ones(80) / 80, mode="valid") * 0.055
                left += soft_noise[173:]
                right += soft_noise[:length]
                for impact_start, index in impacts:
                    overlap_start = max(start, impact_start)
                    overlap_end = min(start + length, impact_start + int(1.7 * sample_rate))
                    if overlap_start >= overlap_end:
                        continue
                    local = np.arange(overlap_start - impact_start, overlap_end - impact_start, dtype=np.float64) / sample_rate
                    impact = np.sin(2 * np.pi * (root * (2 if index % 2 else 1)) * local) * np.exp(-local * 3.2) * 0.18
                    impact_rng = np.random.default_rng(int(root * 1000) + index + 1)
                    whoosh = impact_rng.normal(0, 1, len(local)) * np.sin(np.pi * np.clip(local / 1.7, 0, 1)) ** 2 * np.exp(-local * 1.5) * 0.026
                    offset = overlap_start - start
                    left[offset:offset + len(local)] += impact + whoosh
                    right[offset:offset + len(local)] += impact - whoosh * 0.6
                envelope = fade * (0.86 + 0.14 * np.sin(np.pi * t / duration))
                stereo = np.stack([left * envelope, right * envelope], axis=1)
                # Fixed conservative gain avoids a whole-file peak buffer. The final
                # mixer applies loudness normalization after combining all sources.
                pcm = (np.clip(stereo * 0.88, -1, 1) * 32767).astype("<i2")
                process.stdin.write(pcm.tobytes())
            process.stdin.close()
            process.stdin = None
            _, stderr = process.communicate()
        except Exception:
            process.kill()
            process.wait()
            raise
        if process.returncode or not temporary.exists():
            raise RuntimeError(f"Original score rendering failed: {stderr.decode(errors='replace')[-1000:]}")
        temporary.replace(target)

    @staticmethod
    def _captions(target: Path, shots: list[Shot], spoken_text_by_shot: dict | None = None) -> None:
        def timestamp(seconds: float) -> str:
            milliseconds = int(round(seconds * 1000))
            hours, milliseconds = divmod(milliseconds, 3600000)
            minutes, milliseconds = divmod(milliseconds, 60000)
            secs, milliseconds = divmod(milliseconds, 1000)
            return f"{hours:02d}:{minutes:02d}:{secs:02d},{milliseconds:03d}"

        spoken_text_by_shot = spoken_text_by_shot or {}
        blocks = []
        at = 0.0
        for index, shot in enumerate(shots):
            end = at + shot.duration
            spoken = spoken_text_by_shot.get(str(shot.number), spoken_text_by_shot.get(shot.number)) or shot.voiceover
            blocks.append(f"{index + 1}\n{timestamp(at)} --> {timestamp(end)}\n{spoken}\n")
            at = end
        target.write_text("\n".join(blocks), encoding="utf-8")
