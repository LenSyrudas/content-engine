from __future__ import annotations

import os
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import patch

from content_engine.comfy import ComfyUIClient, ComfyUIError
from content_engine.models import Shot
from content_engine.render import CinematicRenderer


PROJECT = Path(__file__).resolve().parent.parent


def shot(number=1):
    return Shot(
        number=number, duration=5, headline="A controlled shot", supporting_text="TEST",
        voiceover="", visual_prompt="A red yacht with white sails on turquoise water",
        camera="Slow lateral tracking · 40mm", motion="Natural hull movement", transition="Cut",
        seed=42, shot_size="aerial", camera_angle="three-quarter rear",
        subject_placement="lower-right quadrant", screen_direction="right-to-left",
    )


class StudioReliabilityTests(unittest.TestCase):
    def test_camera_contract_is_structured_and_hashed_input_is_stable(self):
        direction = shot().generation_prompt("Keep white sails and a crimson hull.")
        self.assertIn("aerial shot", direction)
        self.assertIn("three-quarter rear view", direction)
        self.assertIn("lower-right quadrant", direction)
        self.assertIn("right-to-left", direction)
        self.assertIn("Do not substitute a frontal view", direction)
        self.assertIn("Keep white sails", direction)
        self.assertEqual(direction, shot().generation_prompt("Keep white sails and a crimson hull."))

    def test_resume_checkpoint_detects_changed_or_corrupted_clips(self):
        with tempfile.TemporaryDirectory(dir=PROJECT / "diagnostics") as temporary:
            target = Path(temporary) / "shot-01.mp4"
            target.write_bytes(b"verified-video-checkpoint")
            marker = target.with_name("shot-01.complete.json")
            CinematicRenderer._mark_clip_complete(target, shot())
            self.assertTrue(CinematicRenderer._clip_complete(target, marker, shot(), True))
            self.assertFalse(CinematicRenderer._clip_complete(target, marker, shot(), False))
            target.write_bytes(b"truncated")
            self.assertFalse(CinematicRenderer._clip_complete(target, marker, shot(), True))
            target.unlink()
            self.assertFalse(CinematicRenderer._clip_complete(target, marker, shot(), True))

    def test_failed_download_preserves_existing_video_and_removes_partial_file(self):
        with tempfile.TemporaryDirectory(dir=PROJECT / "diagnostics") as temporary:
            target = Path(temporary) / "shot.mp4"
            target.write_bytes(b"last-known-good-video")
            with patch.dict(os.environ, {"CONTENT_ENGINE_COMFY_BASE_URL": "http://127.0.0.1:8188"}), patch(
                "urllib.request.urlopen", side_effect=urllib.error.URLError("connection reset")
            ):
                with self.assertRaises(ComfyUIError):
                    ComfyUIClient()._download({"filename": "generated.mp4"}, target)
            self.assertEqual(b"last-known-good-video", target.read_bytes())
            self.assertFalse(target.with_name("shot.mp4.downloading").exists())


if __name__ == "__main__":
    unittest.main()
