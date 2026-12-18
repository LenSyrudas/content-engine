from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from content_engine.ffmpeg import FFmpeg
from content_engine.models import ProductionSpec, Shot
from content_engine.render import CinematicRenderer


PROJECT = Path(__file__).resolve().parent.parent


class ContinuityTests(unittest.TestCase):
    def test_abrupt_boundary_is_flagged_and_six_frame_blend_preserves_runtime(self) -> None:
        with tempfile.TemporaryDirectory(dir=PROJECT / "diagnostics") as temporary:
            root = Path(temporary)
            clips = root / "clips" / "clean"
            clips.mkdir(parents=True)
            ffmpeg = FFmpeg(PROJECT).binary
            for number, color in ((1, "black"), (2, "white")):
                subprocess.run([
                    ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi",
                    "-i", f"color=c={color}:s=1280x720:r=24:d=1", "-an", "-c:v", "libx264",
                    "-pix_fmt", "yuv420p", str(clips / f"shot-{number:02d}-native.mp4"),
                ], check=True)
                subprocess.run([ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-i", str(clips / f"shot-{number:02d}-native.mp4"), "-c", "copy", str(clips / f"shot-{number:02d}.mp4")], check=True)
            subprocess.run([
                ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi",
                "-i", "sine=frequency=220:sample_rate=44100:duration=2", "-c:a", "pcm_s16le", str(root / "mixed-audio.wav"),
            ], check=True)
            spec = ProductionSpec.from_dict({
                "prompt": "A black scene dissolves into a white scene", "duration": 2,
                "aspectRatio": "16:9", "quality": "draft", "videoMode": "ai-video",
                "videoProvider": "comfy", "seamBlending": True,
            })
            shots = [Shot(number=number, duration=1, headline="Test", supporting_text="Test", voiceover="", visual_prompt="Test", camera="Static", motion="None", transition="Dissolve") for number in (1, 2)]
            renderer = CinematicRenderer(PROJECT)
            report = renderer._continuity_report(root, spec, shots, clips, True)
            self.assertEqual("review", report["status"])
            self.assertEqual(1, report["reviewBoundaries"])
            self.assertIsNone(report["boundaries"][0]["boundaryRatio"])
            self.assertGreater(report["boundaries"][0]["boundaryMeanAbsoluteDifference"], 200)
            self.assertIn("does not certify subject identity", report["disclaimer"])
            self.assertEqual(0.20, report["subjectAnchorStrength"])
            self.assertIn("temporalMotion", report["boundaries"][0])
            self.assertEqual("insufficient-data", report["boundaries"][0]["temporalMotion"]["status"])
            self.assertEqual(12, report["temporal"]["samplingFps"])
            self.assertTrue(all(shot["temporal"]["analyzedPairs"] > 0 for shot in report["shots"]))
            self.assertTrue(all("_temporalPairs" not in shot["temporal"] for shot in report["shots"]))
            self.assertEqual(report, json.loads((root / "continuity-report.json").read_text(encoding="utf-8")))

            master = root / "master.mp4"
            renderer._assemble_master(root, clips, master, root / "mixed-audio.wav", shots, spec, True, "clean")
            media = FFmpeg(PROJECT).probe(master)
            self.assertEqual(2.0, media.duration_seconds)
            frame = subprocess.run([
                ffmpeg, "-hide_banner", "-loglevel", "error", "-ss", "1.125", "-i", str(master),
                "-frames:v", "1", "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
            ], check=True, capture_output=True).stdout
            self.assertEqual(3, len(frame))
            self.assertTrue(70 < sum(frame) / 3 < 185, f"Expected a mid-dissolve gray frame, got {list(frame)}")


if __name__ == "__main__":
    unittest.main()
