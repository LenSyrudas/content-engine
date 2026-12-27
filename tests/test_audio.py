from __future__ import annotations

import math
import os
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

import numpy as np

from content_engine.models import ProductionSpec
from content_engine.pipeline import ContentEngine


PROJECT = Path(__file__).resolve().parent.parent


def synthetic_speech(_self, text, voice, target, rate=1.0, variation=0.35):
    rate = 44100
    samples = (np.sin(np.arange(rate // 2) * 2 * math.pi * 330 / rate) * 8000).astype("<i2")
    stereo = np.repeat(samples[:, None], 2, axis=1)
    with wave.open(str(target), "wb") as output:
        output.setnchannels(2)
        output.setsampwidth(2)
        output.setframerate(rate)
        output.writeframes(stereo.tobytes())
    return target


class AudioProductionTests(unittest.TestCase):
    def test_narration_mix_and_caption_alignment(self):
        spec = ProductionSpec.from_dict({"prompt": "A radio broadcasts across a sleeping city", "duration": 8, "quality": "draft", "aspectRatio": "16:9"})
        with tempfile.TemporaryDirectory(dir=PROJECT / "diagnostics") as temporary, patch.dict(os.environ, {"CONTENT_MACHINE_LLM_BASE_URL": "", "CONTENT_ENGINE_LOCAL_VOICE_BASE_URL": ""}), patch("content_engine.local_voice.LocalVoiceClient.synthesize", synthetic_speech):
            root = Path(temporary)
            engine = ContentEngine(PROJECT)
            planned = engine.plan(root, spec)
            package = planned["package"]
            package["audio"].update(narrationMode="ai", voice="marin", loudness="web", ducking=True)
            result = engine.render(root, spec, package)
            self.assertEqual("ai", result["media"]["audio"]["narrationMode"])
            self.assertEqual(-14, result["media"]["audio"]["loudnessTargetLKFS"])
            self.assertTrue(result["media"]["audio"]["ducking"])
            self.assertIn("AI-generated", result["media"]["audio"]["aiVoiceDisclosure"])
            with wave.open(str(root / "mixed-audio.wav"), "rb") as mixed:
                self.assertEqual(2, mixed.getnchannels())
                self.assertEqual(8.0, round(mixed.getnframes() / mixed.getframerate()))
            cues = (root / "captions.srt").read_text(encoding="utf-8")
            self.assertEqual(4, cues.count("-->"))
            self.assertEqual(4, len(list((root / "narration").glob("shot-??.wav"))))
            self.assertTrue((root / "master.mp4").stat().st_size > 1000)

    def test_short_uploaded_music_is_padded_to_the_exact_production_length(self):
        from content_engine.audio import AudioMixer
        from content_engine.ffmpeg import FFmpeg
        from content_engine.models import Shot

        spec = ProductionSpec.from_dict({"prompt": "A full-length scene with a short licensed music stem", "duration": 8, "quality": "draft", "aspectRatio": "16:9"})
        shot = Shot(number=1, duration=8, headline="", supporting_text="", voiceover="", visual_prompt="A quiet room", camera="Locked off", motion="Still", transition="Cut")
        with tempfile.TemporaryDirectory(dir=PROJECT / "diagnostics") as temporary:
            root = Path(temporary)
            (root / "inputs").mkdir()
            short_music = root / "inputs" / "short.wav"
            synthetic_speech(None, "short", "none", short_music)
            score = root / "score.wav"
            synthetic_speech(None, "score", "none", score)
            _, metadata = AudioMixer(FFmpeg(PROJECT).binary).mix(
                root, spec, [shot], {"narrationMode": "none", "musicAsset": short_music.name}, score,
            )
            self.assertEqual("Uploaded licensed asset", metadata["musicSource"])
            with wave.open(str(root / "mixed-audio.wav"), "rb") as mixed:
                self.assertEqual(48000, mixed.getframerate())
                self.assertEqual(8 * 48000, mixed.getnframes())

    def test_long_narration_uses_concat_assembly(self):
        from content_engine.audio import AudioMixer
        from content_engine.ffmpeg import FFmpeg
        from content_engine.models import Shot

        spec = ProductionSpec.from_dict({"prompt": "A long-form radio journey through a sleeping city", "duration": 130, "quality": "draft", "aspectRatio": "16:9"})
        with tempfile.TemporaryDirectory(dir=PROJECT / "diagnostics") as temporary, patch.dict(os.environ, {"CONTENT_MACHINE_LLM_BASE_URL": "", "CONTENT_ENGINE_LOCAL_VOICE_BASE_URL": ""}):
            root = Path(temporary)
            package = ContentEngine(PROJECT).plan(root, spec)["package"]
            shots = [Shot(**shot) for shot in package["shots"]]
            self.assertEqual(18, len(shots))
            shots[3].voiceover = ""
            segments = []
            for shot in shots:
                if not shot.voiceover.strip():
                    continue
                target = root / f"shot-{shot.number:02d}.wav"
                frames = np.zeros((int(shot.duration * 48000), 2), dtype="<i2")
                with wave.open(str(target), "wb") as output:
                    output.setnchannels(2)
                    output.setsampwidth(2)
                    output.setframerate(48000)
                    output.writeframes(frames.tobytes())
                segments.append(target)
            narration = root / "narration-track.wav"
            AudioMixer(FFmpeg(PROJECT).binary)._place_narration(segments, shots, narration, spec.duration)
            with wave.open(str(narration), "rb") as assembled:
                self.assertEqual(48000, assembled.getframerate())
                self.assertEqual(130 * 48000, assembled.getnframes())
            self.assertEqual(18, (root / "concat.txt").read_text(encoding="utf-8").count("file '"))
            self.assertTrue((root / f"silence-{shots[3].duration:g}.wav").exists())

    def test_verified_narration_cache_survives_retry_and_rejects_corruption(self):
        from content_engine.audio import AudioMixer
        from content_engine.ffmpeg import FFmpeg
        from content_engine.models import Shot

        spec = ProductionSpec.from_dict({"prompt": "A resilient narration session", "duration": 2, "quality": "draft", "aspectRatio": "16:9"})
        shot = Shot(number=1, duration=2, headline="Recovery", supporting_text="Scene", voiceover="Every completed line is preserved.", visual_prompt="A quiet studio", camera="Locked off", motion="Still", transition="Cut")
        calls = []

        def counted_speech(self, text, voice, target, rate=1.0, variation=0.35):
            calls.append(text)
            return synthetic_speech(self, text, voice, target, rate, variation)

        with tempfile.TemporaryDirectory(dir=PROJECT / "diagnostics") as temporary, patch("content_engine.local_voice.LocalVoiceClient.synthesize", counted_speech):
            root = Path(temporary)
            score = root / "score.wav"
            synthetic_speech(None, "score", "none", score)
            mixer = AudioMixer(FFmpeg(PROJECT).binary)
            settings = {"narrationMode": "ai", "voice": "marin", "loudness": "web"}
            _, first = mixer.mix(root, spec, [shot], settings, score)
            _, second = mixer.mix(root, spec, [shot], settings, score)
            self.assertEqual(1, len(calls))
            self.assertEqual(1, second["narrationCache"]["hits"])
            self.assertEqual(48000, second["sampleRate"])
            self.assertIsInstance(second["measuredIntegratedLUFS"], float)
            self.assertIsInstance(second["measuredTruePeakDBTP"], float)
            cached = next((root / "narration" / "cache").glob("*.wav"))
            with cached.open("r+b") as damaged:
                damaged.seek(50)
                damaged.write(b"corrupted")
            mixer.mix(root, spec, [shot], settings, score)
            self.assertEqual(2, len(calls))


if __name__ == "__main__":
    unittest.main()
