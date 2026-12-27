from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from content_engine.delivery import DeliveryExporter


PROJECT = Path(__file__).resolve().parent.parent


class DeliveryCaptionTests(unittest.TestCase):
    def test_burned_captions_use_the_canonical_audible_srt_not_original_voiceover(self):
        with tempfile.TemporaryDirectory(dir=PROJECT / "diagnostics") as temporary:
            root = Path(temporary)
            delivery = root / "delivery"
            delivery.mkdir()
            audible = "Only these audible words remain…"
            (root / "captions.srt").write_text(
                f"1\n00:00:00,000 --> 00:00:02,000\n{audible}\n\n"
                "2\n00:00:02,000 --> 00:00:04,000\nSecond audible line\n",
                encoding="utf-8",
            )
            package = {"shots": [{
                "number": 1, "duration": 2, "voiceover": "Removed words must never be burned into the picture",
            }]}
            DeliveryExporter._caption_files(root, delivery, package, (1280, 720))
            ass = (delivery / "captions.ass").read_text(encoding="utf-8-sig")
            self.assertIn(audible, ass)
            self.assertIn("Second audible line", ass)
            self.assertNotIn("Removed words must never be burned", ass)
            self.assertIn("Dialogue: 0,0:00:00.00,0:00:02.00", ass)
            vtt = (delivery / "captions.vtt").read_text(encoding="utf-8")
            self.assertIn("00:00:00.000 --> 00:00:02.000", vtt)
            self.assertIn(audible, vtt)


if __name__ == "__main__":
    unittest.main()
