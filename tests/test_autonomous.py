from __future__ import annotations

import json
import os
import random
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from content_engine.agents import Showrunner
from content_engine.models import AGENTS, ProductionSpec
from content_engine.pipeline import ContentEngine


PROJECT = Path(__file__).resolve().parent.parent


class FakeLLM:
    def __init__(self, response=None, enabled=True):
        self.response = response
        self.enabled = enabled
        self.calls = []

    def generate_json(self, system, payload):
        self.calls.append({"system": system, "payload": json.loads(payload)})
        return self.response


class AutonomousCreationTests(unittest.TestCase):
    def make_spec(self, **overrides):
        return ProductionSpec.from_dict({
            "prompt": "",
            "autonomous": True,
            "creativeDirection": "Hopeful science fiction with ocean imagery",
            "duration": 7,
            "aspectRatio": "16:9",
            "quality": "draft",
            "videoMode": "ai-video",
            "videoProvider": "comfy",
            "videoModel": "ltx2b",
            "continuityBible": "Keep the same original protagonist",
            **overrides,
        })

    def test_blank_prompt_is_only_valid_in_autonomous_mode(self):
        spec = self.make_spec()
        self.assertTrue(spec.autonomous)
        self.assertEqual("Hopeful science fiction with ocean imagery", spec.as_dict()["creativeDirection"])
        self.assertEqual("", spec.prompt)
        with self.assertRaises(ValueError):
            ProductionSpec.from_dict({"prompt": "", "autonomous": False})
        with self.assertRaises(ValueError):
            ProductionSpec.from_dict({"prompt": "", "autonomous": "true"})
        with self.assertRaises(ValueError):
            self.make_spec(creativeDirection="x" * 1001)

    def test_local_ideation_is_original_and_preserves_resources(self):
        original = self.make_spec()
        llm = FakeLLM(enabled=False)
        record = Showrunner(llm).prepare(original)
        self.assertEqual("Local intelligence", record["source"])
        self.assertFalse(record["providerFallback"])
        self.assertIn("Hopeful science fiction with ocean imagery", original.prompt)
        self.assertEqual(7, original.duration)
        self.assertEqual("16:9", original.aspect_ratio)
        self.assertEqual("draft", original.quality)
        self.assertEqual("ai-video", original.video_mode)
        self.assertEqual("comfy", original.video_provider)
        self.assertEqual("ltx2b", original.video_model)
        self.assertEqual("Keep the same original protagonist", original.continuity_bible)
        self.assertEqual([], llm.calls)
        second = Showrunner(llm).prepare(self.make_spec())
        self.assertNotEqual(record["concept"]["prompt"], second["concept"]["prompt"])

    def test_connected_ideation_is_validated_and_has_disclosed_fallback(self):
        response = {
            "prompt": "A lighthouse archivist discovers a tide of remembered stars and must return their light before the last harbor sleeps.",
            "content_type": "short-film",
            "style": "dreamlike",
            "audience": "Viewers who enjoy hopeful speculative cinema",
            "duration": 9999,
            "video_provider": "runway",
        }
        spec = self.make_spec()
        llm = FakeLLM(response)
        record = Showrunner(llm).prepare(spec)
        self.assertEqual("Connected AI", record["source"])
        self.assertFalse(record["providerFallback"])
        self.assertEqual(response["prompt"], spec.prompt)
        self.assertEqual("dreamlike", spec.style)
        self.assertEqual(7, spec.duration)
        self.assertEqual("comfy", spec.video_provider)
        invalid = self.make_spec()
        fallback = Showrunner(FakeLLM({"prompt": "x", "style": "not-supported"})).prepare(invalid)
        self.assertEqual("Local intelligence", fallback["source"])
        self.assertTrue(fallback["providerFallback"])
        self.assertGreater(len(invalid.prompt), 40)

    def test_plan_freezes_concept_for_resume_and_keeps_five_agents(self):
        with tempfile.TemporaryDirectory(dir=PROJECT / "diagnostics") as temporary, patch.dict(os.environ, {"CONTENT_MACHINE_LLM_BASE_URL": "", "CONTENT_ENGINE_LOCAL_VOICE_BASE_URL": ""}):
            root = Path(temporary)
            spec = self.make_spec(videoMode="local", videoProvider="runway", videoModel="auto", duration=1)
            first = ContentEngine(PROJECT).plan(root, spec)
            frozen = json.loads((root / "autonomous-brief.json").read_text(encoding="utf-8"))
            self.assertEqual(first["package"]["autonomy"], frozen)
            self.assertEqual(frozen["concept"]["prompt"], first["package"]["spec"]["prompt"])
            self.assertEqual(5, len(first["package"]["agents"]))
            self.assertEqual({agent["id"] for agent in AGENTS}, {agent["id"] for agent in first["package"]["agents"]})
            resumed_spec = self.make_spec(videoMode="local", videoProvider="runway", videoModel="auto", duration=1)
            with patch.object(Showrunner, "prepare", side_effect=AssertionError("Resume must not invent a second concept")):
                resumed = ContentEngine(PROJECT).plan(root, resumed_spec)
            self.assertEqual(frozen, resumed["package"]["autonomy"])
            self.assertEqual(frozen["concept"]["prompt"], resumed_spec.prompt)
            self.assertEqual(frozen, json.loads((root / "autonomous-brief.json").read_text(encoding="utf-8")))


if __name__ == "__main__":
    unittest.main()
