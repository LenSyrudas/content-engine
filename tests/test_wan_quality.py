import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from content_engine.ffmpeg import FFmpeg
from content_engine.llm import LLMClient
from content_engine.models import ProductionSpec
from content_engine.pipeline import ContentEngine
from content_engine.render import CinematicRenderer
from content_engine.wan_quality import choose_take
from content_engine.wan_story import direct, story_beats


ROOT = Path(__file__).resolve().parents[1]


class WanQualityTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.job = Path(temporary.name)
        self.spec = ProductionSpec.from_dict({
            "prompt": "A dancer steps forward. She turns to the left.", "duration": 6,
            "videoMode": "ai-video", "videoProvider": "comfy", "videoModel": "wan22",
            "autoRetake": True, "quality": "draft", "aspectRatio": "16:9",
            "subjectAnchorStrength": 0, "referenceStrength": 1,
        })
        self.ffmpeg = FFmpeg(ROOT).binary
        self.movies = {}
        pan = "smptebars=size=640x180:rate=24,crop=320:180:x=2*n:y=0"
        for name, pattern in [("still", "color=c=red:s=320x180:r=24"),
                              ("moving", pan),
                              ("continued", pan + ",trim=start_frame=67,setpts=PTS-STARTPTS")]:
            target = self.job / f"{name}.mp4"
            subprocess.run([self.ffmpeg, "-v", "error", "-f", "lavfi", "-i", pattern,
                            "-frames:v", "77", "-c:v", "libx264", str(target)], check=True)
            self.movies[name] = target.read_bytes()

    def test_frozen_take_is_replaced_before_next_shot(self):
        calls = []

        def fake_wan(_, prompt, ratio, duration, target, reference, progress, task, **options):
            calls.append((options["seed"], task, options["motion_context_frames"]))
            if reference:
                self.assertEqual(reference.read_bytes(), expected.read_bytes())
            target.write_bytes(self.movies["continued" if reference else "moving" if len(calls) > 1 else "still"])
            return {"model": "Wan 2.2 TI2V-5B", "referenceGuided": bool(reference),
                    "motionContextFrames": options["motion_context_frames"]}

        engine = ContentEngine(ROOT)
        with patch.dict("os.environ", {"CONTENT_MACHINE_LLM_BASE_URL": ""}):
            plan = engine.plan(self.job, self.spec)["package"]
        expected = self.job / "expected.png"
        CinematicRenderer(ROOT)._wan_context(self.job / "moving.mp4", self.spec_shot(), expected)
        with patch("content_engine.comfy.ComfyUIClient.generate_video", fake_wan):
            result = engine.render(self.job, self.spec, plan)
        self.assertEqual([c[2] for c in calls], [0, 0, 5])
        self.assertNotEqual(calls[0][0], calls[1][0])
        self.assertNotEqual(calls[0][1], calls[1][1])
        self.assertEqual(result["media"]["qualityReviews"][0]["selectedTake"], 2)
        self.assertEqual(result["media"]["aiVideoShots"][0]["generationSeed"], calls[1][0])
        self.assertEqual(result["media"]["durationSeconds"], 6)

    def spec_shot(self):
        with patch.dict("os.environ", {"CONTENT_MACHINE_LLM_BASE_URL": ""}):
            return direct(self.spec, {"beats": story_beats(self.spec)}, [], LLMClient())[0][0]

    def test_visual_retry_retains_better_original_and_resume_reuses_it(self):
        self.spec.vision_model = "test-vision"
        shot = self.spec_shot()
        prompts = []

        def generate(prompt, target, task, seed):
            prompts.append(prompt)
            target.write_bytes(self.movies["moving" if len(prompts) == 1 else "still"])
            return {"model": "Wan 2.2 TI2V-5B"}

        def run(resume):
            return choose_take(self.ffmpeg, self.spec, shot, self.job / "winner.mp4", self.job / "shot.task.json",
                               "Dance", None, 0, generate, lambda _: None, resume)

        verdict = {"severity": "major", "actionMatches": True, "actionScore": 8, "physicsScore": 4, "observation": "Foot clips.",
                   "correction": "Plant both feet on the floor."}
        with patch.object(LLMClient, "local_story", return_value=verdict) as reviewer:
            first = run(False)
            resumed = run(True)
        self.assertEqual(reviewer.call_count, 2)
        self.assertEqual(len(prompts), 2)
        self.assertIn(verdict["correction"], prompts[1])
        self.assertEqual(first, resumed)
        self.assertEqual(first[0]["qualityReview"]["selectedTake"], 1)
        self.assertEqual(first[0]["qualityReview"]["status"], "review")
        self.assertEqual((self.job / "winner.mp4").read_bytes(), self.movies["moving"])

    def test_story_model_develops_premise_and_directs(self):
        self.spec.wan_writer = "test-qwen"
        responses = [
            {"title": "The Turn", "story": {"setup": "Entrance", "ending": "Turn"},
             "identity": {"wardrobe": "Blue dress"}, "geography": "Wooden floor"},
            {"shots": [
                {"motion": "Step. " * 48 + "Plant the left foot.", "visual_prompt": "A dancer", "camera": "Fixed",
                 "end_state": "The dancer balances on the left foot."},
                {"motion": "Turn", "visual_prompt": "Already finished turning", "camera": "Fixed",
                 "end_state": "The dancer faces the audience."},
            ]},
        ]
        with patch.dict("os.environ", {"CONTENT_MACHINE_LLM_BASE_URL": ""}), \
                patch.object(LLMClient, "local_story", side_effect=responses) as writer:
            plan = ContentEngine(ROOT).plan(self.job, self.spec)["package"]
        self.assertEqual([call.args[0] for call in writer.call_args_list], ["test-qwen", "test-qwen"])
        self.assertEqual(json.loads(writer.call_args_list[1].args[2])["story"], "Entrance Turn")
        self.assertTrue(all("Blue dress" in shot["visual_prompt"] for shot in plan["shots"]))
        self.assertIn("Plant the left foot.", plan["shots"][0]["motion"])
        self.assertIn("balances on the left foot", plan["shots"][1]["visual_prompt"])
        self.assertNotIn("finished turning", plan["shots"][1]["visual_prompt"])

    def test_two_major_mismatches_choose_the_more_natural_take_but_keep_review_flag(self):
        self.spec.vision_model = "test-vision"
        def generate(prompt, target, task, seed):
            target.write_bytes(self.movies["moving"])
            return {}

        grades = [{"severity": "major", "actionMatches": False, "actionScore": action,
                   "physicsScore": physics, "observation": "Missed step", "correction": "Complete the turn."}
                  for action, physics in [(1, 2), (6, 7)]]
        with patch.object(LLMClient, "local_story", side_effect=grades):
            details, _, _ = choose_take(self.ffmpeg, self.spec, self.spec_shot(), self.job / "winner.mp4",
                                        self.job / "shot.task.json", "Dance", None, 0, generate, lambda _: None, False)
        self.assertEqual(details["qualityReview"]["selectedTake"], 2)
        self.assertEqual(details["qualityReview"]["status"], "review")

    def test_tied_visual_scores_compare_both_takes_before_continuing(self):
        self.spec.vision_model = "test-vision"
        def generate(prompt, target, task, seed):
            target.write_bytes(self.movies["moving"])
            return {}

        grade = {"severity": "major", "actionMatches": False, "actionScore": 3, "physicsScore": 8}
        pair = {"preferred": 2, "observation": "Second take gets further through the turn."}
        with patch.object(LLMClient, "local_story", side_effect=[grade, grade, pair]) as vision:
            details, _, seed = choose_take(self.ffmpeg, self.spec, self.spec_shot(), self.job / "winner.mp4",
                                          self.job / "shot.task.json", "Dance", None, 0, generate, lambda _: None, False)
        review = details["qualityReview"]
        self.assertEqual(vision.call_count, 3)
        self.assertEqual(review["comparison"], pair)
        self.assertEqual(review["selectedTake"], 2)
        self.assertEqual(seed, review["takes"][1]["seed"])

    def test_half_completed_walk_triggers_another_take_even_if_reviewer_says_minor(self):
        self.spec.vision_model = "test-vision"
        def generate(prompt, target, task, seed):
            target.write_bytes(self.movies["moving"])
            return {}

        partial = {"severity": "minor", "actionMatches": True, "actionScore": 5, "physicsScore": 9,
                   "observation": "Her feet stay near the same plank.", "correction": "Keep walking right."}
        complete = {**partial, "actionScore": 9, "observation": "She strides to the edge."}
        with patch.object(LLMClient, "local_story", side_effect=[partial, complete]):
            details, _, _ = choose_take(self.ffmpeg, self.spec, self.spec_shot(), self.job / "winner.mp4",
                                        self.job / "shot.task.json", "Walk along the dock", None, 0, generate, lambda _: None, False)
        self.assertEqual(details["qualityReview"]["selectedTake"], 2)
        self.assertEqual(details["qualityReview"]["status"], "pass")
