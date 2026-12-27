from __future__ import annotations

import json
import os
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from content_engine.models import AGENTS, ProductionSpec
from content_engine.agents import Screenwriter, SoundDesigner, VisualDirector
from content_engine.pipeline import ContentEngine
from content_engine.ffmpeg import FFmpeg


PROJECT = Path(__file__).resolve().parent.parent


class ContentEngineTests(unittest.TestCase):
    def test_spec_validation_and_dimensions(self) -> None:
        spec = ProductionSpec.from_dict({"prompt": "A tiny cinema on the moon", "aspectRatio": "16:9", "quality": "draft"})
        self.assertEqual((1280, 720), spec.dimensions)
        self.assertEqual(24, spec.as_dict()["fps"])
        self.assertEqual(0.85, spec.reference_strength)
        self.assertEqual(0.20, spec.subject_anchor_strength)
        self.assertEqual("", spec.subject_anchor_asset)
        self.assertFalse(spec.seam_blending)
        self.assertEqual(0.85, spec.as_dict()["referenceStrength"])
        self.assertEqual(0.20, spec.as_dict()["subjectAnchorStrength"])
        self.assertIsNone(spec.as_dict()["subjectAnchorAsset"])
        self.assertFalse(spec.as_dict()["seamBlending"])
        self.assertEqual("auto", spec.video_model)
        self.assertEqual("auto", spec.as_dict()["videoModel"])
        upgraded = ProductionSpec.from_dict({"prompt": "A higher quality local shot", "videoModel": "ltx13b"})
        self.assertEqual("ltx13b", upgraded.video_model)
        with self.assertRaises(ValueError):
            ProductionSpec.from_dict({"prompt": "An invalid local model", "videoModel": "unknown"})
        for field in ("referenceStrength", "subjectAnchorStrength"): 
            for invalid_strength in (-0.01, 1.01, True, False, "not-a-number", "NaN", "Infinity", None):
                with self.subTest(field=field, invalid_strength=invalid_strength), self.assertRaises(ValueError):
                    ProductionSpec.from_dict({"prompt": "Validate continuity strength", field: invalid_strength})
        with self.assertRaises(ValueError):
            ProductionSpec.from_dict({"prompt": "Validate seam blending", "seamBlending": "yes"})
        with self.assertRaises(ValueError):
            ProductionSpec.from_dict({"prompt": "Reject an unselected anchor", "subjectAnchorAsset": "missing-asset"})
        custom = ProductionSpec.from_dict({"prompt": "Custom continuity settings", "reference_strength": 0.65, "subject_anchor_strength": 0.25, "seam_blending": False})
        self.assertEqual(0.65, custom.reference_strength)
        self.assertEqual(0.25, custom.subject_anchor_strength)
        self.assertFalse(custom.seam_blending)
        with self.assertRaises(ValueError):
            ProductionSpec.from_dict({"prompt": ""})

    def test_complete_five_agent_local_production(self) -> None:
        spec = ProductionSpec.from_dict({
            "prompt": "A diver finds a garden of light beneath the sea",
            "contentType": "short-film",
            "aspectRatio": "9:16",
            "duration": 8,
            "quality": "draft",
            "useAiImages": False,
        })
        with tempfile.TemporaryDirectory(dir=PROJECT / "diagnostics") as temporary, patch.dict(os.environ, {"CONTENT_MACHINE_LLM_BASE_URL": "", "CONTENT_ENGINE_LOCAL_VOICE_BASE_URL": ""}):
            root = Path(temporary)
            result = ContentEngine(PROJECT).run(root, spec)
            self.assertEqual("completed", result["status"])
            self.assertEqual(5, len(result["package"]["agents"]))
            self.assertEqual({agent["id"] for agent in AGENTS}, {agent["id"] for agent in result["package"]["agents"]})
            self.assertTrue(all(agent["status"] == "completed" for agent in result["package"]["agents"]))
            self.assertEqual(4, len(result["package"]["shots"]))
            self.assertTrue(result["package"]["review"]["approved"])
            self.assertEqual((root / "master.mp4").exists(), True)
            media = FFmpeg(PROJECT).probe(root / "master.mp4")
            self.assertEqual(8.0, media.duration_seconds)
            self.assertTrue(media.has_audio)
            self.assertTrue(media.has_video)
            self.assertEqual(4, (root / "captions.srt").read_text(encoding="utf-8").count("-->"))
            with wave.open(str(root / "original-score.wav"), "rb") as score:
                self.assertEqual(2, score.getnchannels())
                self.assertEqual(8.0, round(score.getnframes() / score.getframerate()))
            manifest = json.loads((root / "content-machine.json").read_text(encoding="utf-8"))
            self.assertEqual("content-machine/production-v1", manifest["schema"])
            for asset in manifest["assets"].values():
                self.assertTrue((root / asset).exists(), asset)

    def test_ai_keyframes_use_each_edited_shot_seed(self) -> None:
        spec = ProductionSpec.from_dict({
            "prompt": "A director controls every reference-frame seed",
            "duration": 2, "quality": "draft", "aspectRatio": "16:9", "useAiImages": True,
        })
        seeds = []

        def fake_generate_image(_self, _prompt, _aspect_ratio, target, seed, init_image=None, denoise=0.68):
            seeds.append(seed)
            Image.new("RGB", (64, 64), (seed % 255, 40, 80)).save(target)
            return target

        with tempfile.TemporaryDirectory(dir=PROJECT / "diagnostics") as temporary, patch.dict(os.environ, {"CONTENT_MACHINE_LLM_BASE_URL": "", "CONTENT_ENGINE_LOCAL_VOICE_BASE_URL": ""}), patch("content_engine.comfy.ComfyUIClient.generate_image", fake_generate_image):
            root = Path(temporary)
            engine = ContentEngine(PROJECT)
            package = engine.plan(root, spec)["package"]
            expected = [700 + index for index in range(len(package["shots"]))]
            for shot, seed in zip(package["shots"], expected):
                shot["seed"] = seed
            engine.render(root, spec, package)
        self.assertEqual(expected, seeds)

    def test_any_whole_second_duration_and_dynamic_shot_count(self) -> None:
        for duration, shot_count in ((1, 1), (75, 10), (3600, 480)):
            with self.subTest(duration=duration):
                spec = ProductionSpec.from_dict({"prompt": "A story without a fixed duration preset", "duration": duration})
                self.assertEqual(duration, spec.duration)
                self.assertEqual(shot_count, spec.shot_count)
        for duration in (0, -1, 1.5, "1.5"):
            with self.subTest(invalid_duration=duration), self.assertRaises(ValueError):
                ProductionSpec.from_dict({"prompt": "Invalid duration", "duration": duration})

    def test_native_13b_cinema_uses_bounded_one_second_shots(self) -> None:
        for duration in (1, 2, 8, 300):
            with self.subTest(duration=duration):
                spec = ProductionSpec.from_dict({
                    "prompt": "A native cinema production with bounded GPU memory",
                    "duration": duration,
                    "quality": "cinema",
                    "videoMode": "ai-video",
                    "videoProvider": "comfy",
                    "videoModel": "ltx13b",
                })
                self.assertEqual(duration, spec.shot_count)
                self.assertEqual([1.0] * duration, [spec.duration // spec.shot_count] * spec.shot_count)

    def test_malformed_connected_list_entries_keep_fallback_plan(self) -> None:
        class MalformedLLM:
            def generate_json(self, system: str, _payload: str):
                if "Agent 2" in system:
                    return {"beats": ["invalid"] * 4, "caption": "A valid caption", "cta": "Watch", "hashtags": ["#film"]}
                if "Agent 3" in system:
                    return {"shots": ["invalid"] * 4}
                if "Agent 4" in system:
                    return {"cues": ["invalid"] * 4}
                return {}

        spec = ProductionSpec.from_dict({"prompt": "A resilient production plan", "duration": 8, "aspectRatio": "16:9", "quality": "draft"})
        brief = {"title": "Resilient", "format_label": "A SHORT FILM", "logline": "A fallback-safe film"}
        script, _ = Screenwriter(MalformedLLM()).run(spec, brief)
        shots, _ = VisualDirector(MalformedLLM()).run(spec, brief, script)
        sound, _ = SoundDesigner(MalformedLLM()).run(spec, brief, shots)
        self.assertEqual(4, len(script["beats"]))
        self.assertEqual(4, len(shots))
        self.assertEqual(4, len(sound["cues"]))
        self.assertTrue(all(shot.visual_prompt and shot.camera for shot in shots))
        self.assertTrue(all(cue["sound"] for cue in sound["cues"]))

    def test_hour_long_five_agent_plan(self) -> None:
        spec = ProductionSpec.from_dict({
            "prompt": "An expansive journey through changing landscapes and chapters of light",
            "duration": 3600,
            "quality": "draft",
            "aspectRatio": "16:9",
        })
        with tempfile.TemporaryDirectory(dir=PROJECT / "diagnostics") as temporary, patch.dict(os.environ, {"CONTENT_MACHINE_LLM_BASE_URL": "", "CONTENT_ENGINE_LOCAL_VOICE_BASE_URL": ""}):
            result = ContentEngine(PROJECT).plan(Path(temporary), spec)
            package = result["package"]
            self.assertEqual("awaiting-approval", result["status"])
            self.assertEqual(480, len(package["shots"]))
            self.assertEqual(3600, sum(shot["duration"] for shot in package["shots"]))
            self.assertEqual(480, len(package["sound"]["cues"]))
            self.assertEqual(5, len(package["agents"]))
            self.assertTrue(all(agent["status"] == "completed" for agent in package["agents"]))
            self.assertTrue(package["review"]["approved"])


if __name__ == "__main__":
    unittest.main()
