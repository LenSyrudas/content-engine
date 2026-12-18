import subprocess
import tempfile
import unittest
from pathlib import Path

import numpy as np

from content_engine.cadence import normalize_wan, smooth_playback, stalled_frames, verify_timeline
from content_engine.models import Shot
from content_engine.ffmpeg import FFmpeg


class CadenceTests(unittest.TestCase):
    def test_held_frame_repaired_without_reversing_motion_or_replaying_context(self):
        ffmpeg = FFmpeg(Path.cwd()).binary
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source.mp4"
            output = Path(folder) / "out.mp4"
            frames = np.zeros((29, 90, 160), dtype=np.uint8)
            frames[:5] = 255
            for index in range(24):
                x = 8 + 5 * (index if index != 10 else 9)
                frames[5 + index, 28:62, x:x + 20] = 210
            subprocess.run([ffmpeg, "-v", "error", "-f", "rawvideo", "-pix_fmt", "gray",
                            "-s", "160x90", "-framerate", "24", "-i", "pipe:0",
                            "-c:v", "libx264", "-crf", "0", str(source)], check=True, input=frames.tobytes())
            report = normalize_wan(ffmpeg, source, output, (160, 90), 5, 24)
            self.assertEqual(report["interpolatedFrames"], [10])
            verify_timeline(ffmpeg, output, 24)
            raw = subprocess.check_output([ffmpeg, "-v", "error", "-i", str(output),
                                           "-fps_mode", "passthrough", "-pix_fmt", "gray", "-f", "rawvideo", "-"])
            visible = np.frombuffer(raw, dtype=np.uint8).reshape(24, 90, 160)
            centers = np.array([np.where(frame > 100)[1].mean() for frame in visible])
            np.testing.assert_allclose(centers, 17.5 + 5 * np.arange(24), atol=1.2)
            self.assertTrue(np.all(np.diff(centers) > 0))

    def test_no_interpolation_across_a_cut_or_during_stillness(self):
        frames = np.zeros((12, 90, 160), dtype=np.uint8)
        frames[4:6] = 180
        frames[6:] = 10
        self.assertEqual(stalled_frames(frames), [])

    def test_sixty_fps_interpolates_motion_but_never_crosses_scene_cut(self):
        ffmpeg = FFmpeg(Path.cwd())
        with tempfile.TemporaryDirectory() as folder:
            master = Path(folder) / "master.mp4"
            frames = np.zeros((48, 90, 160), dtype=np.uint8)
            for frame in range(24):
                frames[frame, 26:64, 10 + 5 * frame:30 + 5 * frame] = 230
            frames[24:] = 190
            subprocess.run([ffmpeg.binary, "-v", "error", "-f", "rawvideo", "-pix_fmt", "gray",
                            "-s", "160x90", "-framerate", "24", "-i", "pipe:0",
                            "-f", "lavfi", "-i", "sine=duration=2", "-c:a", "aac",
                            "-c:v", "libx264", "-crf", "0", str(master)], check=True, input=frames.tobytes())
            shots = [Shot(i, 1, "", "", "", "", "", "", "", continuity_mode="text-only") for i in (1, 2)]
            result = smooth_playback(ffmpeg.binary, master, (160, 90), shots, lambda _: None)
            output = master.with_name(result["fileName"])
            self.assertEqual(result["verifiedFrames"], 120)
            self.assertTrue(ffmpeg.probe(output).has_audio)
            raw = subprocess.check_output([ffmpeg.binary, "-v", "error", "-i", str(output),
                                           "-fps_mode", "passthrough", "-pix_fmt", "gray", "-f", "rawvideo", "-"])
            images = np.frombuffer(raw, dtype=np.uint8).reshape(120, 90, 160)
            centers = [np.where(frame > 100)[1].mean() for frame in images[:60]]
            np.testing.assert_allclose(centers, np.linspace(19.5, 134.5, 60), atol=1)
            self.assertLess(images[59].mean(), 20)
            self.assertGreater(images[60].mean(), 180)
