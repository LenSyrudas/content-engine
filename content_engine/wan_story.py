"""Turn a prompt into linked, time-ordered Wan shots rather than independent trailers."""
from __future__ import annotations

import hashlib
import json
import re
from functools import partial

from .models import ProductionSpec, Shot


def _storyboard_format(count: int) -> dict:
    fields = {key: {"type": "string"} for key in ("visual_prompt", "motion", "end_state", "camera", "narration")}
    fields["cut"] = {"type": "boolean"}
    return {
        "type": "object",
        "properties": {
            "identity": {"type": "string"},
            "shots": {"type": "array", "minItems": count, "maxItems": count,
                      "items": {"type": "object", "properties": fields, "required": list(fields)}},
        },
        "required": ["identity", "shots"],
    }


def _clauses(text: str) -> list[str]:
    parts = [part.strip(" ,.") for part in re.split(
        r"(?<=[.!?])\s+|[;\n]+|(?:,\s*|\s+)(?:and\s+)?then\s+", text, flags=re.I
    ) if part.strip(" ,.")]
    return parts or [text]


def _sections(parts: list[str], count: int) -> list[str]:
    """Keep every clause in order, spreading explicitly timed actions over the scene."""
    sections = [""] * count
    for index, part in enumerate(parts):
        slot = round(index * (count - 1) / max(1, len(parts) - 1))
        sections[slot] = ". ".join(filter(None, (sections[slot], part)))
    return sections


def story_beats(spec: ProductionSpec) -> list[dict]:
    scenes = spec.scenes
    count = spec.shot_count
    if len(scenes) > count:
        raise ValueError("Allow at least one second per CUT scene.")
    beats = []
    clauses = [_clauses(scene.split(". The story unfolds through ", 1)[0] if spec.autonomous else scene)
               for scene in scenes]
    total = sum(map(len, clauses))
    offset = 0
    for index, parts in enumerate(clauses):
        offset += len(parts)
        remaining = len(scenes) - index - 1
        stop = min(count - remaining, max(len(beats) + 1, round(offset * count / total)))
        length = stop - len(beats)
        for position, action in enumerate(_sections(parts, length)):
            if not action:
                action = ("The movement eases to a natural stop. Hold on the aftermath."
                          if position == length - 1 else
                          "The movement already underway continues smoothly. Follow its visible effect on the surroundings.")
            beats.append({
                "beat": f"Scene {index + 1} · {position + 1}", "scene": index + 1,
                "start": position == 0, "action": action,
                "narration": action, "on_screen_text": " ".join(action.split()[:8]) or f"Scene {index + 1}",
            })
    return beats


