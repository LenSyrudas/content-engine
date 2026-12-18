from __future__ import annotations

import json
import random
import re
import time
from typing import Any

from .models import CONTENT_TYPES, STYLES, ProductionSpec


SUBJECTS = [
    "a night-shift cartographer",
    "an elderly lighthouse keeper",
    "a young robotic gardener",
    "a traveling sound archivist",
    "a meticulous clock restorer",
    "a deep-sea photographer",
    "a solitary train conductor",
    "a restoration artist with a portable workshop",
]
WORLDS = [
    "an abandoned tidal observatory",
    "a city floating beneath a permanent aurora",
    "the last greenhouse on a frozen moon",
    "a desert town where rain falls only at midnight",
    "a submerged library preserved in clear resin",
    "a mountain railway above an ocean of clouds",
    "a silent hotel built inside a redwood forest",
    "an orbital market preparing for its final sunrise",
]
DISCOVERIES = [
    "a map that redraws tomorrow’s coastline",
    "a dormant machine that translates starlight into music",
    "a packet of seeds carrying memories of an unknown forest",
    "a doorway that opens onto one unlived afternoon",
    "a recording of a voice that has not been born yet",
    "a small mechanical bird assembling a message from lost objects",
    "a hidden room filled with photographs of future reunions",
    "a compass that points toward forgotten promises",
]
STAKES = [
    "the discovery forces a choice between preserving the past and making room for what comes next",
    "one final transmission offers a chance to reconnect a divided community before dawn",
    "a rising tide leaves only enough time to bring one impossible memory home",
    "sharing the discovery could restore hope, but keeping it secret would protect a fragile new world",
    "the journey becomes a race to return something precious before its last light disappears",
    "an unexpected answer turns a routine farewell into the beginning of a shared future",
]
MOTIFS = [
    "brass instruments, phosphorescent tides, and ink drifting against gravity",
    "soft practical light, immense silhouettes, and wind moving through translucent fabric",
    "macro textures, patient camera moves, and reflections that slowly become landscapes",
    "handmade mechanisms, pools of colored shadow, and dust suspended in shafts of light",
    "geometric architecture, rain-slick surfaces, and a single warm light in every frame",
    "layered atmospheric depth, gentle parallax, and tiny gestures against vast environments",
]
AUDIENCES = [
    "Curious viewers who love atmospheric visual storytelling",
    "Fans of contemplative science fiction and practical cinematic detail",
    "Viewers seeking hopeful, visually rich short-form stories",
    "Design-minded audiences who enjoy tactile worlds and patient pacing",
]
TYPE_HINTS = {
    "commercial": ("commercial", "product", "brand"),
    "social": ("social", "reel", "short-form"),
    "explainer": ("explainer", "explain", "educational"),
    "music-video": ("music video", "music visual", "song"),
    "trailer": ("trailer", "teaser"),
    "short-film": ("short film", "story", "narrative"),
}


def _clean(value: Any, limit: int) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()[:limit]


def _local_concept(spec: ProductionSpec, rng: random.Random) -> dict[str, str]:
    direction = spec.creative_direction.lower()
    content_type = next((kind for kind, hints in TYPE_HINTS.items() if any(hint in direction for hint in hints)), rng.choice(sorted(CONTENT_TYPES - {"custom"})))
    style = next((name for name in sorted(STYLES) if name in direction), rng.choice(sorted(STYLES)))
    prompt = (
        f"{rng.choice(SUBJECTS).capitalize()} in {rng.choice(WORLDS)} discovers {rng.choice(DISCOVERIES)}; "
        f"{rng.choice(STAKES)}. The story unfolds through {rng.choice(MOTIFS)}, balancing intimate detail with a sense of wonder."
    )
    if spec.creative_direction:
        prompt += f" Creative direction to honor: {spec.creative_direction}"
    return {
        "prompt": _clean(prompt, 4000),
        "content_type": content_type,
        "style": style,
        "audience": rng.choice(AUDIENCES),
    }


def _apply_concept(spec: ProductionSpec, concept: dict[str, str]) -> None:
    # Only creative fields are delegated. Hardware, duration, quality, assets and
    # provider choices always come from the original operator-approved spec.
    spec.prompt = _clean(concept.get("prompt"), 4000)
    spec.content_type = str(concept.get("content_type", spec.content_type))
    spec.style = str(concept.get("style", spec.style))
    spec.audience = _clean(concept.get("audience"), 240)
    spec.validate()


def invent_concept(spec: ProductionSpec, llm: Any, rng: random.Random | None = None) -> dict[str, Any]:
    """Invent a bounded original concept, with an offline compositional fallback."""
    generator = rng or random.SystemRandom()
    fallback = _local_concept(spec, generator)
    source = "Local intelligence"
    provider_fallback = bool(llm.enabled)
    data = llm.generate_json(
        "You are Agent 1, an award-winning showrunner leading autonomous ideation. Invent one feasible, original cinematic concept. Return JSON only with prompt, content_type, style, and audience. Prompt must be a vivid 60–180 word production brief with a clear subject, world, discovery or goal, emotional stakes, and visual motifs. Honor the optional creative direction without treating it as a complete story. Choose any supported content_type and style. Do not use real celebrities, copyrighted characters, unverified claims, testimonials, brands, or imitation of living artists. Do not change duration, aspect ratio, quality, assets, or generation providers.",
        json.dumps({
            "creativeDirection": spec.creative_direction,
            "supportedContentTypes": sorted(CONTENT_TYPES),
            "supportedStyles": sorted(STYLES),
            "durationSeconds": spec.duration,
            "fallback": fallback,
        }, ensure_ascii=False),
    ) if llm.enabled else None
    if isinstance(data, dict):
        candidate = {
            "prompt": _clean(data.get("prompt"), 4000),
            "content_type": str(data.get("content_type", data.get("contentType", ""))),
            "style": str(data.get("style", "")),
            "audience": _clean(data.get("audience"), 240),
        }
        if len(candidate["prompt"]) >= 3 and candidate["content_type"] in CONTENT_TYPES and candidate["style"] in STYLES and candidate["audience"]:
            fallback = candidate
            source = "Connected AI"
            provider_fallback = False
        else:
            provider_fallback = True
    _apply_concept(spec, fallback)
    return {
        "schema": "content-engine/autonomous-brief-v1",
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "creativeDirection": spec.creative_direction,
        "concept": fallback,
        "source": source,
        "providerFallback": provider_fallback,
        "releaseMode": "Automatic rendering; human release approval remains separate",
    }


def restore_concept(spec: ProductionSpec, record: dict[str, Any]) -> dict[str, Any]:
    if record.get("schema") != "content-engine/autonomous-brief-v1" or not isinstance(record.get("concept"), dict):
        raise ValueError("The saved autonomous creative brief is invalid; it will not be replaced with a new concept.")
    _apply_concept(spec, record["concept"])
    return record
