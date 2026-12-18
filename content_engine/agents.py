from __future__ import annotations

import hashlib
import json
import re
from typing import Any, Callable

from .llm import LLMClient

from .models import ProductionSpec, Shot
from . import wan_story


PALETTES = {
    "cinematic": ["#071018", "#D8A85C", "#8FC7D5"],
    "noir": ["#050607", "#D7DBDF", "#657786"],
    "documentary": ["#17201C", "#D7C6A1", "#7A9B83"],
    "futuristic": ["#080B20", "#75F0E0", "#A779FF"],
    "dreamlike": ["#22152D", "#F0B8D0", "#A9C9FF"],
    "minimal": ["#111214", "#F2EEE6", "#A7A29A"],
    "vibrant": ["#17102A", "#FFCE67", "#FF6F91"],
}

TYPE_LABELS = {
    "short-film": "A SHORT FILM",
    "commercial": "A BRAND FILM",
    "social": "A SOCIAL STORY",
    "explainer": "AN EXPLAINER",
    "music-video": "A MUSIC FILM",
    "trailer": "A TRAILER",
    "custom": "AN ORIGINAL PRODUCTION",
}


def _clean(value: Any, fallback: str = "", limit: int = 500) -> str:
    text = re.sub(r"\s+", " ", str(value or "")).strip()
    return (text or fallback)[:limit]