def direct(spec: ProductionSpec, script: dict, palette: list[str], llm) -> tuple[list[Shot], str]:
    beats = script["beats"]
    durations = [spec.duration // len(beats) + int(i < spec.duration % len(beats)) for i in range(len(beats))]
    shots = []
    connected = 0
    identity = script.get("identity", "")
    manual_cuts = len(spec.scenes) > 1
    seed = int(hashlib.sha256(spec.prompt.encode()).hexdigest()[:8], 16)
    for start in range(0, len(beats), 8):
        batch = beats[start:start + 8]
        plan = None
        if spec.wan_writer or llm.enabled:
            write = (partial(llm.local_story, spec.wan_writer, schema=_storyboard_format(len(batch)))
                     if spec.wan_writer else llm.generate_json)
            plan = write(
                "You are Agent 3, a film director. Return JSON with identity (a short concrete description of stable "
                "character faces, wardrobe and recurring props) and shots (one object per supplied segment, in order). "
                "Each needs visual_prompt (one sentence describing ONLY the first frame), motion (one short sentence "
                "describing what changes, in chronological order), end_state (one sentence describing ONLY the last frame), "
                "camera (one simple camera movement), narration (a short optional voiceover). Keep screen direction, light, "
                "lens, landmarks and wardrobe consistent. Expand the story across the timeline: setup, action, consequence. "
                "Respect the supplied segment timing. Each event occurs once. Put a physical cause and its immediate "
                "effect in the same segment. Never begin with the outcome of an action still to be performed. "
                "Place joins during steady movement, not mid-fall or mid-impact. Never insert a stop or planted pose "
                "between connected movements unless requested. Preserve momentum and the supporting foot across the join. "
                "For walking use a normal alternating stride, heel contact, toe push-off and relaxed opposite arm swing. "
                "For a slip show the missed footing, a brief instinctive balance reaction, then a quick accelerating "
                "descent with forward momentum and a single impact. Effects follow contact. Use ordinary speed and realistic scale. "
                "Do not replay the main event. A sceneStart requires a new composition. In the absence of manual cuts, "
                "return cut=true only for a necessary change of location or time, otherwise cut=false. On every continuation "
                "start from the previous end pose and maintain the camera angle. Do not split a physical action across angles. "
                "Show movement from the first frame. Establish a clear path to the destination with realistic contact and gravity. "
                "Keep identity free of pose, expression, camera or location. Include the user's essential action in motion. "
                "No text overlays, brands, real celebrities or copyrighted characters.",
                json.dumps({
                    "film": spec.prompt, "manualCuts": manual_cuts, "story": script.get("story", ""),
                    "geography": script.get("geography", ""),
                    "continuity": spec.continuity_bible, "identity": identity,
                    "previous": shots[-1].as_dict() if shots else None, "totalSegments": len(beats),
                    "segments": [{"number": start + i + 1, "duration": durations[start + i], "scene": b["scene"],
                                  "sceneStart": b["start"], "action": b["action"]} for i, b in enumerate(batch)],
                }, ensure_ascii=False),
            )
        proposed = plan.get("shots") if isinstance(plan, dict) else None
        if not isinstance(proposed, list) or len(proposed) != len(batch) or not all(
            isinstance(item, dict) and all(isinstance(item.get(key), str) and item[key].strip()
                                           for key in ("visual_prompt", "motion", "camera")) for item in proposed
        ):
            if spec.wan_writer:
                raise ValueError(f"{spec.wan_writer} did not supply {len(batch)} complete shots. Retry planning or choose another writer.")
            proposed = []
        elif not identity and isinstance(plan.get("identity"), str):
            identity = plan["identity"].strip()[:400]
        for i, beat in enumerate(batch):
            number = start + i + 1
            opening = beat["start"]
            action = beat["action"]
            camera = "Steady camera, gentle tracking to keep the subject in frame"
            visual = action
            motion = "One natural movement in real time" if opening else "Maintain momentum from the previous moment"
            if proposed:
                connected += 1
                if not manual_cuts and proposed[i].get("cut") is True:
                    opening = True
                visual = proposed[i]["visual_prompt"].strip()
                if not opening and shots and beats[number - 2].get("endState"):
                    visual = beats[number - 2]["endState"]
                movement = proposed[i]["motion"].strip()
                end = proposed[i].get("end_state")
                beat["endState"] = end.strip() if isinstance(end, str) else ""
                motion = (f"{movement.rstrip('.')}. Finally, {beat['endState']}"
                          if beat["endState"] else movement)
                camera = proposed[i]["camera"].strip()
                line = proposed[i].get("narration")
                beat["narration"] = line.strip()[:500] if isinstance(line, str) and line.strip() else motion
            if identity:
                visual = f"{identity} {visual}"
            if spec.autonomous and spec.creative_direction:
                visual = f"{visual}. {spec.creative_direction}"
            beat["start"] = opening
            beat["action"] = visual
            beat["on_screen_text"] = " ".join((motion if proposed else action).split()[:8])
            shots.append(Shot(
                number=number, duration=durations[number - 1], headline=beat["on_screen_text"],
                supporting_text=beat["beat"], voiceover=beat["narration"], visual_prompt=visual, camera=camera,
                motion=motion, transition="Cut" if opening else "Continuous action", palette=palette,
                seed=(seed + number) % 2**32, shot_size="full", camera_angle="eye-level",
                subject_placement="centered", screen_direction="static / no travel",
                continuity_mode="text-only" if opening else "previous-only",
            ))
    source = f"Local Ollama · {spec.wan_writer}" if spec.wan_writer else "Connected AI" if connected == len(shots) else "Mixed AI and local direction" if connected else "Local sequence planner"
    return shots, source
