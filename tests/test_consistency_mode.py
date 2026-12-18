import unittest

from content_engine.comfy import ComfyUIClient
from content_engine.models import ProductionSpec


class ConsistencyModeTests(unittest.TestCase):
    def test_valid_consistency_modes_round_trip(self) -> None:
        standard = ProductionSpec.from_dict({"prompt": "A quiet harbor at dawn", "consistencyMode": "standard"})
        self.assertEqual("standard", standard.consistency_mode)
        self.assertEqual("standard", standard.as_dict()["consistencyMode"])
        high = ProductionSpec.from_dict({"prompt": "A quiet harbor at dawn", "consistencyMode": "HIGH"})
        self.assertEqual("high", high.consistency_mode)

    def test_invalid_consistency_mode_is_rejected(self) -> None:
        with self.assertRaises(ValueError):
            ProductionSpec.from_dict({"prompt": "A quiet harbor at dawn", "consistencyMode": "extreme"})

    def test_img2img_workflow_chains_keyframes(self) -> None:
        workflow = ComfyUIClient()._image_workflow_img2img("dreamshaper_8.safetensors")
        serialized = __import__("json").dumps(workflow)
        self.assertIn('"{{init_image}}"', serialized)
        self.assertIn('"{{denoise}}"', serialized)
        self.assertIn("LoadImage", serialized)
        self.assertIn("VAEEncode", serialized)
        self.assertEqual("LoadImage", workflow["8"]["class_type"])
        self.assertEqual("VAEEncode", workflow["9"]["class_type"])
        self.assertEqual(["9", 0], workflow["3"]["inputs"]["latent_image"])

    def test_substitution_keeps_typed_values(self) -> None:
        result = ComfyUIClient._substitute({"seed": "{{seed}}", "denoise": "{{denoise}}"}, {"seed": 3, "denoise": 0.68})
        self.assertEqual(3, result["seed"])
        self.assertAlmostEqual(0.68, result["denoise"])


if __name__ == "__main__":
    unittest.main()