def _fields(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _story_text(value: Any) -> str:
    if isinstance(value, dict):
        value = list(value.values())
    if isinstance(value, list):
        return " ".join(_story_text(item) for item in value)
    return str(value or "")


def _title_from_prompt(prompt: str) -> str:
    cleaned = re.sub(r"^(?:create|make|generate|produce|build)\s+(?:an?|the)?\s*", "", prompt.strip(), flags=re.I)
    cleaned = re.sub(r"\b(?:short film|video|commercial|content|ad|advertisement|trailer|reel|for instagram|for youtube)\b", "", cleaned, flags=re.I)
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .,:;-")
    words = cleaned.split()[:7]
    if not words:
        return "Beyond the Frame"
    title = " ".join(words)
    return title[:1].upper() + title[1:]


def _sentences(prompt: str) -> list[str]:
    text = re.sub(r"\s+", " ", prompt).strip()
    parts = [part.strip(" .") for part in re.split(r"(?<=[.!?])\s+|\s+[;|]\s+", text) if part.strip(" .")]
    return parts or [text]


# Long-form films plan in bounded writer requests. Each request covers one chunk of shots
# and carries the story, preceding camera choices and a phase label so a 3-10 minute film
# reads as one screenplay instead of a looped template.
LONG_FORM_CHUNK = 8

# (phase, narration, on-screen text) per story phase for arc-shaped long-form scripting.
_ARC_PHASES = [
    ("Opening image", "The story opens on {subject}.", "{title}"),
    ("Theme", "Something in {subject} asks to be seen.", "Look closer"),
    ("Setup", "The world around {subject} takes shape.", "The world takes shape"),
    ("Catalyst", "Then {subject} begins to change.", "Everything shifts"),
    ("Debate", "The way ahead is no longer certain.", "The way forward"),
    ("Break into two", "A decision turns {subject} in a new direction.", "A new direction"),
    ("Midpoint", "At the heart of it, {subject} reaches a turning point.", "The turning point"),
    ("Complications", "New pressure gathers around {subject}.", "The stakes rise"),
    ("All is lost", "The ground gives way beneath {subject}.", "The lowest point"),
    ("Break into three", "One clear thread returns, and {subject} moves again.", "A way through"),
    ("Finale", "What began in quiet now resolves in full view of {subject}.", "The resolution"),
    ("End frame", "{title}", "{title}"),
]


def _subject_phrase(prompt: str) -> str:
    """Leading noun phrase of a prompt (a lighthouse keeper, a woman) so fallback narration can
    refer to the subject in a complete sentence without repeating the whole prompt verbatim."""
    words = _clean(prompt, limit=180).rstrip(".").split()
    kept: list[str] = []
    for word in words[:8]:
        bare = word.strip(".,;:!?").lower()
        if kept and re.fullmatch(r"[a-z]+(?:s|ed|ing)", bare) and bare not in {"series", "waves", "lights", "stairs"}:
            break
        kept.append(word)
        if len(kept) >= 4:
            break
    return (" ".join(kept) or " ".join(words[:3]) or "the story").strip(" .,:;-")[:60]


def _arc_beats(production_spec: ProductionSpec, brief: dict[str, Any], count: int) -> list[dict[str, str]]:
    """Deterministic, subject-aware arc beats: progression-aware rather than eight fixed slogans."""
    subject = _subject_phrase(production_spec.prompt)
    subject = subject[:1].lower() + subject[1:]
    title = brief.get("title", "The Story")
    support = [phase for phase in _ARC_PHASES[1:-1]]
    beats: list[dict[str, str]] = []
    for index in range(count):
        if index == 0:
            label, narration, text = _ARC_PHASES[0]
        elif index == count - 1:
            label, narration, text = _ARC_PHASES[-1]
        else:
            # Spread interior beats through rising, turning and falling phases deterministically.
            position = (index - 1) / max(1, count - 2)
            label, narration, text = support[min(len(support) - 1, int(position * len(support)))]
            if index % 2:
                label = f"{label} · perspective"
                text = _clean(text, limit=40)
        beats.append({
            "beat": label,
            "narration": narration.format(subject=subject, title=title),
            "on_screen_text": text.format(title=title),
        })
    return beats


class Agent:
    def __init__(self, llm: LLMClient) -> None:
        self.llm = llm

    def _generate(self, system: str, payload: dict[str, Any]) -> tuple[dict[str, Any] | None, str]:
        result = self.llm.generate_json(system, json.dumps(payload, ensure_ascii=False))
        return result, "Connected AI" if result else "Local intelligence"


class Showrunner(Agent):
    """Agent 1: invents or refines the request into a producible creative brief."""

    def prepare(self, spec: ProductionSpec) -> dict[str, Any]:
        from .autonomous import invent_concept

        return invent_concept(spec, self.llm)

    def run(self, spec: ProductionSpec) -> tuple[dict[str, Any], str]:
        prompt_title = _title_from_prompt(spec.prompt)
        fallback = {
            "title": prompt_title[:80],
            "format_label": TYPE_LABELS[spec.content_type],
            "logline": f"{_clean(spec.prompt, limit=220)} — told through a {spec.style} visual language for {spec.audience}.",
            "creative_thesis": "Open with intrigue, build a clear emotional progression, and resolve on one memorable idea.",
            "audience": spec.audience,
            "keywords": list(dict.fromkeys(re.findall(r"[a-zA-Z][a-zA-Z'-]{3,}", spec.prompt.lower())))[:8],
        }
        if spec.wan_movie and spec.wan_writer:
            source = f"Local Ollama · {spec.wan_writer}"
            data = self.llm.generate_json(
                "You are the showrunner for an original cinematic short. Return JSON only with title, logline, "
                "creative_thesis, audience, keywords (list of words), story (one concise paragraph with setup, turning point "
                "and resolution grounded in visible actions), identity (a string of stable character traits and wardrobe), "
                "and geography (a string of fixed landmarks, light and positions). Honor the exact premise, duration and cuts. "
                "Avoid extra characters, unrequested props, duplicated events and unfilmable abstractions.",
                json.dumps({"prompt": spec.prompt, "duration": spec.duration, "style": spec.style,
                            "continuity": spec.continuity_bible, "audience": spec.audience}),
            )
            fallback.update({key: _clean(_story_text(data.get(key)), limit=limit)
                             for key, limit in (("story", 1500), ("identity", 350), ("geography", 350))})
        else:
            data, source = self._generate(
                "You are Agent 1, an award-winning showrunner. Return JSON only with title, logline, creative_thesis, audience, and keywords (up to 8 strings). Turn the user brief into a feasible original production. Never invent real-world claims, testimonials, or sources. Title must be concise and memorable.",
                {"spec": spec.as_dict(), "fallback": fallback},
            )
        if data:
            fallback.update({
                "title": _clean(data.get("title"), fallback["title"], 80),
                "logline": _clean(data.get("logline"), fallback["logline"], 400),
                "creative_thesis": _clean(data.get("creative_thesis"), fallback["creative_thesis"], 500),
                "audience": _clean(data.get("audience"), fallback["audience"], 240),
                "keywords": [str(item)[:40] for item in (data.get("keywords") or []) if str(item).strip()][:8] or fallback["keywords"],
            })
        return fallback, source


class Screenwriter(Agent):
    """Agent 2: writes the dramatic beats, narration and channel-ready copy."""

    def run(self, spec: ProductionSpec, brief: dict[str, Any]) -> tuple[dict[str, Any], str]:
        subject = _clean(spec.prompt, limit=180).rstrip(".")
        if spec.wan_movie:
            return {"beats": wan_story.story_beats(spec), "caption": brief["logline"], "cta": "",
                    "story": brief.get("story", ""), "identity": brief.get("identity", ""), "geography": brief.get("geography", ""),
                    "hashtags": ["#ShortFilm", "#CinematicStory"]}, "Local sequence planner"
        subject = subject[:1].lower() + subject[1:]
        title = brief["title"]
        beat_templates = [
            {"beat": "Cold open", "narration": f"Some stories begin before a single word is spoken.", "on_screen_text": title},
            {"beat": "Ignition", "narration": f"This is where {subject} takes shape.", "on_screen_text": "It starts with a vision."},
            {"beat": "Immersion", "narration": "Every detail moves the story forward. Every frame earns your attention.", "on_screen_text": "Every detail matters."},
            {"beat": "Turn", "narration": "Then the familiar gives way to something unexpected.", "on_screen_text": "See it differently."},
            {"beat": "Resolution", "narration": f"Now, make the next scene yours.", "on_screen_text": "Your next scene starts here."},
            {"beat": "Afterimage", "narration": "Stay curious. Keep creating.", "on_screen_text": "Stay with the story."},
            {"beat": "Finale", "narration": "One idea. Infinite possibilities.", "on_screen_text": "Make it unforgettable."},
            {"beat": "End frame", "narration": title, "on_screen_text": title},
        ]
        if spec.shot_count <= len(beat_templates):
            beats = beat_templates[:spec.shot_count]
        else:
            beats = [beat_templates[0]]
            for index in range(1, spec.shot_count - 1):
                template = beat_templates[1 + (index - 1) % 6]
                beats.append({**template, "beat": f"{template['beat']} · Chapter {index + 1}"})
            beats.append(beat_templates[-1])
        fallback = {
            "beats": _arc_beats(spec, brief, spec.shot_count) if spec.shot_count > 16 else beats,
            "caption": f"{title}\n\n{_clean(brief['logline'], limit=500)}\n\nCreated as an original {spec.style} {spec.content_type.replace('-', ' ')}.",
            "cta": "Watch. Feel. Share the story.",
            "hashtags": ["#OriginalFilm", "#CinematicStory", "#VisualStorytelling"],
        }
        if spec.shot_count > 16:
            long_form_beats, connected = self._long_form_beats(spec, brief, fallback["beats"])
            return {**fallback, "beats": long_form_beats}, "Connected AI · long-form planning" if connected else "Local long-form planner"
        data, source = self._generate(
            "You are Agent 2, an elite screenwriter and social copywriter. Return JSON only with beats, caption, cta, hashtags. beats must contain exactly the requested shot count; each beat needs beat, narration (one or two concise spoken sentences), and on_screen_text (maximum 8 words). Build tension and resolution. Do not make factual claims unless supplied in the brief. Caption should be publication-ready, not a description of this JSON task.",
            {"spec": spec.as_dict(), "brief": brief, "shot_count": spec.shot_count, "fallback": fallback},
        )
        if data and isinstance(data.get("beats"), list) and len(data["beats"]) >= spec.shot_count:
            fallback["beats"] = [
                {
                    "beat": _clean(_fields(item).get("beat"), fallback["beats"][index]["beat"], 60),
                    "narration": _clean(_fields(item).get("narration"), fallback["beats"][index]["narration"], 500),
                    "on_screen_text": _clean(_fields(item).get("on_screen_text"), fallback["beats"][index]["on_screen_text"], 90),
                }
                for index, item in enumerate(data["beats"][:spec.shot_count])
            ]
            fallback["caption"] = _clean(data.get("caption"), fallback["caption"], 2200)
            fallback["cta"] = _clean(data.get("cta"), fallback["cta"], 180)
            tags = data.get("hashtags", fallback["hashtags"])
            if isinstance(tags, list):
                clean_tags = [re.sub(r"[^\w]", "", str(tag).replace("#", "")) for tag in tags]
                fallback["hashtags"] = [f"#{tag}" for tag in clean_tags if tag][:6] or fallback["hashtags"]
        return fallback, source

    def _long_form_beats(self, spec: ProductionSpec, brief: dict[str, Any], fallback_beats: list[dict[str, str]]) -> tuple[list[dict[str, str]], bool]:
        """Write long films as bounded writer requests (one chunk of beats each), carrying the
        story so far forward instead of looping one fixed template through the whole runtime."""
        beats = [dict(beat) for beat in fallback_beats]
        connected = False
        for start in range(0, spec.shot_count, LONG_FORM_CHUNK):
            end = min(spec.shot_count, start + LONG_FORM_CHUNK)
            story_so_far = " ".join(beat["narration"] for beat in beats[:start])[-1600:]
            data, _ = self._generate(
                "You are Agent 2, an elite screenwriter and social copywriter. Return JSON only with beats: "
                "exactly the requested number of beats, in order, continuing an existing story. Each beat needs "
                "beat, narration (one or two concise spoken sentences that can be spoken in a few seconds), and "
                "on_screen_text (maximum 8 words). Keep one subject and one narrative thread across the whole "
                "request. Do not make factual claims unless supplied in the brief.",
                {
                    "spec": spec.as_dict(), "brief": brief,
                    "start_shot": start + 1, "beat_count": end - start,
                    "narrative_phases": [beat["beat"] for beat in beats[start:end]],
                    "story_so_far": story_so_far, "fallback_beats": beats[start:end],
                },
            )
            items = data.get("beats") if data else None
            if not isinstance(items, list) or len(items) < end - start:
                continue
            for offset in range(end - start):
                index = start + offset
                item = _fields(items[offset])
                beats[index] = {
                    "beat": _clean(item.get("beat"), beats[index]["beat"], 60),
                    "narration": _clean(item.get("narration"), beats[index]["narration"], 500),
                    "on_screen_text": _clean(item.get("on_screen_text"), beats[index]["on_screen_text"], 90),
                }
            connected = True
        return beats, connected


class VisualDirector(Agent):
    """Agent 3: creates a shot-by-shot cinematography and motion plan."""

    def run(self, spec: ProductionSpec, brief: dict[str, Any], script: dict[str, Any]) -> tuple[list[Shot], str]:
        if spec.wan_movie:
            return wan_story.direct(spec, script, PALETTES[spec.style], self.llm)
        durations = [spec.duration // spec.shot_count] * spec.shot_count
        for index in range(spec.duration % spec.shot_count):
            durations[index] += 1
        cameras = _CAMERAS
        motions = _MOTIONS
        transitions = _TRANSITIONS
        shot_sizes = _SHOT_SIZES
        angles = _ANGLES
        placements = _PLACEMENTS
        palette = PALETTES[spec.style]
        shots = []
        for index, beat in enumerate(script["beats"]):
            shots.append(Shot(
                number=index + 1,
                duration=float(durations[index]),
                headline=beat["on_screen_text"],
                supporting_text=brief["format_label"] if index == 0 else beat["beat"].upper(),
                voiceover=beat["narration"],
                visual_prompt=f"An original {spec.style} frame inspired by: {spec.prompt.rstrip('.')}. Beat: {beat['beat']}. {motions[index % len(motions)]}. Volumetric light, layered depth, premium color grade, no text, no logos, no watermark.",
                camera=cameras[index % len(cameras)],
                motion=motions[index % len(motions)],
                transition=transitions[index % len(transitions)],
                palette=palette,
                seed=index + 1,
                shot_size=shot_sizes[index % len(shot_sizes)],
                camera_angle=angles[index % len(angles)],
                subject_placement=placements[index % len(placements)],
                screen_direction="left-to-right",
                continuity_mode="previous-and-anchor",
            ))
        if spec.shot_count > 16:
            _spread_long_form_design(spec, shots)
            directed, connected = self._long_form_direct(spec, brief, shots)
            return directed, "Connected AI · long-form planning" if connected else "Local long-form planner"
        data, source = self._generate(
            "You are Agent 3, a visionary director of photography. Return JSON only with shots, exactly matching the supplied number and durations. Each shot needs visual_prompt (detailed image-generation prompt with no typography), camera, motion, transition, shot_size, camera_angle, subject_placement, screen_direction. Use only the supplied enum values for those four structured fields. Maintain subject identity and screen direction, vary composition deliberately, and make every shot feasible and original. Do not request copyrighted characters, real celebrity likenesses, text, logos, or watermarks.",
            {"spec": spec.as_dict(), "brief": brief, "shots": [shot.as_dict() for shot in shots]},
        )
        if data and isinstance(data.get("shots"), list) and len(data["shots"]) >= spec.shot_count:
            from .models import CAMERA_ANGLES, SCREEN_DIRECTIONS, SHOT_SIZES, SUBJECT_PLACEMENTS
            allowed = {"shot_size": SHOT_SIZES, "camera_angle": CAMERA_ANGLES, "subject_placement": SUBJECT_PLACEMENTS, "screen_direction": SCREEN_DIRECTIONS}
            for index, item in enumerate(data["shots"][:spec.shot_count]):
                shots[index].visual_prompt = _clean(_fields(item).get("visual_prompt"), shots[index].visual_prompt, 1200)
                shots[index].camera = _clean(_fields(item).get("camera"), shots[index].camera, 120)
                shots[index].motion = _clean(_fields(item).get("motion"), shots[index].motion, 180)
                shots[index].transition = _clean(_fields(item).get("transition"), shots[index].transition, 100)
                for field_name, choices in allowed.items():
                    value = str(_fields(item).get(field_name, ""))
                    if value in choices:
                        setattr(shots[index], field_name, value)
        return shots, source

    def _long_form_direct(self, spec: ProductionSpec, brief: dict[str, Any], shots: list[Shot]) -> tuple[list[Shot], bool]:
        """Design long films in bounded direction requests (one chunk of shots each), carrying the
        previous shot's camera and travel choices forward instead of looping one fixed motif."""
        from .models import CAMERA_ANGLES, SCREEN_DIRECTIONS, SHOT_SIZES, SUBJECT_PLACEMENTS
        allowed = {"shot_size": SHOT_SIZES, "camera_angle": CAMERA_ANGLES, "subject_placement": SUBJECT_PLACEMENTS, "screen_direction": SCREEN_DIRECTIONS}
        connected = False
        for start in range(0, len(shots), LONG_FORM_CHUNK):
            chunk = shots[start:start + LONG_FORM_CHUNK]
            previous = shots[start - 1] if start else None
            carry = "" if previous is None else (
                f"Continue from shot {previous.number}: {previous.camera} camera, {previous.motion}, "
                f"screen direction {previous.screen_direction}, subject placement {previous.subject_placement}."
            )
            data, _ = self._generate(
                "You are Agent 3, a visionary director of photography. Return JSON only with shots: exactly the "
                "requested number of shot revisions, in order, continuing an existing storyboard. Each shot needs "
                "visual_prompt (detailed image-generation prompt with no typography), camera, motion, transition, "
                "shot_size, camera_angle, subject_placement, screen_direction. Use only the supplied enum values "
                "for those four structured fields. Vary composition deliberately, keep the subject identity, and "
                "keep travel direction consistent inside this group unless the shot is an intentional new "
                "composition. Do not request copyrighted characters, real celebrity likenesses, text, logos, or "
                "watermarks.",
                {"spec": spec.as_dict(), "brief": brief, "carry_forward": carry,
                 "shots": [shot.as_dict() for shot in chunk]},
            )
            items = data.get("shots") if data else None
            if not isinstance(items, list) or len(items) < len(chunk):
                continue
            for shot, item in zip(chunk, items):
                fields = _fields(item)
                shot.visual_prompt = _clean(fields.get("visual_prompt"), shot.visual_prompt, 1200)
                shot.camera = _clean(fields.get("camera"), shot.camera, 120)
                shot.motion = _clean(fields.get("motion"), shot.motion, 180)
                shot.transition = _clean(fields.get("transition"), shot.transition, 100)
                for field_name, choices in allowed.items():
                    value = str(fields.get(field_name, ""))
                    if value in choices:
                        setattr(shot, field_name, value)
            connected = True
        return shots, connected


_CAMERAS = ["Slow push-in · 50mm", "Lateral drift · 35mm", "Low-angle rise · 40mm", "High drone reveal · 24mm", "Intimate locked frame · 85mm", "Orbital move · 35mm", "Rack focus · 50mm", "Locked hero frame · 40mm"]
_MOTIONS = ["Emerging from shadow", "Layers moving at different depths", "Light sweeping across the frame", "A deliberate change in scale", "Particles suspended in motion", "A controlled kinetic build", "A final surge of movement", "Motion settling into stillness"]
_TRANSITIONS = ["Fade through black", "Light-match cut", "Atmospheric dissolve", "Graphic match cut", "Gentle dissolve", "Impact cut", "Luminous dissolve", "Fade to end frame"]
_SHOT_SIZES = ["wide establishing", "medium", "close-up", "aerial", "extreme close-up", "full", "medium", "wide establishing"]
_ANGLES = ["eye-level", "eye-level", "low-angle", "high-angle", "eye-level", "three-quarter rear", "eye-level", "three-quarter front"]
_PLACEMENTS = ["left third", "right third", "centered", "lower-right quadrant", "full-frame detail", "left third", "right third", "centered"]


def _spread_long_form_design(production_spec: ProductionSpec, shots: list[Shot]) -> None:
    """Break the strict eight-shot motif for long films: rotate the composition pools per chunk
    so a 120-shot film is not the same rigid pattern fifteen times, while travel direction stays
    coherent inside a chunk (continuous action) and alternates at cuts."""
    for shot in shots:
        index = shot.number - 1
        chunk = index // LONG_FORM_CHUNK
        offset = int(hashlib.sha256(f"{production_spec.prompt}|{chunk}".encode("utf-8")).hexdigest()[:6], 16)
        shot.camera = _CAMERAS[(index + offset) % len(_CAMERAS)]
        shot.motion = _MOTIONS[(index + offset) % len(_MOTIONS)]
        shot.transition = _TRANSITIONS[(index + offset) % len(_TRANSITIONS)]
        shot.shot_size = _SHOT_SIZES[(index + offset) % len(_SHOT_SIZES)]
        shot.camera_angle = _ANGLES[(index + offset) % len(_ANGLES)]
        shot.subject_placement = _PLACEMENTS[(index + offset) % len(_PLACEMENTS)]
        shot.screen_direction = "left-to-right" if chunk % 2 == 0 else "right-to-left"


class SoundDesigner(Agent):
    """Agent 4: designs an original score and a practical mix blueprint."""

    def run(self, spec: ProductionSpec, brief: dict[str, Any], shots: list[Shot]) -> tuple[dict[str, Any], str]:
        seed = int(hashlib.sha256(spec.prompt.encode("utf-8")).hexdigest()[:8], 16)
        roots = [43.65, 49.00, 55.00, 58.27, 65.41]
        root = roots[seed % len(roots)]
        cues = []
        at = 0.0
        for shot in shots:
            cue = "Tonal swell" if shot.number == 1 else "Soft cinematic impact and atmospheric whoosh"
            if spec.wan_movie and shot.continuity_mode == "previous-only":
                cue = "Continue the score without a transition accent"
            cues.append({"shot": shot.number, "at_seconds": round(at, 2), "sound": cue})
            at += shot.duration
        fallback = {
            "title": f"{brief['title']} — Original ambient score",
            "brief": f"A {spec.style} electronic-orchestral bed with a slow harmonic opening, tactile transitions, and a restrained final lift.",
            "root_hz": root,
            "bpm": 72 + seed % 25,
            "mix": "Wide ambient score, controlled sub-bass, soft transient accents, −16 LUFS delivery target.",
            "cues": cues,
        }
        if spec.shot_count > 16:
            return fallback, "Local long-form planner"
        data, source = self._generate(
            "You are Agent 4, a film sound designer. Return JSON only with title, brief, bpm, mix, and cues. Design an original score with no imitation of living artists or existing songs. cues must align to supplied shots with shot, at_seconds, sound. Do not change root_hz; it drives the local synthesizer.",
            {"spec": spec.as_dict(), "brief": brief, "shots": [shot.as_dict() for shot in shots], "fallback": fallback},
        )
        if data:
            fallback["title"] = _clean(data.get("title"), fallback["title"], 160)
            fallback["brief"] = _clean(data.get("brief"), fallback["brief"], 500)
            try:
                fallback["bpm"] = max(50, min(160, int(data.get("bpm", fallback["bpm"]))))
            except (TypeError, ValueError):
                pass
            fallback["mix"] = _clean(data.get("mix"), fallback["mix"], 400)
            if isinstance(data.get("cues"), list) and len(data["cues"]) == len(shots):
                fallback["cues"] = [{"shot": shots[index].number, "at_seconds": round(sum(item.duration for item in shots[:index]), 2), "sound": _clean(_fields(item).get("sound"), fallback["cues"][index]["sound"], 180)} for index, item in enumerate(data["cues"])]
        return fallback, source


class ExecutiveProducer(Agent):
    """Agent 5: checks completeness and prepares the final delivery contract."""

    def run(self, spec: ProductionSpec, brief: dict[str, Any], script: dict[str, Any], shots: list[Shot], sound: dict[str, Any]) -> tuple[dict[str, Any], str]:
        checks = [
            {"check": "Narrative arc", "passed": len(shots) == spec.shot_count and bool(script["caption"])},
            {"check": "Shot coverage", "passed": all(shot.visual_prompt and shot.headline for shot in shots)},
            {"check": "Timing", "passed": abs(sum(shot.duration for shot in shots) - spec.duration) < 0.01},
            {"check": "Sound design", "passed": len(sound["cues"]) == len(shots)},
            {"check": "Delivery", "passed": spec.dimensions[0] > 0 and spec.dimensions[1] > 0},
        ]
        fallback = {
            "approved": all(check["passed"] for check in checks),
            "checks": checks,
            "producer_note": "Approved for mastering: a complete narrative, shot-by-shot visual plan, synchronized original score, and platform-ready post copy.",
            "deliverables": ["H.264 master MP4", "Poster frame", "Production JSON", "SRT captions", "Post copy", "Original PCM score"],
        }
        if spec.shot_count > 16:
            return fallback, "Local long-form quality checks"
        data, source = self._generate(
            "You are Agent 5, an exacting executive producer. Return JSON only with approved, producer_note, and deliverables. Review the actual package for narrative coherence and production readiness. Do not claim a human reviewed it and do not alter the objective checks.",
            {"spec": spec.as_dict(), "brief": brief, "script": script, "shots": [shot.as_dict() for shot in shots], "sound": sound, "checks": checks},
        )
        if data:
            fallback["approved"] = bool(data.get("approved", fallback["approved"])) and all(check["passed"] for check in checks)
            fallback["producer_note"] = _clean(data.get("producer_note"), fallback["producer_note"], 500)
            if isinstance(data.get("deliverables"), list):
                fallback["deliverables"] = [str(item)[:100] for item in data["deliverables"] if str(item).strip()][:10] or fallback["deliverables"]
        return fallback, source
