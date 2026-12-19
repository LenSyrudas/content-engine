from __future__ import annotations

import json
from pathlib import Path
import sys
import tempfile
import unittest

PROJECT = Path(__file__).resolve().parents[1]
SERIES = PROJECT / "productions" / "The-Long-Way-Out"
sys.path.insert(0, str(SERIES))

try:
    import produce_generated_series as production  # noqa: E402
    import apply_episode01_editorial_corrections as editorial  # noqa: E402
    FIXTURE_ERROR: Exception | None = None
except ImportError as exc:  # pragma: no cover - depends on local fixture presence
    production = None  # type: ignore[assignment]
    editorial = None  # type: ignore[assignment]
    FIXTURE_ERROR = exc


def setUpModule() -> None:
    if FIXTURE_ERROR is not None:
        raise unittest.SkipTest(
            f"Production fixture 'productions/The-Long-Way-Out' is not present in this "
            f"checkout (it is intentionally not committed to the public repository). "
            f"Original error: {FIXTURE_ERROR}"
        )


class FakeAnchorClient:
    timeout = 1

    def __init__(self) -> None:
        self.calls = 0

    def _image_workflow(self, checkpoint: str) -> dict:
        return production.ComfyUIClient()._image_workflow(checkpoint)

    def _run(self, workflow: dict, replacements: dict, timeout: int, progress, checkpoint) -> dict:
        self.calls += 1
        self.workflow = workflow
        self.replacements = replacements
        return {"filename": f"anchor-{self.calls}.png"}

    def _download(self, item: dict, target: Path) -> None:
        shade = 30 + self.calls * 10
        production.Image.new("RGB", (768, 512), (shade, 40, 48)).save(target)


def write_motion_inspection(native: Path, passed: bool = True) -> None:
    native.parent.mkdir(parents=True, exist_ok=True)
    native.write_bytes(b"native-video")
    native.with_suffix(".inspection.json").write_text(json.dumps({
        "video": str(native.resolve()), "technicalMotionDetected": passed,
    }), encoding="utf-8")


class GeneratedSeriesTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_root = PROJECT / "tests" / ".tmp"
        self.temp_root.mkdir(exist_ok=True)

    def test_character_anchor_seeds_are_stable(self) -> None:
        self.assertEqual(production.anchor_seed("Malik Brooks walks outside", 99), 731001)
        self.assertEqual(production.anchor_seed("Jalen Brooks drives", 99), 731002)
        self.assertEqual(production.anchor_seed("An empty loading dock", 99), 99)

    def test_anchor_cache_requires_prompt_seed_style_and_hash(self) -> None:
        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            target = Path(directory) / "anchor.png"
            client = FakeAnchorClient()
            prompt = "Malik Brooks walks through a clearly lit industrial loading dock with a tool bag."
            first = production.generate_anchor(client, prompt, target, 731001)
            self.assertEqual(first["status"], "generated")
            self.assertEqual(client.calls, 1)
            second = production.generate_anchor(client, prompt, target, 731001)
            self.assertEqual(second["status"], "reused")
            self.assertEqual(client.calls, 1)
            third = production.generate_anchor(client, prompt + " Morning light.", target, 731001)
            self.assertEqual(third["status"], "generated")
            self.assertEqual(client.calls, 2)
            metadata = json.loads(target.with_suffix(".anchor.json").read_text(encoding="utf-8"))
            self.assertEqual(metadata["prompt"], prompt + " Morning light.")
            self.assertEqual(metadata["sha256"], production.sha256(target))

    def test_reference_quality_sampler_is_recorded_and_cache_isolated(self) -> None:
        from unittest.mock import patch

        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            target = Path(directory) / "quality-anchor.png"
            client = FakeAnchorClient()
            prompt = "A dark-skinned hand lifting a white mug above a yellow note on a wooden counter."
            with patch.dict(production.os.environ, {"CONTENT_ENGINE_REFERENCE_QUALITY": "dpmpp"}):
                record = production.generate_anchor(client, prompt, target, 42)
                self.assertEqual(record["samplerProfile"], "dpmpp-24-step")
                self.assertEqual(client.workflow["3"]["inputs"]["steps"], 24)
                self.assertEqual(client.workflow["3"]["inputs"]["cfg"], 6.5)
                self.assertEqual(client.workflow["3"]["inputs"]["sampler_name"], "dpmpp_2m")
            standard = production.generate_anchor(client, prompt, target, 42)
            self.assertEqual(standard["samplerProfile"], "lcm-6-step")
            self.assertEqual(client.calls, 2)

    def test_realistic_reference_uses_external_vae_and_isolated_cache(self) -> None:
        from unittest.mock import patch

        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            target = Path(directory) / "realistic-anchor.png"
            client = FakeAnchorClient()
            prompt = "A dark-skinned hand pressing a yellow note beside a white mug on a wooden counter."
            with patch.dict(production.os.environ, {"CONTENT_ENGINE_REFERENCE_QUALITY": "realistic"}):
                record = production.generate_anchor(client, prompt, target, 42)
                self.assertEqual(record["samplerProfile"], "realistic-28-step")
                self.assertEqual(record["checkpoint"], production.REALISTIC_REFERENCE_CHECKPOINT)
                self.assertEqual(record["vae"], production.REALISTIC_REFERENCE_VAE)
                self.assertEqual(client.workflow["1"]["inputs"]["ckpt_name"], production.REALISTIC_REFERENCE_CHECKPOINT)
                self.assertEqual(client.workflow["8"]["class_type"], "VAELoader")
                self.assertEqual(client.workflow["6"]["inputs"]["vae"], ["8", 0])
                self.assertEqual(client.workflow["3"]["inputs"]["steps"], 28)
                self.assertEqual(client.workflow["3"]["inputs"]["cfg"], 6.5)
                self.assertEqual(client.workflow["3"]["inputs"]["sampler_name"], "dpmpp_2m")
                self.assertEqual(client.workflow["3"]["inputs"]["scheduler"], "karras")
            standard = production.generate_anchor(client, prompt, target, 42)
            self.assertEqual(standard["samplerProfile"], "lcm-6-step")
            self.assertEqual(client.calls, 2)

    def test_direction_validation_requires_every_native_shot(self) -> None:
        prompt = "Malik Brooks walks through the loading dock and places his canvas tool bag beside the time clock."
        data = {"anchorPrompt": prompt, "segments": [{"prompt": prompt} for _ in range(6)]}
        validated = production.validate_directions(data, 1, 6)
        self.assertEqual(len(validated["segments"]), 6)
        with self.assertRaisesRegex(ValueError, "exactly 3"):
            production.validate_directions(data, 1, 3)

    def test_direction_generation_retries_invalid_shot_count(self) -> None:
        from unittest.mock import patch

        prompt = "Malik Brooks walks slowly through the industrial loading dock beneath amber lamps, carrying his canvas tool bag."
        invalid = {"message": {"content": json.dumps({"anchorPrompt": prompt, "segments": [{"prompt": prompt} for _ in range(5)]})}, "eval_count": 10}
        valid = {"message": {"content": json.dumps({"anchorPrompt": prompt, "segments": [{"prompt": prompt} for _ in range(6)]})}, "eval_count": 20}
        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            destination = Path(directory) / "scene-02.json"
            with patch.object(production, "request_ollama", side_effect=[invalid, valid]) as request, patch.object(production, "log"):
                result = production.directions_for(
                    production.BIBLE["episodes"][1], {"narration": "A test scene."}, 2, destination, 6, 5,
                )
            self.assertEqual(request.call_count, 2)
            self.assertEqual(result["generation"]["directionAttempts"], 2)
            self.assertEqual(len(result["segments"]), 6)
            self.assertTrue(destination.is_file())

    def test_two_person_reference_never_collides_with_solo_reference(self) -> None:
        solo = production.infer_reference_key("Malik Brooks sits at the kitchen table alone.")
        together = production.infer_reference_key("Malik Brooks and Jalen Brooks sit at the kitchen table together.")
        self.assertEqual(solo, "malik-brooks-kitchen")
        self.assertEqual(together, "malik-jalen-brooks-kitchen")
        self.assertNotEqual(solo, together)

    def test_object_only_shots_use_specific_object_or_location_references(self) -> None:
        dashboard = "A tight close-up of the fuel gauge on the dashboard, with the needle resting near empty."
        self.assertEqual(production.clean_reference_key("fuel-gauge", dashboard), "object-fuel-gauge")
        self.assertEqual(production.clean_reference_key(None, dashboard), "object-delivery-van")
        envelopes = "A handwritten past-due envelope rests on a scratched wooden table under a warm practical lamp."
        self.assertEqual(production.clean_reference_key("past-due-envelopes", envelopes), "object-past-due-envelopes")
        self.assertEqual(production.identity_for(dashboard), "")
        self.assertEqual(production.style_for(dashboard), production.OBJECT_STYLE)
        self.assertIn("people", production.negative_prompt(dashboard))

    def test_hand_closeups_do_not_reuse_character_portraits(self) -> None:
        prompt = "Extreme close-up of Malik Brooks' right hand holding a pen over a notebook in the kitchen, no face visible."
        self.assertTrue(production.hand_detail(prompt))
        self.assertEqual(production.clean_reference_key("malik-brooks-kitchen", prompt), "malik-brooks-kitchen-hands")
        self.assertIn("only the hand", production.identity_for(prompt))
        self.assertNotIn("short fade", production.identity_for(prompt))
        self.assertEqual(production.style_for(prompt), production.OBJECT_STYLE)
        self.assertIn("face", production.negative_prompt(prompt))
        facial = "Close-up of Malik Brooks' face while his hand rests on a kitchen table."
        self.assertFalse(production.hand_detail(facial))
        self.assertEqual(production.clean_reference_key("malik-brooks-kitchen", facial), "malik-brooks-kitchen")

    def test_exclusion_lists_do_not_turn_face_shots_into_hand_shots(self) -> None:
        prompt = editorial.REVIEW_V15[(4, 5)][0]
        self.assertFalse(production.hand_detail(prompt))
        self.assertEqual(production.style_for(prompt), production.STYLE)
        self.assertIn("short fade", production.identity_for(prompt))
        self.assertNotIn("only the hand", production.identity_for(prompt))
        negative = production.negative_prompt(prompt)
        self.assertNotIn("face, portrait, full body", negative)
        hand_prompt = "Macro close-up of Malik Brooks' hand holding a pen, no face or other person visible."
        self.assertTrue(production.hand_detail(hand_prompt))
        self.assertIn("only the hand", production.identity_for(hand_prompt))

    def test_top_down_hand_prompt_does_not_negate_the_requested_hand(self) -> None:
        prompt = production.CANONICAL_REFERENCES["object-wall-calendar-v4"]
        negative = production.negative_prompt(prompt)
        self.assertTrue(production.hand_detail(prompt))
        self.assertNotIn("hands, fingers", negative)
        self.assertIn("face, portrait", negative)
        self.assertIn("numbers, numerals, digits", negative)

    def test_v55_targeted_count_exclusions_do_not_change_prior_shots(self) -> None:
        for shot in (1, 3, 6):
            prompt = editorial.REVIEW_V55[(6, shot)][0]
            negative = production.negative_prompt(prompt)
            self.assertIn("second hand", negative)
            self.assertIn("additional arm", negative)
        for shot in (4, 5):
            prompt = editorial.REVIEW_V55[(6, shot)][0]
            negative = production.negative_prompt(prompt)
            self.assertIn("duplicate person", negative)
            self.assertIn("reflection", negative)
        prior = production.negative_prompt(editorial.REVIEW_V54[(5, 4)][0])
        self.assertNotIn("second hand", prior)

    def test_v56_object_inserts_and_empty_hands_have_targeted_exclusions(self) -> None:
        for shot in (1, 3, 6):
            prompt = editorial.REVIEW_V56[(6, shot)][0]
            negative = production.negative_prompt(prompt)
            self.assertTrue(production.object_detail(prompt))
            self.assertIn("people", negative)
            self.assertIn("hands, fingers", negative)
        walking = production.negative_prompt(editorial.REVIEW_V56[(6, 4)][0])
        self.assertIn("duplicate person", walking)
        self.assertIn("paper, papers, book, documents", walking)

    def test_negated_hand_actions_and_explicit_props_route_correctly(self) -> None:
        facial = (
            "Medium close-up of Malik Brooks in the Brooks kitchen looking down with a serious expression. "
            "His close-trimmed beard and faded navy jacket are clearly visible under soft amber light, "
            "no hand action, 85mm lens, fixed camera."
        )
        self.assertFalse(production.hand_detail(facial))
        self.assertEqual(
            production.clean_reference_key("malik-brooks-kitchen-hands", facial), "malik-brooks-kitchen",
        )
        scanner = (
            "Extreme close-up of the biometric scanner as its amber display changes to a check symbol, "
            "with Malik Brooks' thumb withdrawing from the glass. No readable lettering, no face, fixed camera."
        )
        self.assertEqual(
            production.clean_reference_key("biometric-scanner-display", scanner), "object-biometric-scanner-display",
        )
        workshop_face = (
            "Close-up of Malik Brooks' face listening intently, with warm task light on his navy jacket, "
            "no hand action, fixed camera."
        )
        self.assertEqual(
            production.clean_reference_key("malik-second-shift-workshop", workshop_face),
            "malik-second-shift-workshop",
        )

    def test_reference_preflight_rejects_cross_scene_prompt_overwrites(self) -> None:
        directions = {
            1: {"segments": [{"prompt": "A hand opens the parts drawer.", "referenceKey": "object-parts-drawer"}]},
            2: {"segments": [{"prompt": "A hand closes a different drawer.", "referenceKey": "object-parts-drawer"}]},
        }
        self.assertEqual(
            production.reference_cache_conflicts(directions),
            [{"referenceKey": "object-parts-drawer", "promptVariants": 2}],
        )
        directions[2]["segments"][0]["prompt"] = directions[1]["segments"][0]["prompt"]
        self.assertEqual(production.reference_cache_conflicts(directions), [])
        directions[1]["segments"][0]["referenceKey"] = "object-wall-calendar-v2"
        directions[2]["segments"][0]["referenceKey"] = "object-wall-calendar-v2"
        directions[2]["segments"][0]["prompt"] = "A canonical calendar can be shared across reviewed actions."
        self.assertEqual(production.reference_cache_conflicts(directions), [])

    def test_visual_review_replacements_have_canonical_prompts(self) -> None:
        mappings = (
            editorial.SHARED_REFERENCE_REPLACEMENTS_V6,
            editorial.SHARED_REFERENCE_REPLACEMENTS_V7,
            editorial.SHARED_REFERENCE_REPLACEMENTS_V8,
            editorial.SHOT_REFERENCE_CORRECTIONS_V6,
            editorial.SHOT_REFERENCE_CORRECTIONS_V7,
            editorial.SHOT_REFERENCE_CORRECTIONS_V8,
        )
        replacement_keys = {
            key for mapping in mappings for key in mapping.values()
        } | set(editorial.CANDIDATE_REFERENCE_KEYS)
        self.assertGreaterEqual(len(replacement_keys), 35)
        for key in sorted(replacement_keys):
            with self.subTest(key=key):
                prompt = production.CANONICAL_REFERENCES[key]
                self.assertEqual(production.clean_reference_key(key, prompt), key)
                self.assertEqual(production.reference_prompt(key, "ignored action"), prompt)

    def test_exact_story_headlines_are_not_duplicated_in_branding(self) -> None:
        self.assertTrue(production.duplicate_story_headline(2, "Clock Out"))
        self.assertTrue(production.duplicate_story_headline(4, "PAST DUE"))
        self.assertTrue(production.duplicate_story_headline(20, "Second Shift Repair"))
        self.assertFalse(production.duplicate_story_headline(8, "Dead Pump, Live Hope"))
        self.assertFalse(production.duplicate_story_headline(11, "Fair Price, First Step"))

    def test_reviewed_versioned_references_are_not_rewritten(self) -> None:
        hand_keys = (
            "jalen-delivery-van-hands-v2", "object-wall-calendar-v2", "jalen-brooks-kitchen-hands-v2",
            "maya-location-hands-v2", "object-yellow-note-mug-v2", "elena-brooks-kitchen-hands-v2",
            "malik-brooks-kitchen-hands-v2", "malik-second-shift-workshop-hands-v2",
            "object-handshake-brooks-kitchen-v2", "object-wall-calendar-v3",
            "jalen-brooks-kitchen-hands-v3", "object-checking-statements-table-v3",
            "object-yellow-note-mug-v3", "elena-brooks-kitchen-hands-v3",
            "object-mismatched-mugs-v2", "object-brooks-kitchen-table-v2",
        )
        for key in hand_keys:
            with self.subTest(key=key):
                prompt = production.CANONICAL_REFERENCES[key]
                self.assertTrue(production.hand_detail(prompt))
                self.assertEqual(production.clean_reference_key(key, prompt), key)
                self.assertEqual(production.reference_prompt(key, "ignored action"), prompt)
        maya = "Close-up of Maya Brooks' hand folding yellow paper on the table, no face visible."
        elena = "Close-up of Elena Brooks' hand resting on the table, no face visible."
        self.assertIn("only one dark-brown hand", production.identity_for(maya))
        self.assertIn("only one dark-brown hand", production.identity_for(elena))
        seeds = {production.reference_seed(key, production.CANONICAL_REFERENCES[key], 701003) for key in hand_keys}
        self.assertEqual(len(seeds), len(hand_keys))
        self.assertEqual(production.reference_seed("jalen-delivery-van", "Jalen Brooks", 701003), 731102)

    def test_stove_and_ignition_corrections_have_targeted_safety_negatives(self) -> None:
        stove = production.CANONICAL_REFERENCES["object-stove-burner-v2"]
        ignition = production.CANONICAL_REFERENCES["object-ignition-key-v2"]
        self.assertIn("fire inside pot", production.negative_prompt(stove))
        self.assertIn("burning kitchen", production.negative_prompt(stove))
        self.assertIn("push start button", production.negative_prompt(ignition))
        self.assertIn("glowing ring", production.negative_prompt(ignition))

    def test_controlled_prop_reference_is_honest_cached_and_requires_no_comfy(self) -> None:
        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            previous_workspace = production.WORKSPACE
            production.WORKSPACE = Path(directory)
            try:
                key = "object-wall-calendar-v4"
                prompt = production.CANONICAL_REFERENCES[key]
                target, first = production.generate_shared_reference(None, key, prompt, 42)
                self.assertEqual(first["referenceKind"], "controlled-prop-artwork")
                self.assertEqual(first["status"], "generated")
                self.assertIn("deferred to native AI video", first["referencePoseIntent"])
                self.assertEqual(first["sha256"], production.sha256(target))
                _, second = production.generate_shared_reference(None, key, prompt, 42)
                self.assertEqual(second["status"], "reused")
                with production.Image.open(target) as image:
                    self.assertEqual(image.size, (768, 512))
            finally:
                production.WORKSPACE = previous_workspace

    def test_controlled_reference_video_conditioning_is_live_action_and_cache_sensitive(self) -> None:
        controlled = {"referenceKind": "controlled-prop-artwork"}
        ordinary = {"referenceKind": "ai-image"}
        prompt = "Photorealistic object-only close-up of two mugs with steam and no people or hands."
        self.assertEqual(production.reference_strength_for(controlled), 0.45)
        self.assertEqual(production.reference_strength_for(ordinary), 0.85)
        controlled_negative = production.video_negative_prompt(prompt, controlled)
        self.assertIn("cartoon", controlled_negative)
        self.assertIn("illustration", controlled_negative)
        self.assertNotIn("cartoon", production.video_negative_prompt(prompt, ordinary))

    def test_v10_rejects_failed_scene_four_native_shots(self) -> None:
        mug_prompt, mug_reference = editorial.REVIEW_V10[(4, 3)]
        malik_prompt, malik_reference = editorial.REVIEW_V10[(4, 5)]
        calendar_prompt, calendar_reference = editorial.REVIEW_V10[(4, 6)]
        self.assertIn("same short fade and close-trimmed beard", malik_prompt)
        self.assertIn("no hand movement", malik_prompt)
        self.assertFalse(production.hand_detail(malik_prompt))
        self.assertEqual(production.clean_reference_key(malik_reference, malik_prompt), "malik-brooks-kitchen")
        self.assertEqual(malik_reference, "malik-brooks-kitchen")
        self.assertIn("object-only", mug_prompt)
        self.assertIn("steam rises", mug_prompt)
        self.assertIn("no people, hands, faces", mug_prompt)
        self.assertNotIn("adult hand", mug_prompt.lower())
        self.assertEqual(mug_reference, "object-mismatched-mugs-v3")
        self.assertIn("exactly one dark-brown adult male hand", calendar_prompt)
        self.assertIn("no photograph, portrait, face, numbers", calendar_prompt)
        self.assertEqual(calendar_reference, "object-wall-calendar-v4")

    def test_v11_replaces_illustrated_mug_input_with_photographic_candidate(self) -> None:
        prompt, reference = editorial.REVIEW_V11[(4, 3)]
        self.assertEqual(reference, "object-mismatched-mugs-v5")
        self.assertEqual(editorial.SHOT_REFERENCE_CORRECTIONS_V11[(4, 3)], reference)
        self.assertIn("object-only", prompt)
        self.assertIn("no people, hands, faces", prompt)
        reference_prompt = production.CANONICAL_REFERENCES[reference]
        self.assertIn("Photorealistic top-down object photograph", reference_prompt)
        self.assertIn("No people, hands, faces", reference_prompt)
        self.assertNotIn("male hand", reference_prompt)

    def test_v12_keeps_scene_four_malik_shot_single_person_without_hands(self) -> None:
        prompt, reference = editorial.REVIEW_V12[(4, 5)]
        self.assertNotIn("Jalen", prompt)
        self.assertFalse(production.hand_detail(prompt))
        self.assertEqual(production.clean_reference_key(reference, prompt), "malik-brooks-kitchen")
        self.assertEqual(reference, "malik-brooks-kitchen")
        self.assertIn("Head-and-shoulders framing", prompt)
        self.assertIn("exactly one person", prompt)

    def test_v13_requires_visible_hand_and_completed_calendar_circle(self) -> None:
        prompt, reference = editorial.REVIEW_V13[(4, 6)]
        self.assertEqual(reference, "object-wall-calendar-v5")
        self.assertEqual(editorial.SHOT_REFERENCE_CORRECTIONS_V13[(4, 6)], reference)
        self.assertIn("one complete closed circle", prompt)
        self.assertIn("hand and marker tip remain visible", prompt)
        self.assertTrue(production.hand_detail(prompt))
        reference_prompt = production.CANONICAL_REFERENCES[reference]
        self.assertIn("Top-down photo", reference_prompt)
        self.assertIn("dark-skinned hand holds a red marker", reference_prompt)

    def test_v14_uses_native_text_to_video_without_rejected_references(self) -> None:
        for shot in (3, 6):
            self.assertEqual(editorial.SHOT_REFERENCE_CORRECTIONS_V14[(4, shot)], production.TEXT_TO_VIDEO_KEY)
        prompt = editorial.REVIEW_V13[(4, 6)][0]
        self.assertEqual(production.clean_reference_key("text-to-video", prompt), "text-to-video")
        native = {"referenceKind": "native-text-to-video"}
        self.assertIsNone(production.reference_strength_for(native))
        self.assertIn("illustration", production.video_negative_prompt(prompt, native))
        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            job = Path(directory) / "episode"
            directions = {"segments": [{"prompt": prompt, "referenceKey": "text-to-video"}]}
            references = production.prepare_scene_references(None, job, {"number": 1, "seed": 42}, directions)
            self.assertIsNone(references[0]["path"])
            self.assertEqual(references[0]["record"]["referenceKind"], "native-text-to-video")
            self.assertIsNone(references[0]["record"]["referenceSha256"])

    def test_v15_simplifies_native_props_and_derives_clean_malik_framing(self) -> None:
        mug_prompt, mug_reference = editorial.REVIEW_V15[(4, 3)]
        self.assertEqual(mug_reference, production.TEXT_TO_VIDEO_KEY)
        self.assertIn("exactly two glazed ceramic mugs", mug_prompt)
        self.assertIn("one off-white mug on the left and one deep-blue mug on the right", mug_prompt)
        self.assertIn("No hands, people, papers, envelopes, lettering or extra objects", mug_prompt)

        malik_prompt, malik_reference = editorial.REVIEW_V15[(4, 5)]
        self.assertEqual(malik_reference, "malik-brooks-kitchen-head-shoulders-v1")
        self.assertEqual(editorial.SHOT_REFERENCE_CORRECTIONS_V15[(4, 5)], malik_reference)
        self.assertIn("no chest, table, papers, arms or hands", malik_prompt)
        self.assertIn(malik_reference, production.CANONICAL_REFERENCES)
        derivative = production.DERIVED_REFERENCE_FINISHING[malik_reference]
        self.assertEqual(derivative["source"], "malik-brooks-kitchen.png")
        self.assertEqual(derivative["crop"], (190, 0, 565, 250))

        calendar_prompt, calendar_reference = editorial.REVIEW_V15[(4, 6)]
        self.assertEqual(calendar_reference, production.TEXT_TO_VIDEO_KEY)
        self.assertIn("one small fully closed red circle", calendar_prompt)
        self.assertIn("then lifts the marker away", calendar_prompt)
        self.assertIn("no existing marks, symbols, letters or numbers", calendar_prompt)

    def test_v16_reseeds_rejected_takes_and_preserves_face_direction(self) -> None:
        mug_prompt, mug_reference = editorial.REVIEW_V16[(4, 3)]
        self.assertEqual(mug_reference, production.TEXT_TO_VIDEO_KEY)
        self.assertIn("already stationary side by side", mug_prompt)
        self.assertIn("no objects enter or leave", mug_prompt)
        self.assertEqual(editorial.SHOT_GENERATION_SEEDS_V16[(4, 3)], 974413)

        malik_prompt, malik_reference = editorial.REVIEW_V16[(4, 5)]
        self.assertEqual(malik_reference, "malik-brooks-kitchen-head-shoulders-v1")
        self.assertFalse(production.hand_detail(malik_prompt))
        self.assertEqual(production.style_for(malik_prompt), production.STYLE)
        self.assertIn("no pan, tilt, zoom or downward reframing", malik_prompt)

        calendar_prompt, calendar_reference = editorial.REVIEW_V16[(4, 6)]
        self.assertEqual(calendar_reference, "object-wall-calendar-closed-circle-v8")
        self.assertEqual(editorial.SHOT_GENERATION_SEEDS_V16[(4, 6)], 974416)
        self.assertIn("one small fully closed red circle", calendar_prompt.lower())
        self.assertIn("then lifts the marker away", calendar_prompt)
        reference_prompt = production.CANONICAL_REFERENCES[calendar_reference]
        self.assertIn("Exactly one small thin fully closed red circle", reference_prompt)

        directions = {
            "segments": [{"prompt": calendar_prompt, "referenceKey": calendar_reference, "generationSeed": 974416}],
        }
        validated = production.validate_directions(directions, 4, 1)
        self.assertEqual(validated["segments"][0]["generationSeed"], 974416)
        self.assertEqual(
            production.generation_seed_for({"seed": 17441}, 6, validated["segments"][0]), 974416,
        )

    def test_v17_preserves_malik_and_limits_regeneration_to_two_prop_shots(self) -> None:
        self.assertEqual(editorial.REVIEW_V16[(4, 5)][1], "malik-brooks-kitchen-head-shoulders-v1")
        self.assertNotIn((4, 5), editorial.REVIEW_V17)

        mug_prompt, mug_reference = editorial.REVIEW_V17[(4, 3)]
        self.assertEqual(mug_reference, "object-mismatched-mugs-photo-v6")
        self.assertIn("drifting upward and changing shape continuously", mug_prompt)
        self.assertIn("mugs never move and are never touched", mug_prompt)
        self.assertEqual(editorial.SHOT_GENERATION_SEEDS_V17[(4, 3)], 974513)

        calendar_prompt, calendar_reference = editorial.REVIEW_V17[(4, 6)]
        self.assertEqual(calendar_reference, "object-wall-calendar-closed-circle-v8")
        self.assertIn("No drawing, no tracing and no new marks", calendar_prompt)
        self.assertIn("no second circle", calendar_prompt)
        self.assertEqual(editorial.SHOT_GENERATION_SEEDS_V17[(4, 6)], 974516)

    def test_v18_replaces_only_failed_scene02_shoulder_and_scanner_shots(self) -> None:
        self.assertEqual(set(editorial.REVIEW_V18), {(2, 3), (2, 5)})

        shoulder_prompt, shoulder_reference = editorial.REVIEW_V18[(2, 3)]
        self.assertEqual(shoulder_reference, "object-malik-loading-dock-shoulder-photo-v1")
        self.assertIn("one bare dark-brown adult male hand", shoulder_prompt)
        self.assertIn("No face, head, book, card, scanner", shoulder_prompt)
        self.assertIn(shoulder_reference, production.CANONICAL_REFERENCES)
        self.assertIn("Photographic native-frame composite", production.CANONICAL_REFERENCES[shoulder_reference])
        self.assertEqual(editorial.SHOT_GENERATION_SEEDS_V18[(2, 3)], 982303)

        scanner_prompt, scanner_reference = editorial.REVIEW_V18[(2, 5)]
        self.assertEqual(scanner_reference, production.TEXT_TO_VIDEO_KEY)
        self.assertIn("changes once from a simple amber scanning arc", scanner_prompt)
        self.assertIn("thumb withdraws from the scanner glass", scanner_prompt)
        self.assertEqual(editorial.SHOT_GENERATION_SEEDS_V18[(2, 5)], 982305)

    def test_v19_replaces_only_scene03_flat_fuel_gauge(self) -> None:
        self.assertEqual(set(editorial.REVIEW_V19), {(3, 1)})
        prompt, reference = editorial.REVIEW_V19[(3, 1)]
        self.assertEqual(reference, production.TEXT_TO_VIDEO_KEY)
        self.assertIn("realistic glass, plastic", prompt)
        self.assertIn("trembles subtly and settles farther into empty", prompt)
        self.assertIn("No hands, people, sleeves", prompt)
        self.assertEqual(editorial.SHOT_REFERENCE_CORRECTIONS_V19[(3, 1)], reference)
        self.assertEqual(editorial.SHOT_GENERATION_SEEDS_V19[(3, 1)], 983301)

    def test_v20_targets_scene02_identity_and_scanner_action_failures(self) -> None:
        self.assertEqual(set(editorial.REVIEW_V20), {(2, 3), (2, 5)})

        shoulder_prompt, shoulder_reference = editorial.REVIEW_V20[(2, 3)]
        self.assertEqual(shoulder_reference, production.TEXT_TO_VIDEO_KEY)
        self.assertIn("Only the hand, wrist and textured navy", shoulder_prompt)
        self.assertIn("No face, head, hair, torso", shoulder_prompt)
        self.assertEqual(editorial.SHOT_GENERATION_SEEDS_V20[(2, 3)], 994303)

        scanner_prompt, scanner_reference = editorial.REVIEW_V20[(2, 5)]
        self.assertEqual(scanner_reference, "object-biometric-scanner-photo-v1")
        self.assertIn("amber scanning arc", scanner_prompt)
        self.assertIn("hand exits downward", scanner_prompt)
        self.assertIn(scanner_reference, production.CANONICAL_REFERENCES)
        self.assertEqual(editorial.SHOT_GENERATION_SEEDS_V20[(2, 5)], 994305)

    def test_v21_cleans_native_gauge_and_regenerates_only_scene03_shot01(self) -> None:
        self.assertEqual(set(editorial.REVIEW_V21), {(3, 1)})
        prompt, reference = editorial.REVIEW_V21[(3, 1)]
        self.assertEqual(reference, "object-fuel-gauge-photo-v1")
        self.assertIn("needle in the conditioning image", prompt)
        self.assertIn("trembles subtly", prompt)
        self.assertIn("No hands, people, sleeves, numbers, tick marks", prompt)
        self.assertIn(reference, production.CANONICAL_REFERENCES)
        self.assertIn("Photographic native-frame cleanup", production.CANONICAL_REFERENCES[reference])
        self.assertEqual(editorial.SHOT_REFERENCE_CORRECTIONS_V21[(3, 1)], reference)
        self.assertEqual(editorial.SHOT_GENERATION_SEEDS_V21[(3, 1)], 995301)
        self.assertEqual(set(editorial.SHOT_GENERATION_SEEDS_V21), {(3, 1)})

    def test_v22_uses_reviewed_composites_for_only_scene02_shots03_and05(self) -> None:
        self.assertEqual(set(editorial.REVIEW_V22), {(2, 3), (2, 5)})
        shoulder_prompt, shoulder_reference = editorial.REVIEW_V22[(2, 3)]
        self.assertEqual(shoulder_reference, "object-malik-loading-dock-shoulder-photo-v2")
        self.assertIn("one slow small circular motion", shoulder_prompt)
        self.assertIn("No face, head, hair, torso, room, second hand", shoulder_prompt)
        self.assertIn(shoulder_reference, production.CANONICAL_REFERENCES)
        self.assertEqual(editorial.SHOT_GENERATION_SEEDS_V22[(2, 3)], 996303)

        scanner_prompt, scanner_reference = editorial.REVIEW_V22[(2, 5)]
        self.assertEqual(scanner_reference, "object-biometric-scanner-photo-v1")
        self.assertIn("reviewed conditioning image", scanner_prompt)
        self.assertIn("Only the scanner, hand and navy", scanner_prompt)
        self.assertEqual(editorial.SHOT_GENERATION_SEEDS_V22[(2, 5)], 996305)
        self.assertEqual(set(editorial.SHOT_GENERATION_SEEDS_V22), {(2, 3), (2, 5)})

    def test_v23_relaxes_only_scanner_conditioning_and_requires_completed_action(self) -> None:
        self.assertEqual(set(editorial.REVIEW_V23), {(2, 5)})
        prompt, reference = editorial.REVIEW_V23[(2, 5)]
        self.assertEqual(reference, "object-biometric-scanner-photo-v1")
        self.assertIn("one large simple amber checkmark", prompt)
        self.assertIn("hand moves downward out of frame", prompt)
        self.assertEqual(editorial.SHOT_GENERATION_SEEDS_V23[(2, 5)], 997305)
        self.assertEqual(editorial.SHOT_REFERENCE_STRENGTH_V23, {(2, 5): 0.65})
        directions = {
            "segments": [{
                "prompt": prompt, "referenceKey": reference,
                "generationSeed": 997305, "referenceStrength": 0.65,
            }],
        }
        validated = production.validate_directions(directions, 2, 1)
        segment = validated["segments"][0]
        self.assertEqual(segment["referenceStrength"], 0.65)
        metadata = {"referenceKind": "controlled-photographic-composite"}
        self.assertEqual(production.reference_strength_for(metadata, segment), 0.65)
        self.assertEqual(production.reference_strength_for(metadata), 0.85)
        directions["segments"][0]["referenceStrength"] = 0.0
        with self.assertRaises(ValueError):
            production.validate_directions(directions, 2, 1)

    def test_v24_requires_distinct_native_start_and_end_conditioning(self) -> None:
        from unittest.mock import patch

        self.assertEqual(set(editorial.REVIEW_V24), {(2, 5)})
        prompt, start_key = editorial.REVIEW_V24[(2, 5)]
        end_key = editorial.SHOT_END_REFERENCES_V24[(2, 5)]
        self.assertEqual(start_key, "object-biometric-scanner-photo-v1")
        self.assertEqual(end_key, "object-biometric-scanner-complete-photo-v1")
        self.assertIn(end_key, production.CANONICAL_REFERENCES)
        self.assertEqual(editorial.SHOT_GENERATION_SEEDS_V24, {(2, 5): 998305})
        self.assertEqual(editorial.SHOT_REFERENCE_STRENGTH_V24, {(2, 5): 0.85})
        self.assertEqual(editorial.SHOT_END_REFERENCE_STRENGTH_V24, {(2, 5): 1.0})
        directions = {
            "segments": [{
                "prompt": prompt, "referenceKey": start_key, "generationSeed": 998305,
                "referenceStrength": 0.85, "endReferenceKey": end_key, "endReferenceStrength": 1.0,
            }],
        }
        segment = production.validate_directions(directions, 2, 1)["segments"][0]
        self.assertEqual(segment["endReferenceKey"], end_key)
        self.assertEqual(production.end_reference_strength_for(segment), 1.0)
        self.assertIsNone(production.end_reference_strength_for({"referenceKey": start_key}))
        for invalid in (
            {"endReferenceKey": start_key},
            {"endReferenceKey": end_key, "endReferenceStrength": 0.0},
            {"endReferenceStrength": 1.0},
        ):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                production.validate_directions({
                    "segments": [{"prompt": prompt, "referenceKey": start_key, **invalid}],
                }, 2, 1)

        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            workspace = Path(directory)
            end = workspace / "references" / f"{end_key}.png"
            end.parent.mkdir(parents=True)
            end.write_bytes(b"conditioning-only-end-frame")
            with (
                patch.object(production, "WORKSPACE", workspace),
                patch.object(production, "generate_shared_reference", return_value=(end, {
                    "referenceKind": "controlled-photographic-composite", "referenceKey": end_key,
                })),
            ):
                bundle = production.prepare_scene_end_reference(
                    object(), workspace / "episode", {"number": 2, "seed": 42}, segment, 5,
                )
            self.assertEqual(bundle["path"], end)
            self.assertTrue(bundle["record"]["conditioningOnly"])
            self.assertTrue(bundle["record"]["notFootage"])
            self.assertEqual(bundle["record"]["referenceRole"], "native-end-frame-conditioning")

    def test_v24_native_end_frame_reaches_video_client_without_scene_fallback(self) -> None:
        from unittest.mock import patch

        class CaptureClient:
            def __init__(self) -> None:
                self.kwargs = None

            def generate_video(self, *args, **kwargs) -> dict:
                self.kwargs = kwargs
                args[3].write_bytes(b"native-video")
                return {"taskId": "native-task", "subjectAnchorGuided": True}

        prompt, start_key = editorial.REVIEW_V24[(2, 5)]
        end_key = editorial.SHOT_END_REFERENCES_V24[(2, 5)]
        segment = production.validate_directions({
            "segments": [{
                "prompt": prompt, "referenceKey": start_key, "generationSeed": 998305,
                "referenceStrength": 0.85, "endReferenceKey": end_key, "endReferenceStrength": 1.0,
            }],
        }, 2, 1)["segments"][0]
        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            workspace = Path(directory) / "workspace"
            start = workspace / "references" / f"{start_key}.png"
            end = workspace / "references" / f"{end_key}.png"
            start.parent.mkdir(parents=True)
            start.write_bytes(b"start")
            end.write_bytes(b"end")
            job = Path(directory) / "episode"
            native = job / "segments" / "scene-02" / "segment-01.mp4"
            args = production.argparse.Namespace(
                native_seconds=5, quality="cinema", model="ltx2b", width=512, height=320,
                device="cpu", attention="quad", segments=1,
            )
            client = CaptureClient()

            def fail_motion(*_args, **_kwargs) -> None:
                production.atomic_json(native.with_suffix(".inspection.json"), {
                    "video": str(native.resolve()), "videoSha256": production.sha256(native),
                    "technicalMotionDetected": False,
                })

            with (
                patch.object(production, "WORKSPACE", workspace),
                patch.object(production, "scene_complete", return_value=False),
                patch.object(production, "prepare_scene_references", return_value=[{
                    "path": start, "record": {"referenceKind": "controlled-photographic-composite"},
                }]),
                patch.object(production, "prepare_scene_end_reference", return_value={
                    "path": end, "record": {"referenceKind": "controlled-photographic-composite"},
                }),
                patch.object(production.subprocess, "run", side_effect=fail_motion),
            ):
                with self.assertRaisesRegex(RuntimeError, "failed native motion screening"):
                    production.generate_scene(
                        client, object(), job, {"episode": 1}, {"number": 2, "seed": 42},
                        {"segments": [segment]}, args,
                    )
            self.assertEqual(client.kwargs["subject_anchor"], end)
            self.assertEqual(client.kwargs["subject_anchor_strength"], 1.0)
            self.assertEqual(client.kwargs["reference_strength"], 0.85)
            record = production.json.loads(native.with_suffix(".json").read_text(encoding="utf-8"))
            self.assertTrue(record["nativeEndFrameGuided"])
            self.assertEqual(record["nativeInterpolationMode"], "native-start-end-frame")
            self.assertEqual(record["endReferenceKey"], end_key)
            self.assertFalse(record["fallbackUsed"])

    def test_v25_requires_distinct_native_midpoint_conditioning(self) -> None:
        from unittest.mock import patch

        self.assertEqual(set(editorial.REVIEW_V25), {(2, 5)})
        prompt, start_key = editorial.REVIEW_V25[(2, 5)]
        midpoint_key = editorial.SHOT_MIDPOINT_REFERENCES_V25[(2, 5)]
        end_key = editorial.SHOT_END_REFERENCES_V24[(2, 5)]
        self.assertEqual(midpoint_key, "object-biometric-scanner-midpoint-photo-v1")
        self.assertIn(midpoint_key, production.CANONICAL_REFERENCES)
        self.assertEqual(editorial.SHOT_GENERATION_SEEDS_V24, {(2, 5): 998305})
        self.assertEqual(editorial.SHOT_MIDPOINT_REFERENCE_STRENGTH_V25, {(2, 5): 1.0})
        directions = {
            "segments": [{
                "prompt": prompt, "referenceKey": start_key, "generationSeed": 998305,
                "referenceStrength": 0.85, "midpointReferenceKey": midpoint_key,
                "midpointReferenceStrength": 1.0, "endReferenceKey": end_key, "endReferenceStrength": 1.0,
            }],
        }
        segment = production.validate_directions(directions, 2, 1)["segments"][0]
        self.assertEqual(segment["midpointReferenceKey"], midpoint_key)
        self.assertEqual(production.midpoint_reference_strength_for(segment), 1.0)
        self.assertIsNone(production.midpoint_reference_strength_for({"referenceKey": start_key}))
        for invalid in (
            {"midpointReferenceKey": midpoint_key},
            {"midpointReferenceKey": start_key, "endReferenceKey": end_key},
            {"midpointReferenceKey": end_key, "endReferenceKey": end_key},
            {"midpointReferenceKey": midpoint_key, "midpointReferenceStrength": 0.0, "endReferenceKey": end_key},
            {"midpointReferenceStrength": 1.0, "endReferenceKey": end_key},
        ):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                production.validate_directions({
                    "segments": [{"prompt": prompt, "referenceKey": start_key, **invalid}],
                }, 2, 1)

        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            workspace = Path(directory)
            middle = workspace / "references" / f"{midpoint_key}.png"
            middle.parent.mkdir(parents=True)
            middle.write_bytes(b"conditioning-only-midpoint-frame")
            with (
                patch.object(production, "WORKSPACE", workspace),
                patch.object(production, "generate_shared_reference", return_value=(middle, {
                    "referenceKind": "controlled-photographic-composite", "referenceKey": midpoint_key,
                })),
            ):
                bundle = production.prepare_scene_midpoint_reference(
                    object(), workspace / "episode", {"number": 2, "seed": 42}, segment, 5,
                )
            self.assertEqual(bundle["path"], middle)
            self.assertTrue(bundle["record"]["conditioningOnly"])
            self.assertTrue(bundle["record"]["notFootage"])
            self.assertEqual(bundle["record"]["referenceRole"], "native-midpoint-frame-conditioning")

    def test_v25_native_midpoint_reaches_video_client_without_scene_fallback(self) -> None:
        from unittest.mock import patch

        class CaptureClient:
            def __init__(self) -> None:
                self.kwargs = None

            def generate_video(self, *args, **kwargs) -> dict:
                self.kwargs = kwargs
                args[3].write_bytes(b"native-video")
                return {"taskId": "native-task", "subjectAnchorGuided": True, "midpointGuided": True}

        prompt, start_key = editorial.REVIEW_V25[(2, 5)]
        midpoint_key = editorial.SHOT_MIDPOINT_REFERENCES_V25[(2, 5)]
        end_key = editorial.SHOT_END_REFERENCES_V24[(2, 5)]
        segment = production.validate_directions({
            "segments": [{
                "prompt": prompt, "referenceKey": start_key, "generationSeed": 998305,
                "referenceStrength": 0.85, "midpointReferenceKey": midpoint_key,
                "midpointReferenceStrength": 1.0, "endReferenceKey": end_key, "endReferenceStrength": 1.0,
            }],
        }, 2, 1)["segments"][0]
        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            workspace = Path(directory) / "workspace"
            start = workspace / "references" / f"{start_key}.png"
            middle = workspace / "references" / f"{midpoint_key}.png"
            end = workspace / "references" / f"{end_key}.png"
            start.parent.mkdir(parents=True)
            for path, content in ((start, b"start"), (middle, b"middle"), (end, b"end")):
                path.write_bytes(content)
            job = Path(directory) / "episode"
            native = job / "segments" / "scene-02" / "segment-01.mp4"
            args = production.argparse.Namespace(
                native_seconds=5, quality="cinema", model="ltx2b", width=512, height=320,
                device="cpu", attention="quad", segments=1,
            )
            client = CaptureClient()

            def fail_motion(*_args, **_kwargs) -> None:
                production.atomic_json(native.with_suffix(".inspection.json"), {
                    "video": str(native.resolve()), "videoSha256": production.sha256(native),
                    "technicalMotionDetected": False,
                })

            with (
                patch.object(production, "WORKSPACE", workspace),
                patch.object(production, "scene_complete", return_value=False),
                patch.object(production, "prepare_scene_references", return_value=[{
                    "path": start, "record": {"referenceKind": "controlled-photographic-composite"},
                }]),
                patch.object(production, "prepare_scene_midpoint_reference", return_value={
                    "path": middle, "record": {"referenceKind": "controlled-photographic-composite"},
                }),
                patch.object(production, "prepare_scene_end_reference", return_value={
                    "path": end, "record": {"referenceKind": "controlled-photographic-composite"},
                }),
                patch.object(production.subprocess, "run", side_effect=fail_motion),
            ):
                with self.assertRaisesRegex(RuntimeError, "failed native motion screening"):
                    production.generate_scene(
                        client, object(), job, {"episode": 1}, {"number": 2, "seed": 42},
                        {"segments": [segment]}, args,
                    )
            self.assertEqual(client.kwargs["midpoint_reference"], middle)
            self.assertEqual(client.kwargs["midpoint_strength"], 1.0)
            self.assertEqual(client.kwargs["subject_anchor"], end)
            self.assertEqual(client.kwargs["subject_anchor_strength"], 1.0)
            self.assertEqual(client.kwargs["reference_strength"], 0.85)
            record = production.json.loads(native.with_suffix(".json").read_text(encoding="utf-8"))
            self.assertTrue(record["nativeMidpointFrameGuided"])
            self.assertTrue(record["nativeEndFrameGuided"])
            self.assertEqual(record["nativeInterpolationMode"], "native-start-midpoint-end-frame")
            self.assertEqual(record["midpointReferenceKey"], midpoint_key)
            self.assertFalse(record["fallbackUsed"])

    def test_reference_state_audit_includes_native_end_frames(self) -> None:
        import contextlib
        import io
        from unittest.mock import patch
        import audit_reference_state as reference_audit

        start_key = "object-biometric-scanner-photo-v1"
        midpoint_key = "object-biometric-scanner-midpoint-photo-v1"
        end_key = "object-biometric-scanner-complete-photo-v1"
        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            root = Path(directory)
            directions = root / "directions"
            references = root / "references"
            directions.mkdir()
            references.mkdir()
            production.atomic_json(directions / "scene-02.json", {
                "segments": [
                    {"referenceKey": start_key},
                    {"referenceKey": start_key},
                    {"referenceKey": start_key},
                    {"referenceKey": start_key},
                    {"referenceKey": start_key, "midpointReferenceKey": midpoint_key, "endReferenceKey": end_key},
                ],
            })
            for key in (start_key, midpoint_key, end_key):
                (references / f"{key}.png").write_bytes(key.encode("utf-8"))
                production.atomic_json(references / f"{key}.anchor.json", {
                    "referenceKind": "controlled-photographic-composite",
                })
            output = io.StringIO()
            with (
                patch.object(reference_audit, "DIRECTIONS", directions),
                patch.object(reference_audit, "REFERENCES", references),
                contextlib.redirect_stdout(output),
            ):
                reference_audit.main()
            report = production.json.loads(output.getvalue())
            self.assertEqual(report["activeImageReferenceKeys"], 3)
            self.assertEqual(report["activeMidpointReferenceKeys"], 1)
            self.assertEqual(report["activeEndReferenceKeys"], 1)
            self.assertEqual(report["nativeStartEndFrameShots"], ["2:5"])
            self.assertEqual(report["nativeStartMidpointEndFrameShots"], ["2:5"])
            self.assertEqual(report["missingActiveReferences"], [])

    def test_reviewed_photo_composites_are_never_overwritten_by_reference_generation(self) -> None:
        from unittest.mock import patch

        key = "object-biometric-scanner-photo-v1"
        prompt = production.CANONICAL_REFERENCES[key]
        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            workspace = Path(directory)
            target = workspace / "references" / f"{key}.png"
            target.parent.mkdir(parents=True)
            target.write_bytes(b"reviewed-native-photo-composite")
            metadata = target.with_suffix(".anchor.json")
            production.atomic_json(metadata, {
                "status": "derived",
                "referenceStrategy": production.REFERENCE_STRATEGY,
                "referenceKey": key,
                "referenceKind": "controlled-photographic-composite",
                "notFootage": True,
                "sha256": production.sha256(target),
                "samplerProfile": production.reference_sampler_profile(),
                "seed": 737391,
                "prompt": prompt,
                "style": production.style_for(prompt),
                "identity": production.identity_for(prompt),
                "negativePrompt": "custom reviewed composite exclusions",
            })
            native_motion_prompt = "A different native-video action prompt must not replace the reviewed conditioning image."
            with patch.object(production, "WORKSPACE", workspace):
                cached_path, record = production.generate_shared_reference(None, key, native_motion_prompt, 999999)
            self.assertEqual(cached_path, target)
            self.assertEqual(record["status"], "reused")
            self.assertEqual(record["seed"], 737391)
            self.assertEqual(record["prompt"], prompt)
            self.assertEqual(target.read_bytes(), b"reviewed-native-photo-composite")

    def test_access_controlled_references_dispatch_to_access_props_not_mugs(self) -> None:
        from unittest.mock import patch
        import controlled_reference_props as controlled

        keys = {
            "object-malik-loading-dock-shoulder-hand-v2": "dock",
            "object-biometric-scanner-display-v2": "scanner",
            "object-fuel-gauge-tap-v3": "gauge",
        }
        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            with (
                patch.object(controlled, "draw_access_prop") as access,
                patch.object(controlled, "draw_mugs") as mugs,
            ):
                for index, (key, kind) in enumerate(keys.items()):
                    with self.subTest(key=key):
                        controlled.build_controlled_reference(
                            key, production.CANONICAL_REFERENCES[key], Path(directory) / f"{index}.png", 42,
                        )
                        self.assertEqual(access.call_args_list[index].args[1], kind)
                self.assertEqual(access.call_count, 3)
                mugs.assert_not_called()

    def test_controlled_reference_registry_has_complete_canonical_prompts(self) -> None:
        from controlled_reference_props import CONTROLLED_REFERENCE_KEYS

        self.assertEqual(len(CONTROLLED_REFERENCE_KEYS), 38)
        for key in CONTROLLED_REFERENCE_KEYS:
            with self.subTest(key=key):
                self.assertIn(key, production.CANONICAL_REFERENCES)
                self.assertEqual(
                    production.reference_prompt(key, "ignored action"), production.CANONICAL_REFERENCES[key],
                )

    def test_v9_replaces_unapproved_group_anchors_with_single_character_coverage(self) -> None:
        expected = {
            (13, 5): "nina-second-shift-workshop",
            (14, 4): "malik-brooks-kitchen",
            (18, 5): "jalen-brooks-kitchen",
            (19, 6): "malik-brooks-kitchen",
            (20, 3): "jalen-corner-cup-cafe",
            (20, 5): "malik-corner-cup-cafe",
        }
        for location, reference in expected.items():
            with self.subTest(location=location):
                prompt, actual_reference = editorial.REVIEW_V9[location]
                self.assertEqual(actual_reference, reference)
                self.assertEqual(editorial.SHOT_REFERENCE_CORRECTIONS_V9[location], reference)
                self.assertIn("no other person visible", prompt)
                self.assertNotIn("malik-jalen", actual_reference)

    def test_derived_reference_preserves_source_and_records_provenance(self) -> None:
        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            previous_workspace = production.WORKSPACE
            production.WORKSPACE = Path(directory)
            try:
                references = production.WORKSPACE / "references"
                source = references / "jalen-delivery-van-hands.png"
                source.parent.mkdir(parents=True)
                production.Image.new("RGB", (768, 512), (30, 40, 50)).save(source)
                source_hash = production.sha256(source)
                target = references / "jalen-delivery-van-hands-v2.png"
                record = production.finish_shared_reference(target.stem, target, {"status": "generated"})
                self.assertEqual(production.sha256(source), source_hash)
                self.assertEqual(record["derivedFromSha256"], source_hash)
                self.assertEqual(record["editorialCrop"], (120, 250, 530, 512))
                self.assertEqual(record["sha256"], production.sha256(target))
                with production.Image.open(target) as image:
                    self.assertEqual(image.size, (768, 512))
            finally:
                production.WORKSPACE = previous_workspace

    def test_scene_resume_rejects_a_different_generation_configuration(self) -> None:
        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            previous_workspace = production.WORKSPACE
            production.WORKSPACE = Path(directory) / "workspace"
            try:
                job = Path(directory) / "job"
                clips = job / "clips"
                clips.mkdir(parents=True)
                reference = production.WORKSPACE / "references" / "malik-loading-dock.png"
                reference.parent.mkdir(parents=True)
                reference.write_bytes(b"reference")
                segment = {
                    "requestedModel": "ltx13b", "generationQuality": "cinema",
                    "referenceStrategy": production.REFERENCE_STRATEGY,
                    "referenceKey": "malik-loading-dock", "reference": "references/malik-loading-dock.png",
                    "referenceSha256": production.sha256(reference),
                }
                record = {
                    "referenceStrategy": production.REFERENCE_STRATEGY,
                    "requestedNativeSecondsPerSegment": 5,
                    "generationWidth": 512, "generationHeight": 320,
                    "fallbackUsed": False, "segments": [dict(segment) for _ in range(6)],
                }
                (clips / "shot-01.provider.json").write_text(json.dumps(record), encoding="utf-8")
                package = json.loads((SERIES / ".workspace" / "episode-01" / "package.json").read_text(encoding="utf-8"))
                args = production.argparse.Namespace(
                    segments=6, native_seconds=5, width=512, height=320,
                    model="ltx2b", quality="cinema",
                )
                self.assertFalse(production.scene_complete(job, package["shots"][0], args))
            finally:
                production.WORKSPACE = previous_workspace

    def test_scene_resume_rejects_failed_motion_and_a_revised_direction_prompt(self) -> None:
        from unittest.mock import patch

        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            previous_workspace = production.WORKSPACE
            production.WORKSPACE = Path(directory) / "workspace"
            try:
                job = Path(directory) / "job"
                clips = job / "clips"
                clips.mkdir(parents=True)
                prompt = "Malik Brooks stands at the industrial loading dock with a canvas tool bag beneath amber lamps."
                directions = production.validate_directions(
                    {"anchorPrompt": prompt, "segments": [{"prompt": prompt} for _ in range(6)]}, 1, 6,
                )
                production.atomic_json(job / "directions" / "scene-01.json", directions)
                reference = production.WORKSPACE / "references" / "malik-loading-dock.png"
                reference.parent.mkdir(parents=True)
                reference.write_bytes(b"reference")
                full_prompt = f"{production.STYLE} {prompt} {production.identity_for(prompt)}"
                segment = {
                    "prompt": full_prompt, "negativePrompt": production.negative_prompt(full_prompt),
                    "referenceStrength": 0.85,
                    "requestedModel": "ltx2b", "generationQuality": "cinema",
                    "referenceStrategy": production.REFERENCE_STRATEGY,
                    "referenceKey": "malik-loading-dock", "reference": "references/malik-loading-dock.png",
                    "referenceSha256": production.sha256(reference),
                }
                record = {
                    "referenceStrategy": production.REFERENCE_STRATEGY,
                    "requestedNativeSecondsPerSegment": 5, "generationWidth": 512, "generationHeight": 320,
                    "finishing": "balanced", "fallbackUsed": False, "segments": [dict(segment) for _ in range(6)],
                }
                (clips / "shot-01.provider.json").write_text(json.dumps(record), encoding="utf-8")
                package = json.loads((SERIES / ".workspace" / "episode-01" / "package.json").read_text(encoding="utf-8"))
                args = production.argparse.Namespace(
                    segments=6, native_seconds=5, width=512, height=320, model="ltx2b", quality="cinema",
                )
                for index in range(1, 7):
                    native = job / "segments" / "scene-01" / f"segment-{index:02d}.mp4"
                    write_motion_inspection(native)
                with patch.object(production.CinematicRenderer, "_clip_complete", return_value=True):
                    self.assertTrue(production.scene_complete(job, package["shots"][0], args))
                    failed_native = job / "segments" / "scene-01" / "segment-06.mp4"
                    write_motion_inspection(failed_native, passed=False)
                    self.assertFalse(production.scene_complete(job, package["shots"][0], args))
                    write_motion_inspection(failed_native)
                    directions["segments"][0]["prompt"] += " He turns his head slightly."
                    production.atomic_json(job / "directions" / "scene-01.json", directions)
                    self.assertFalse(production.scene_complete(job, package["shots"][0], args))
            finally:
                production.WORKSPACE = previous_workspace

    def test_provenance_migration_updates_segment_and_provider_records_idempotently(self) -> None:
        from migrate_segment_provenance import migrate_provenance

        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            job = Path(directory)
            scene = job / "segments" / "scene-01"
            scene.mkdir(parents=True)
            reference = {
                "referenceKind": "controlled-prop-artwork",
                "referencePoseIntent": "Static layout only.",
                "rendererRevision": "controlled-v1",
            }
            (scene / "segment-01-reference.json").write_text(json.dumps(reference), encoding="utf-8")
            native_record = {"videoSha256": "abc", "referenceStrength": 0.85}
            (scene / "segment-01.json").write_text(json.dumps(native_record), encoding="utf-8")
            (job / "clips").mkdir()
            provider = {"shot": 1, "segments": [dict(native_record)]}
            (job / "clips" / "shot-01.provider.json").write_text(json.dumps(provider), encoding="utf-8")

            self.assertEqual(
                migrate_provenance(job),
                {"segmentRecords": 1, "providerRecords": 1, "providerSegments": 1},
            )
            migrated = json.loads((scene / "segment-01.json").read_text(encoding="utf-8"))
            embedded = json.loads((job / "clips" / "shot-01.provider.json").read_text(encoding="utf-8"))["segments"][0]
            for record in (migrated, embedded):
                self.assertEqual(record["videoSha256"], "abc")
                self.assertEqual(record["referenceStrength"], 0.85)
                self.assertEqual(record["referenceKind"], "controlled-prop-artwork")
                self.assertEqual(record["rendererRevision"], "controlled-v1")
            self.assertEqual(
                migrate_provenance(job),
                {"segmentRecords": 0, "providerRecords": 0, "providerSegments": 0},
            )

    def test_motion_inspection_rejects_a_stale_video_hash(self) -> None:
        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            native = Path(directory) / "segment.mp4"
            write_motion_inspection(native)
            report_path = native.with_suffix(".inspection.json")
            report = json.loads(report_path.read_text(encoding="utf-8"))
            report["videoSha256"] = "0" * 64
            report_path.write_text(json.dumps(report), encoding="utf-8")
            self.assertFalse(production.native_segment_motion_passed(native))
            report["videoSha256"] = production.sha256(native)
            report_path.write_text(json.dumps(report), encoding="utf-8")
            self.assertTrue(production.native_segment_motion_passed(native))

    def test_failed_native_motion_is_not_reused_and_stops_before_scene_assembly(self) -> None:
        from unittest.mock import patch

        class FailingMotionClient:
            def __init__(self) -> None:
                self.calls = 0

            def generate_video(self, *args, **kwargs) -> dict:
                self.calls += 1
                args[3].write_bytes(b"native-video")
                return {"taskId": "native-task"}

        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            previous_workspace = production.WORKSPACE
            production.WORKSPACE = Path(directory) / "workspace"
            try:
                job = Path(directory) / "job"
                reference = production.WORKSPACE / "references" / "windshield.png"
                reference.parent.mkdir(parents=True)
                reference.write_bytes(b"reference")
                client = FailingMotionClient()
                directions = {"segments": [{
                    "prompt": "A rectangular windshield with moving condensation.",
                    "referenceKey": "object-delivery-van-windshield-v3",
                }]}
                args = production.argparse.Namespace(
                    segments=1, native_seconds=5, width=512, height=320,
                    model="ltx2b", quality="cinema", device="cpu", attention="quad",
                )
                native = job / "segments" / "scene-01" / "segment-01.mp4"
                write_motion_inspection(native, passed=False)
                raw_prompt = directions["segments"][0]["prompt"]
                prompt = f"{production.style_for(raw_prompt)} {raw_prompt} {production.identity_for(raw_prompt)}"
                production.atomic_json(native.with_suffix(".json"), {
                    "videoSha256": production.sha256(native), "prompt": prompt,
                    "negativePrompt": production.negative_prompt(prompt),
                    "generationWidth": 512, "generationHeight": 320,
                    "requestedNativeSeconds": 5, "generationQuality": "cinema",
                    "requestedModel": "ltx2b", "referenceStrategy": production.REFERENCE_STRATEGY,
                    "referenceKey": "object-delivery-van-windshield-v3",
                    "referenceSha256": production.sha256(reference),
                })
                with (
                    patch.object(production, "scene_complete", return_value=False),
                    patch.object(production, "prepare_scene_references", return_value=[{"path": reference, "record": {}}]),
                    patch.object(production.subprocess, "run") as inspect,
                ):
                    inspect.side_effect = lambda *args, **kwargs: write_motion_inspection(native, passed=False)
                    with self.assertRaisesRegex(RuntimeError, "failed native motion screening; scene assembly stopped"):
                        production.generate_scene(
                            client, object(), job, {"episode": 1}, {"number": 1, "seed": 701003}, directions, args,
                        )
                self.assertEqual(client.calls, 1)
                self.assertEqual(inspect.call_count, 1)
                self.assertFalse((job / "clips" / "clean" / "shot-01-native.mp4").exists())
            finally:
                production.WORKSPACE = previous_workspace

    def test_shared_character_location_refs_survive_action_changes(self) -> None:
        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            previous_workspace = production.WORKSPACE
            production.WORKSPACE = Path(directory)
            try:
                client = FakeAnchorClient()
                directions = production.opening_scene_directions()
                package = json.loads((SERIES / ".workspace" / "episode-01" / "package.json").read_text(encoding="utf-8"))
                first = production.prepare_scene_references(client, Path(directory) / "job", package["shots"][0], directions)
                self.assertEqual(client.calls, 2, "Only Malik's dock and Jalen's van references should be generated")
                self.assertEqual(first[0]["path"], first[2]["path"])
                self.assertEqual(first[0]["path"], first[4]["path"])
                self.assertEqual(first[1]["path"], first[3]["path"])
                self.assertEqual(first[1]["path"], first[5]["path"])
                directions["segments"][0]["prompt"] += " He turns his head slightly."
                second = production.prepare_scene_references(client, Path(directory) / "job", package["shots"][0], directions)
                self.assertEqual(client.calls, 2, "A changed action must not recast the shared reference")
                self.assertEqual(second[0]["record"]["status"], "reused")
            finally:
                production.WORKSPACE = previous_workspace

    def test_hand_reference_action_changes_do_not_reuse_stale_portraits(self) -> None:
        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            previous_workspace = production.WORKSPACE
            production.WORKSPACE = Path(directory)
            try:
                client = FakeAnchorClient()
                key = "malik-second-shift-workshop-hands"
                first_prompt = "Close-up of Malik Brooks' hand holding a pen over paper in the workshop, no face visible."
                second_prompt = "Close-up of Malik Brooks' hand sliding paper across the workshop bench, no face visible."
                production.generate_shared_reference(client, key, first_prompt, 731001)
                production.generate_shared_reference(client, key, first_prompt, 731001)
                self.assertEqual(client.calls, 1)
                production.generate_shared_reference(client, key, second_prompt, 731001)
                self.assertEqual(client.calls, 2)
            finally:
                production.WORKSPACE = previous_workspace

    def test_opening_scene_enforces_identity_keys_and_night_lighting(self) -> None:
        directions = production.opening_scene_directions()
        self.assertEqual(directions["referenceStrategy"], production.REFERENCE_STRATEGY)
        self.assertTrue(all("dark night sky" in segment["prompt"].lower() for segment in directions["segments"]))
        for segment in directions["segments"]:
            negative = production.negative_prompt(segment["prompt"])
            self.assertIn("daylight", negative)
            if segment["referenceKey"] == "jalen-delivery-van":
                self.assertIn("facial hair", negative)

    def test_story_graphics_are_targeted_hashed_and_timed(self) -> None:
        self.assertEqual(production.story_signature(1), [])
        signature = production.story_signature(20)
        self.assertEqual([item["segment"] for item in signature], [1, 4, 6])
        self.assertTrue(all(item["text"] == "SECOND SHIFT\nREPAIR" for item in signature))
        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            job = Path(directory)
            overlays, assets = production.prepare_story_graphics(job, 20, 30.25, 6, 1.0)
            self.assertEqual(len(overlays), 3)
            self.assertAlmostEqual(overlays[1]["start"], 30.25 / 6 * 3)
            self.assertEqual([{key: item[key] for key in ("segment", "kind", "text", "revision")} for item in assets], signature)
            for overlay, asset in zip(overlays, assets):
                self.assertTrue(overlay["path"].is_file())
                self.assertEqual(asset["sha256"], production.sha256(overlay["path"]))
                self.assertEqual(asset["revision"], production.STORY_GRAPHICS_REVISION)

    def test_final_reference_verification_accepts_native_text_to_video(self) -> None:
        segment = {
            "referenceStrategy": production.REFERENCE_STRATEGY,
            "referenceKey": production.TEXT_TO_VIDEO_KEY,
            "referenceKind": "native-text-to-video",
            "reference": None,
            "referenceSha256": None,
        }
        self.assertTrue(production.segment_reference_passes(segment))
        self.assertFalse(production.segment_reference_passes({**segment, "reference": "references/unexpected.png"}))
        self.assertFalse(production.segment_reference_passes({**segment, "referenceSha256": "unexpected"}))

    def test_final_reference_verification_still_requires_image_hashes(self) -> None:
        with tempfile.TemporaryDirectory(dir=self.temp_root) as directory:
            reference = Path(directory) / "reference.png"
            reference.write_bytes(b"reviewed-reference")
            segment = {
                "referenceStrategy": production.REFERENCE_STRATEGY,
                "referenceKey": "reviewed-reference",
                "referenceKind": "photographic-reference",
                "reference": str(reference),
                "referenceSha256": production.sha256(reference),
            }
            self.assertTrue(production.segment_reference_passes(segment))
            reference.write_bytes(b"changed-reference")
            self.assertFalse(production.segment_reference_passes(segment))

    def test_conforming_rejects_excessive_slow_motion(self) -> None:
        with self.assertRaisesRegex(ValueError, "between 0.5× and 2×"):
            production.conform_scene(
                object(), Path("native.mp4"), Path("clean.mp4"), Path("branded.mp4"),
                Path("overlay.png"), 2.01,
            )


if __name__ == "__main__":
    unittest.main()
