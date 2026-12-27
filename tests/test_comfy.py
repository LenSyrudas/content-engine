from __future__ import annotations

import json
import os
import subprocess
import tempfile
import threading
import unittest
from PIL import Image
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from content_engine.comfy import ComfyUIClient, _comfy_status_error
from content_engine.ffmpeg import FFmpeg
from content_engine.models import ProductionSpec
from content_engine.pipeline import ContentEngine


PROJECT = Path(__file__).resolve().parent.parent


class ComfyHandler(BaseHTTPRequestHandler):
    prompts = []
    uploads = []
    queued = []
    video_bytes = b"test-video"

    def log_message(self, *_args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length)
        if self.path == "/upload/image":
            type(self).uploads.append(body)
            suffix = "" if len(type(self).uploads) == 1 else f"-{len(type(self).uploads)}"
            self._json({"name": f"uploaded-reference{suffix}.png", "subfolder": "", "type": "input"})
            return
        if self.path == "/prompt":
            graph = json.loads(body)["prompt"]
            prompt_id = f"prompt-{len(type(self).prompts) + 1}"
            type(self).prompts.append(graph)
            self._json({"prompt_id": prompt_id})
            return
        self._json({})

    def do_GET(self):
        if self.path.startswith("/history/"):
            prompt_id = self.path.rsplit("/", 1)[-1]
            known = any(graph is not None for graph in type(self).prompts) and prompt_id == f"prompt-{len(type(self).prompts)}"
            if prompt_id in type(self).queued:
                known = True
            record = {
                "status": {"status_str": "success", "completed": True, "messages": []},
                "outputs": {"12": {"videos": [{"filename": "generated.mp4", "subfolder": "", "type": "output"}]}},
            } if known else None
            self._json({prompt_id: record} if record else {})
            return
        if self.path == "/queue":
            self._json({"queue_running": [], "queue_pending": [[index + 1, prompt_id, {}] for index, prompt_id in enumerate(type(self).queued)]})
            return
        if self.path.startswith("/view?"):
            self.send_response(200)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Length", str(len(type(self).video_bytes)))
            self.end_headers()
            self.wfile.write(type(self).video_bytes)
            return
        self._json({})

    def _json(self, value):
        body = json.dumps(value).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class ComfyClientTests(unittest.TestCase):
    def setUp(self):
        ComfyHandler.prompts = []
        ComfyHandler.uploads = []
        ComfyHandler.queued = []
        ComfyHandler.video_bytes = b"test-video"
        self.temporary = tempfile.TemporaryDirectory(dir=PROJECT / "diagnostics")
        self.root = Path(self.temporary.name)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), ComfyHandler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.environment = {
            "CONTENT_ENGINE_COMFY_BASE_URL": f"http://127.0.0.1:{self.server.server_address[1]}",
            "CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW": str(PROJECT / "workflows" / "ltx-video-api.json"),
            "CONTENT_ENGINE_COMFY_POLL_INTERVAL": "0",
            "CONTENT_ENGINE_COMFY_TIMEOUT": "5",
            "CONTENT_MACHINE_LLM_BASE_URL": "",
            "CONTENT_ENGINE_LOCAL_VOICE_BASE_URL": "",
            "CONTENT_ENGINE_LOCAL_VOICE_BASE_URL": "",
        }

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.temporary.cleanup()

    def generate(self, reference=True, video_model="auto", multi_reference=False, negative_prompt=None, midpoint=False, duration=3):
        checkpoint = self.root / "shot.task.json"
        target = self.root / "shot.mp4"
        source = self.root / "reference.png" if reference else None
        if source:
            source.write_bytes(b"reference-for-contract-test")
        anchor = self.root / "anchor.png" if multi_reference else None
        if anchor:
            anchor.write_bytes(b"persistent-anchor-for-contract-test")
        middle = self.root / "midpoint.png" if midpoint else None
        if middle:
            middle.write_bytes(b"native-midpoint-for-contract-test")
        with patch.dict(os.environ, self.environment):
            result = ComfyUIClient().generate_video(
                "A continuous tracking shot", "16:9", duration, target, source, None, checkpoint, 2, "cinema",
                reference_strength=0.65, subject_anchor=anchor, subject_anchor_strength=0.25, video_model=video_model,
                negative_prompt=negative_prompt, midpoint_reference=middle, midpoint_strength=1.0,
            )
        return result, checkpoint

    def test_execution_error_keeps_exception_message_and_final_traceback_frames(self):
        status = {
            "status_str": "error",
            "completed": False,
            "messages": [
                ["execution_start", {"prompt_id": "p"}],
                ["execution_error", {
                    "node_type": "SamplerCustom",
                    "exception_type": "RuntimeError",
                    "exception_message": "the dimesion of at::Tensor must be 4 or lower, but got 5\n",
                    "traceback": [
                        ' File ".../execution.py", line 496, in execute\n' + ("x" * 3000) + "\n",
                        ' File ".../symmetric_patchifier.py", line 76, in get_latent_coords\n    grid = grid.repeat(batch_size, 1, 1, 1, 1)\n',
                    ],
                }],
            ],
        }
        text = _comfy_status_error(status)
        self.assertIn("RuntimeError in SamplerCustom: the dimesion of at::Tensor must be 4 or lower, but got 5", text)
        self.assertIn('symmetric_patchifier.py", line 76', text)
        self.assertLess(len(text), 2600)

    def test_wan_text_shot_uses_four_frame_stride_and_no_image(self):
        result, _ = self.generate(reference=False, video_model="wan22", duration=1.125)
        graph = ComfyHandler.prompts[0]
        latent = next(node["inputs"] for node in graph.values() if node["class_type"] == "Wan22ImageToVideoLatent")
        self.assertEqual(latent["length"], 29)
        self.assertNotIn("start_image", latent)
        self.assertEqual(result["checkpointName"], "wan2.2_ti2v_5B_fp16.safetensors")
        self.assertFalse(result["referenceGuided"])

    def test_wan_previous_frame_is_single_start_image(self):
        result, _ = self.generate(video_model="wan22", multi_reference=True)
        graph = ComfyHandler.prompts[0]
        latent = next(node["inputs"] for node in graph.values() if node["class_type"] == "Wan22ImageToVideoLatent")
        self.assertEqual(graph[latent["start_image"][0]]["class_type"], "LoadImage")
        self.assertEqual(result["referenceStrength"], 1)
        self.assertFalse(result["subjectAnchorGuided"])
        self.assertEqual(result["model"], "Wan 2.2 TI2V-5B")

    def test_wan_motion_overlap_is_removed_and_cuts_reset(self):
        fixture = self.root / "motion.mp4"
        subprocess.run([FFmpeg(PROJECT).binary, "-v", "error", "-f", "lavfi", "-i",
                        "testsrc2=size=320x180:rate=24", "-frames:v", "101", "-c:v", "libx264", str(fixture)], check=True)
        ComfyHandler.video_bytes = fixture.read_bytes()
        spec = ProductionSpec.from_dict({
            "prompt": "A sailor steps onto the dock. She waves.\nCUT: A ferry departs.",
            "duration": 12, "aspectRatio": "16:9", "quality": "draft", "videoMode": "ai-video",
            "videoProvider": "comfy", "videoModel": "wan22", "subjectAnchorStrength": 0,
        })
        with patch.dict(os.environ, self.environment):
            engine = ContentEngine(PROJECT)
            plan = engine.plan(self.root, spec)["package"]
            self.assertEqual([s["continuity_mode"] for s in plan["shots"]], ["text-only", "previous-only", "text-only"])
            result = engine.render(self.root, spec, plan)
        self.assertEqual([s["motionContextFrames"] for s in result["media"]["aiVideoShots"]], [0, 5, 0])
        self.assertEqual([s["generationFrames"] for s in result["media"]["aiVideoShots"]], [97, 101, 97])
        self.assertEqual(len(ComfyHandler.uploads), 1)
        with Image.open(self.root / "frames" / "continuity-02.png") as frames:
            self.assertEqual(frames.n_frames, 5)
            start = frames.tobytes()
            frames.seek(4)
            self.assertNotEqual(start, frames.tobytes())
        self.assertAlmostEqual(result["media"]["durationSeconds"], 12, delta=0.04)

    def test_custom_negative_prompt_reaches_video_conditioning(self):
        self.generate(negative_prompt="daylight, facial hair")
        graph = ComfyHandler.prompts[0]
        conditioned_text = [
            node["inputs"].get("text") for node in graph.values()
            if node.get("class_type") == "CLIPTextEncode"
        ]
        self.assertIn("daylight, facial hair", conditioned_text)

    def test_builtin_image_workflow_uses_lcm_only_for_lcm_checkpoints(self):
        lcm = ComfyUIClient()._image_workflow("DreamShaper8_LCM.safetensors")["3"]["inputs"]
        self.assertEqual({"steps": 6, "cfg": 1.5, "sampler_name": "lcm", "scheduler": "sgm_uniform"}, {key: lcm[key] for key in ("steps", "cfg", "sampler_name", "scheduler")})
        standard = ComfyUIClient()._image_workflow("standard-model.safetensors")["3"]["inputs"]
        self.assertEqual(30, standard["steps"])
        self.assertEqual("dpmpp_2m", standard["sampler_name"])

    def test_stale_prompt_is_resubmitted_with_native_reference_graph(self):
        checkpoint = self.root / "shot.task.json"
        checkpoint.write_text(json.dumps({"promptId": "deleted-comfy-prompt", "provider": "ComfyUI"}), encoding="utf-8")
        result, checkpoint = self.generate()
        self.assertEqual("prompt-1", json.loads(checkpoint.read_text(encoding="utf-8"))["promptId"])
        self.assertEqual(1, len(ComfyHandler.prompts))
        self.assertEqual(1, len(ComfyHandler.uploads))
        self.assertTrue(result["referenceGuided"])
        graph = ComfyHandler.prompts[0]
        guide = graph["content_engine_ltx_reference"]
        self.assertEqual("ContentEngineLTXVImgToVideoCPU", guide["class_type"])
        self.assertEqual("uploaded-reference.png", graph["content_engine_reference_image"]["inputs"]["image"])
        self.assertEqual(0.65, guide["inputs"]["strength"])
        self.assertEqual(0.65, result["referenceStrength"])
        self.assertEqual(73, guide["inputs"]["length"])
        self.assertEqual(20, graph["7"]["inputs"]["steps"])
        self.assertEqual(["content_engine_ltx_reference", 2], graph["7"]["inputs"]["latent"])
        self.assertEqual(["content_engine_ltx_reference", 0], graph["9"]["inputs"]["positive"])
        self.assertEqual(["content_engine_ltx_reference", 2], graph["9"]["inputs"]["latent_image"])

    def test_valid_queued_prompt_is_reused_without_duplicate_submission(self):
        ComfyHandler.queued = ["still-queued"]
        checkpoint = self.root / "shot.task.json"
        checkpoint.write_text(json.dumps({"promptId": "still-queued", "provider": "ComfyUI"}), encoding="utf-8")
        result, checkpoint = self.generate()
        self.assertEqual([], ComfyHandler.prompts)
        self.assertEqual("still-queued", json.loads(checkpoint.read_text(encoding="utf-8"))["promptId"])
        self.assertTrue(result["referenceGuided"])
        self.assertEqual(b"test-video", (self.root / "shot.mp4").read_bytes())

    def test_no_reference_preserves_native_text_to_video(self):
        result, _checkpoint = self.generate(reference=False)
        self.assertFalse(result["referenceGuided"])
        self.assertIsNone(result["referenceStrength"])
        self.assertEqual([], ComfyHandler.uploads)
        self.assertNotIn("content_engine_ltx_reference", ComfyHandler.prompts[0])

    def test_13b_text_to_video_uses_distilled_model_and_fixed_steps(self):
        result, _checkpoint = self.generate(reference=False, video_model="ltx13b")
        graph = ComfyHandler.prompts[0]
        self.assertEqual("LTX Video 13B 0.9.8 distilled", result["model"])
        self.assertEqual(8, result["diffusionSteps"])
        self.assertEqual("ltxv-13b-0.9.8-distilled-fp8.safetensors", graph["1"]["inputs"]["ckpt_name"])
        self.assertEqual("ContentEngineLTXDirectMLFP32", graph["15"]["class_type"])
        self.assertEqual("ContentEngineLTXDistilledSigmas", graph["7"]["class_type"])
        self.assertNotIn("{{steps}}", json.dumps(graph))
        self.assertFalse(result["referenceGuided"])

    def test_13b_reference_uses_distilled_guider_and_denoised_decoder_output(self):
        result, _checkpoint = self.generate(video_model="ltx13b")
        graph = ComfyHandler.prompts[0]
        self.assertTrue(result["referenceGuided"])
        self.assertEqual(["content_engine_ltx_reference", 0], graph["10"]["inputs"]["positive"])
        self.assertEqual(["content_engine_ltx_reference", 1], graph["10"]["inputs"]["negative"])
        self.assertEqual(["content_engine_ltx_reference", 2], graph["11"]["inputs"]["latent_image"])
        self.assertEqual(["11", 1], graph["12"]["inputs"]["samples"])

    def test_13b_multi_reference_crops_denoised_output_before_decode(self):
        result, _checkpoint = self.generate(video_model="ltx13b", multi_reference=True)
        graph = ComfyHandler.prompts[0]
        self.assertTrue(result["subjectAnchorGuided"])
        crop = graph["content_engine_ltx_crop_guides"]
        self.assertEqual(["11", 1], crop["inputs"]["latent"])
        self.assertEqual(["content_engine_ltx_crop_guides", 2], graph["12"]["inputs"]["samples"])
        self.assertEqual("ContentEngineLTXVStructureGuideCPU", graph["content_engine_ltx_reference"]["class_type"])

    def test_start_end_only_supplies_disabled_midpoint_defaults(self):
        result, _checkpoint = self.generate(video_model="ltx2b", multi_reference=True)
        guide = ComfyHandler.prompts[0]["content_engine_ltx_reference"]
        self.assertFalse(result["midpointGuided"])
        self.assertNotIn("midpoint", guide["inputs"])
        self.assertEqual(0.0, guide["inputs"]["midpoint_strength"])
        self.assertEqual(36, guide["inputs"]["midpoint_frame"])
        self.assertEqual("separate-end-keyframe", result["subjectAnchorMode"])

    def test_native_midpoint_is_a_distinct_guide_before_the_end_keyframe(self):
        result, _checkpoint = self.generate(video_model="ltx2b", multi_reference=True, midpoint=True)
        graph = ComfyHandler.prompts[0]
        guide = graph["content_engine_ltx_reference"]
        self.assertTrue(result["midpointGuided"])
        self.assertEqual(1.0, result["midpointStrength"])
        self.assertEqual(36, result["midpointFrame"])
        self.assertEqual("separate-midpoint-end-keyframes", result["subjectAnchorMode"])
        self.assertEqual("ContentEngineLTXVStructureGuideCPU", guide["class_type"])
        self.assertEqual(["content_engine_midpoint_image", 0], guide["inputs"]["midpoint"])
        self.assertEqual(1.0, guide["inputs"]["midpoint_strength"])
        self.assertEqual(36, guide["inputs"]["midpoint_frame"])
        self.assertEqual(["content_engine_subject_anchor_image", 0], guide["inputs"]["subject_anchor"])
        self.assertEqual("LTXVCropGuides", graph["content_engine_ltx_crop_guides"]["class_type"])
        self.assertEqual(3, len(ComfyHandler.uploads))

    def test_midpoint_requires_distinct_start_and_end_references(self):
        with self.assertRaisesRegex(Exception, "requires distinct start and end"):
            self.generate(midpoint=True)

    def test_invalid_video_model_is_rejected(self):
        with self.assertRaisesRegex(Exception, "Choose automatic"):
            self.generate(reference=False, video_model="unknown")

    def test_three_shot_production_combines_immediate_and_persistent_references(self):
        fixture = self.root / "fixture.mp4"
        ffmpeg = FFmpeg(PROJECT).binary
        subprocess.run([
            ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi",
            "-i", "testsrc2=size=384x256:rate=24", "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(fixture),
        ], check=True)
        ComfyHandler.video_bytes = fixture.read_bytes()
        spec = ProductionSpec.from_dict({
            "prompt": "The same red sailboat continues through turquoise waves",
            "contentType": "short-film", "aspectRatio": "16:9", "duration": 3,
            "quality": "draft", "useAiImages": False, "videoMode": "ai-video", "videoProvider": "comfy",
            "continuityBible": "Keep the same red sailboat, white sails and golden-hour lighting.",
            "providerFallback": False, "referenceStrength": 0.85, "subjectAnchorStrength": 0.20, "seamBlending": True,
        })
        with patch.dict(os.environ, self.environment):
            result = ContentEngine(PROJECT).run(self.root, spec)
        shots = result["media"]["aiVideoShots"]
        self.assertEqual(3, len(shots))
        self.assertFalse(shots[0]["referenceGuided"])
        self.assertFalse(shots[0]["subjectAnchorGuided"])
        self.assertEqual("text-only", shots[0]["referenceSource"])
        for index in (1, 2):
            self.assertTrue(shots[index]["referenceGuided"])
            self.assertTrue(shots[index]["subjectAnchorGuided"])
            self.assertEqual("previous-shot-final-frame", shots[index]["referenceSource"])
            self.assertEqual("first-shot-first-frame", shots[index]["subjectAnchorSource"])
            self.assertEqual("persistent-secondary-reference", shots[index]["subjectAnchorRole"])
            self.assertEqual(0.85, shots[index]["referenceStrength"])
            self.assertEqual(0.20, shots[index]["subjectAnchorStrength"])
            self.assertEqual("separate-end-keyframe", shots[index]["subjectAnchorMode"])
            graph = ComfyHandler.prompts[index]
            guide = graph["content_engine_ltx_reference"]
            self.assertEqual("ContentEngineLTXVStructureGuideCPU", guide["class_type"])
            self.assertEqual(0.85, guide["inputs"]["strength"])
            self.assertEqual(0.20, guide["inputs"]["subject_anchor_strength"])
            self.assertEqual(["content_engine_subject_anchor_image", 0], guide["inputs"]["subject_anchor"])
            crop = graph["content_engine_ltx_crop_guides"]
            self.assertEqual("LTXVCropGuides", crop["class_type"])
            self.assertEqual(["9", 0], crop["inputs"]["latent"])
            self.assertEqual(["content_engine_ltx_crop_guides", 2], graph["10"]["inputs"]["samples"])
        self.assertNotIn("content_engine_ltx_reference", ComfyHandler.prompts[0])
        self.assertTrue((self.root / "frames" / "continuity-02.png").exists())
        self.assertTrue((self.root / "frames" / "subject-anchor.png").exists())
        self.assertEqual(4, len(ComfyHandler.uploads))
        uploaded_pixels = [body.split(b"\r\n\r\n", 1)[1].rsplit(b"\r\n--", 1)[0] for body in ComfyHandler.uploads]
        self.assertNotEqual(uploaded_pixels[0], uploaded_pixels[1])
        self.assertNotEqual(uploaded_pixels[2], uploaded_pixels[3])
        self.assertEqual(uploaded_pixels[1], uploaded_pixels[3])
        self.assertEqual(3, len(ComfyHandler.prompts))
        self.assertAlmostEqual(3.0, result["media"]["durationSeconds"], delta=0.1)
        self.assertTrue(result["media"]["seamBlending"])
        self.assertEqual(6, result["media"]["seamFrames"])
        report = json.loads((self.root / "continuity-report.json").read_text(encoding="utf-8"))
        self.assertEqual("content-engine/continuity-v1", report["schema"])
        self.assertEqual(0.85, report["referenceStrength"])
        self.assertEqual(0.20, report["subjectAnchorStrength"])
        self.assertIsNone(report["subjectAnchorAsset"])
        self.assertTrue(report["seamBlending"])
        self.assertEqual(3, len(report["shots"]))
        self.assertTrue(all(shot["temporal"]["analyzedPairs"] > 0 for shot in report["shots"]))
        self.assertEqual(2, len(report["boundaries"]))
        self.assertTrue(all("temporalMotion" in boundary for boundary in report["boundaries"]))
        self.assertEqual("continuity-report.json", result["media"]["continuityReportName"])
        manifest = json.loads((self.root / "content-machine.json").read_text(encoding="utf-8"))
        self.assertEqual("continuity-report.json", manifest["assets"]["continuityReport"])


    def test_per_shot_camera_contract_seed_and_continuity_modes(self):
        fixture = self.root / "fixture.mp4"
        subprocess.run([
            FFmpeg(PROJECT).binary, "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi",
            "-i", "testsrc2=size=384x256:rate=24", "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(fixture),
        ], check=True)
        ComfyHandler.video_bytes = fixture.read_bytes()
        spec = ProductionSpec.from_dict({
            "prompt": "A crimson yacht with white sails crosses detailed turquoise water",
            "aspectRatio": "16:9", "duration": 3, "quality": "draft",
            "videoMode": "ai-video", "videoProvider": "comfy", "providerFallback": False,
        })
        with patch.dict(os.environ, self.environment):
            planned = ContentEngine(PROJECT).plan(self.root, spec)["package"]
            planned["shots"][0]["seed"] = 777
            planned["shots"][1].update(continuity_mode="text-only")
            planned["shots"][2].update(
                continuity_mode="previous-only", shot_size="aerial", camera_angle="three-quarter rear",
                subject_placement="lower-right quadrant", screen_direction="right-to-left",
            )
            result = ContentEngine(PROJECT).render(self.root, spec, planned)
        shots = result["media"]["aiVideoShots"]
        self.assertEqual(777, shots[0]["generationSeed"])
        self.assertEqual("text-only", shots[1]["referenceSource"])
        self.assertEqual("text-only", shots[1]["continuityMode"])
        self.assertFalse(shots[1]["referenceGuided"])
        self.assertEqual("previous-only", shots[2]["continuityMode"])
        self.assertEqual("previous-shot-final-frame", shots[2]["referenceSource"])
        self.assertFalse(shots[2]["subjectAnchorGuided"])
        self.assertIn("aerial shot", shots[2]["cameraDirection"])
        self.assertIn("three-quarter rear view", shots[2]["cameraDirection"])
        self.assertIn("lower-right quadrant", shots[2]["cameraDirection"])
        self.assertIn("right-to-left", shots[2]["cameraDirection"])
        self.assertEqual(64, len(shots[2]["directionSha256"]))
        report = json.loads((self.root / "continuity-report.json").read_text(encoding="utf-8"))
        self.assertEqual("intentional-cut", report["boundaries"][0]["status"])
        self.assertNotIn("content_engine_ltx_reference", ComfyHandler.prompts[1])
        serialized = json.dumps(ComfyHandler.prompts[2])
        self.assertIn("CAMERA CONTRACT", serialized)
        self.assertIn("Do not substitute a frontal view", serialized)


if __name__ == "__main__":
    unittest.main()
