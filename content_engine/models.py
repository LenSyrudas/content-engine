from __future__ import annotations

from dataclasses import asdict, dataclass, field
import os
import re
import sys
from typing import Any


ASPECTS = {
    "9:16": (1080, 1920),
    "16:9": (1920, 1080),
    "1:1": (1080, 1080),
    "4:5": (1080, 1350),
    "2.39:1": (1920, 804),
}

CONTENT_TYPES = {"short-film", "commercial", "social", "explainer", "music-video", "trailer", "custom"}
STYLES = {"cinematic", "noir", "documentary", "futuristic", "dreamlike", "minimal", "vibrant"}


@dataclass
class ProductionSpec:
    prompt: str
    autonomous: bool = False
    creative_direction: str = ""
    content_type: str = "short-film"
    aspect_ratio: str = "9:16"
    duration: int = 15
    style: str = "cinematic"
    audience: str = "A broad digital audience"
    quality: str = "cinema"
    use_ai_images: bool = False
    image_provider: str = "comfy"
    video_mode: str = "local"
    video_provider: str = "comfy"
    video_model: str = "auto"
    continuity_bible: str = ""
    provider_fallback: bool = False
    reference_strength: float = 0.85
    subject_anchor_strength: float = 0.20
    subject_anchor_asset: str = ""
    seam_blending: bool = False
    consistency_mode: str = "standard"
    wan_writer: str = ""
    auto_retake: bool = False
    smooth_playback: bool = False
    vision_model: str = ""
    brand_kit: dict[str, Any] = field(default_factory=dict)
    asset_files: dict[str, str] = field(default_factory=dict)
    asset_provenance: list[dict[str, Any]] = field(default_factory=list)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "ProductionSpec":
        raw_duration = data.get("duration", 15)
        duration = int(raw_duration)
        if float(raw_duration) != duration:
            raise ValueError("Duration must be a whole number of seconds.")
        raw_strength = data.get("referenceStrength", data.get("reference_strength", 0.85))
        if isinstance(raw_strength, bool):
            raise ValueError("Reference strength must be a finite number from 0 to 1.")
        try:
            reference_strength = float(raw_strength)
        except (TypeError, ValueError) as exc:
            raise ValueError("Reference strength must be a finite number from 0 to 1.") from exc
        raw_anchor_strength = data.get("subjectAnchorStrength", data.get("subject_anchor_strength", 0.20))
        if isinstance(raw_anchor_strength, bool):
            raise ValueError("Subject anchor strength must be a finite number from 0 to 1.")
        try:
            subject_anchor_strength = float(raw_anchor_strength)
        except (TypeError, ValueError) as exc:
            raise ValueError("Subject anchor strength must be a finite number from 0 to 1.") from exc
        seam_blending = data.get("seamBlending", data.get("seam_blending", False))
        if not isinstance(seam_blending, bool):
            raise ValueError("Seam blending must be true or false.")
        consistency_mode = str(data.get("consistencyMode", data.get("consistency_mode", "standard"))).strip().lower() or "standard"
        autonomous = data.get("autonomous", False)
        if not isinstance(autonomous, bool):
            raise ValueError("Autonomous mode must be true or false.")
        creative_direction = str(data.get("creativeDirection", data.get("creative_direction", ""))).strip()
        if len(creative_direction) > 1000:
            raise ValueError("Creative direction must be 1,000 characters or fewer.")
        spec = cls(
            prompt=str(data.get("prompt", "")).strip(),
            autonomous=autonomous,
            creative_direction=creative_direction,
            content_type=str(data.get("contentType", data.get("content_type", "short-film"))),
            aspect_ratio=str(data.get("aspectRatio", data.get("aspect_ratio", "9:16"))),
            duration=duration,
            style=str(data.get("style", "cinematic")),
            audience=str(data.get("audience", "A broad digital audience")).strip() or "A broad digital audience",
            quality=str(data.get("quality", "cinema")),
            use_ai_images=bool(data.get("useAiImages", data.get("use_ai_images", False))),
            image_provider=str(data.get("imageProvider", data.get("image_provider", "comfy"))),
            video_mode=str(data.get("videoMode", data.get("video_mode", "local"))),
            video_provider=str(data.get("videoProvider", data.get("video_provider", "comfy"))),
            video_model=str(data.get("videoModel", data.get("video_model", "auto"))),
            continuity_bible=str(data.get("continuityBible", data.get("continuity_bible", ""))).strip(),
            provider_fallback=bool(data.get("providerFallback", data.get("provider_fallback", False))),
            reference_strength=reference_strength,
            subject_anchor_strength=subject_anchor_strength,
            subject_anchor_asset=str(data.get("subjectAnchorAsset", data.get("subject_anchor_asset", "")) or ""),
            seam_blending=seam_blending,
            consistency_mode=consistency_mode,
            wan_writer=str(data.get("wanWriter", data.get("wan_writer", ""))),
            auto_retake=data.get("autoRetake", data.get("auto_retake", False)),
            smooth_playback=data.get("smoothPlayback", data.get("smooth_playback", False)),
            vision_model=str(data.get("visionModel", data.get("vision_model", ""))),
            brand_kit=data.get("brandKit", data.get("brand_kit", {})) if isinstance(data.get("brandKit", data.get("brand_kit", {})), dict) else {},
            asset_files=data.get("assetFiles", data.get("asset_files", {})) if isinstance(data.get("assetFiles", data.get("asset_files", {})), dict) else {},
            asset_provenance=data.get("assetProvenance", data.get("asset_provenance", [])) if isinstance(data.get("assetProvenance", data.get("asset_provenance", [])), list) else [],
        )
        # Local-only ComfyUI generation: legacy cloud values from older saved
        # productions open as ComfyUI with a warning instead of failing to load.
        if spec.image_provider in {"openai", ""}:
            print(f"Legacy image provider {spec.image_provider!r} is unavailable; using ComfyUI. Keyframes run on the local ComfyUI service only.", file=sys.stderr, flush=True)
            spec.image_provider = "comfy"
        if spec.video_provider in {"runway", ""}:
            print(f"Legacy video provider {spec.video_provider!r} is unavailable; using ComfyUI. Video runs on the local ComfyUI service only.", file=sys.stderr, flush=True)
            spec.video_provider = "comfy"
        spec.validate()
        return spec

    def validate(self) -> None:
        if not isinstance(self.smooth_playback, bool):
            raise ValueError("Smooth playback must be true or false.")
        if not isinstance(self.auto_retake, bool):
            raise ValueError("Automatic retakes must be true or false.")
        if not isinstance(self.autonomous, bool):
            raise ValueError("Autonomous mode must be true or false.")
        if len(self.creative_direction) > 1000:
            raise ValueError("Creative direction must be 1,000 characters or fewer.")
        if len(self.prompt) > 4000 or (not self.autonomous and len(self.prompt) < 3):
            raise ValueError("The creative brief must contain 3 to 4,000 characters, unless autonomous ideation is enabled.")
        if self.content_type not in CONTENT_TYPES:
            raise ValueError("Choose a supported content type.")
        if self.aspect_ratio not in ASPECTS:
            raise ValueError("Choose a supported aspect ratio.")
        if self.duration < 1:
            raise ValueError("Duration must be at least one whole second. There is no fixed duration ceiling; available disk space and provider budget still apply.")
        if self.style not in STYLES:
            raise ValueError("Choose a supported visual style.")
        if self.quality not in {"draft", "cinema"}:
            raise ValueError("Quality must be draft or cinema.")
        if len(self.audience) > 240:
            raise ValueError("Audience must be 240 characters or fewer.")
        if self.image_provider != "comfy":
            raise ValueError("Keyframes are generated locally with ComfyUI.")
        if self.video_mode not in {"local", "ai-video"}:
            raise ValueError("Choose local motion or AI video generation.")
        if self.video_provider != "comfy":
            raise ValueError("Video is generated locally with ComfyUI.")
        if self.video_model not in {"auto", "ltx2b", "ltx13b", "wan22", "ltx23", "ltx25"}:
            raise ValueError("Choose automatic, LTX Video 2B, LTX Video 13B, Wan 2.2 TI2V-5B, LTX-2.3 22B, or LTX-2.5 22B.")
        if len(self.continuity_bible) > 4000:
            raise ValueError("Continuity notes must be 4,000 characters or fewer.")
        if isinstance(self.reference_strength, bool) or not 0.0 <= self.reference_strength <= 1.0:
            raise ValueError("Reference strength must be a finite number from 0 to 1.")
        if isinstance(self.subject_anchor_strength, bool) or not 0.0 <= self.subject_anchor_strength <= 1.0:
            raise ValueError("Subject anchor strength must be a finite number from 0 to 1.")
        if self.subject_anchor_asset:
            selected = next((asset for asset in self.asset_provenance if asset.get("id") == self.subject_anchor_asset), None)
            if selected is None or self.subject_anchor_asset not in self.asset_files:
                raise ValueError("The subject anchor must be one of the production's selected assets.")
            if selected.get("kind") not in {"image", "footage"}:
                raise ValueError("The subject anchor must be a selected image or footage asset.")
        if not isinstance(self.seam_blending, bool):
            raise ValueError("Seam blending must be true or false.")
        if self.consistency_mode not in {"standard", "high"}:
            raise ValueError("Consistency mode must be standard or high.")

    @property
    def dimensions(self) -> tuple[int, int]:
        width, height = ASPECTS[self.aspect_ratio]
        if self.quality == "draft":
            return width * 2 // 3, height * 2 // 3
        return width, height

    @property
    def wan_movie(self) -> bool:
        return self.video_mode == "ai-video" and self.video_provider == "comfy" and self.video_model == "wan22"

    @property
    def scenes(self) -> list[str]:
        return [part.strip() for part in re.split(r"(?im)^\s*CUT\s*:\s*", self.prompt) if part.strip()] or [self.prompt]

    @property
    def shot_count(self) -> int:
        if self.wan_movie:
            return min(self.duration, max(len(self.scenes), (self.duration + 4) // 5))
        if self.video_mode == "ai-video" and self.video_provider == "comfy" and self.video_model == "ltx13b" and self.quality == "cinema":
            # The DirectML 13B cinema workflow is memory-bounded at one-second shots; larger
            # budgets can request longer contiguous takes via CONTENT_ENGINE_LTX13B_SHOT_SECONDS.
            try:
                seconds = int(os.environ.get("CONTENT_ENGINE_LTX13B_SHOT_SECONDS", "1"))
            except (TypeError, ValueError):
                seconds = 1
            seconds = max(1, min(5, seconds))
            return min(self.duration, max(1, (self.duration + seconds - 1) // seconds))
        if self.duration <= 12:
            planned = 4
        elif self.duration <= 20:
            planned = 5
        elif self.duration <= 30:
            planned = 6
        elif self.duration <= 45:
            planned = 7
        elif self.duration <= 60:
            planned = 8
        else:
            # Keep provider shots inside the 5/10-second generation model while
            # allowing the production itself to run for any practical duration.
            planned = (self.duration * 2 + 14) // 15
        return min(self.duration, planned)

    def as_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data.update({
            "creativeDirection": self.creative_direction,
            "contentType": self.content_type,
            "aspectRatio": self.aspect_ratio,
            "useAiImages": self.use_ai_images,
            "imageProvider": self.image_provider,
            "videoMode": self.video_mode,
            "videoProvider": self.video_provider,
            "videoModel": self.video_model,
            "wanWriter": self.wan_writer,
            "autoRetake": self.auto_retake,
            "smoothPlayback": self.smooth_playback,
            "visionModel": self.vision_model,
            "continuityBible": self.continuity_bible,
            "providerFallback": self.provider_fallback,
            "referenceStrength": self.reference_strength,
            "subjectAnchorStrength": self.subject_anchor_strength,
            "subjectAnchorAsset": self.subject_anchor_asset or None,
            "seamBlending": self.seam_blending,
            "consistencyMode": self.consistency_mode,
            "brandKit": self.brand_kit,
            "assetFiles": self.asset_files,
            "assetProvenance": self.asset_provenance,
            "width": self.dimensions[0],
            "height": self.dimensions[1],
            "fps": 24,
        })
        return data


SHOT_SIZES = {"wide establishing", "full", "medium", "close-up", "extreme close-up", "aerial"}
CAMERA_ANGLES = {"eye-level", "low-angle", "high-angle", "overhead top-down", "three-quarter front", "three-quarter rear"}
SUBJECT_PLACEMENTS = {"centered", "left third", "right third", "lower-right quadrant", "full-frame detail"}
SCREEN_DIRECTIONS = {"left-to-right", "right-to-left", "toward camera", "away from camera", "static / no travel"}
CONTINUITY_MODES = {"previous-and-anchor", "previous-only", "anchor-only", "text-only"}


@dataclass
class Shot:
    number: int
    duration: float
    headline: str
    supporting_text: str
    voiceover: str
    visual_prompt: str
    camera: str
    motion: str
    transition: str
    palette: list[str] = field(default_factory=list)
    reference_asset: str = ""
    seed: int = 1
    shot_size: str = "wide establishing"
    camera_angle: str = "eye-level"
    subject_placement: str = "centered"
    screen_direction: str = "left-to-right"
    continuity_mode: str = "previous-and-anchor"

    def camera_direction(self) -> str:
        return (
            f"CAMERA CONTRACT — REQUIRED: {self.shot_size} shot; {self.camera_angle} view; "
            f"subject placed {self.subject_placement}; camera movement: {self.camera}; "
            f"subject/action motion: {self.motion}; screen direction: {self.screen_direction}. "
            "Preserve this framing, viewing direction, placement and travel direction for the entire shot. "
            "Do not substitute a frontal view, a different camera height, or a centered composition when another arrangement is specified."
        )

    def generation_prompt(self, continuity_bible: str = "") -> str:
        return (
            f"{self.visual_prompt}\n{self.camera_direction()}\n"
            "CONTINUITY CONTRACT: Maintain identical subjects, wardrobe, products, lighting and production design across the film. "
            "Preserve subject anatomy, object geometry, and fine structural details through time with one coherent instance of each subject, "
            f"natural continuous motion, and no duplicated or morphing structures. {continuity_bible}"
        )

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


AGENTS = [
    {"id": "showrunner", "name": "Showrunner", "role": "Concept, audience and creative strategy"},
    {"id": "screenwriter", "name": "Screenwriter", "role": "Narrative, script and post copy"},
    {"id": "visual-director", "name": "Visual Director", "role": "Shot design, cinematography and motion"},
    {"id": "sound-designer", "name": "Sound Designer", "role": "Score, sonic identity and mix direction"},
    {"id": "executive-producer", "name": "Executive Producer", "role": "Quality control and delivery package"},
]
