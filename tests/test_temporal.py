from __future__ import annotations

import unittest

import numpy as np

from content_engine.temporal import ANALYSIS_HEIGHT, ANALYSIS_WIDTH, analyze_frames, compare_boundary_motion, phase_correlation


class TemporalAnalysisTests(unittest.TestCase):
    def setUp(self) -> None:
        rng = np.random.default_rng(42)
        yy, xx = np.mgrid[:ANALYSIS_HEIGHT, :ANALYSIS_WIDTH]
        texture = rng.normal(0, 18, (ANALYSIS_HEIGHT, ANALYSIS_WIDTH))
        shapes = 80 * np.sin(xx / 8) + 55 * np.cos(yy / 7) + 35 * np.sin((xx + yy) / 11)
        self.base = np.clip(texture + shapes + 128, 0, 255).astype(np.uint8)

    def test_known_synthetic_translation(self) -> None:
        shifted = np.roll(self.base, shift=(-2, 3), axis=(0, 1))
        measurement = phase_correlation(self.base, shifted)
        self.assertEqual(3.0, measurement["dx"])
        self.assertEqual(-2.0, measurement["dy"])
        self.assertGreater(measurement["confidence"], 0.015)
        frames = [np.roll(self.base, shift=(-2 * index, 3 * index), axis=(0, 1)) for index in range(5)]
        metrics, pairs = analyze_frames(frames)
        self.assertTrue(all(pair["dx"] == 3.0 for pair in pairs))
        self.assertTrue(all(pair["dy"] == -2.0 for pair in pairs))
        self.assertEqual(0, metrics["motionSpikes"])
        self.assertEqual(0, metrics["warpReviewPairs"])

    def test_stationary_footage_has_no_motion_or_warp_review(self) -> None:
        frames = [np.full((ANALYSIS_HEIGHT, ANALYSIS_WIDTH), 96, dtype=np.uint8) for _ in range(8)]
        metrics, pairs = analyze_frames(frames)
        self.assertEqual(0, metrics["medianMotionPixels"])
        self.assertEqual(0, metrics["motionSpikes"])
        self.assertEqual(0, metrics["warpReviewPairs"])
        self.assertEqual(len(pairs), metrics["unreliableMeasurements"])
        self.assertEqual("pass", metrics["status"])

    def test_injected_regional_warp_and_motion_discontinuity_are_flagged(self) -> None:
        frames = [np.roll(self.base, shift=(0, 2 * index), axis=(0, 1)) for index in range(7)]
        warped = frames[-1].copy()
        warped[:ANALYSIS_HEIGHT // 2] = np.roll(warped[:ANALYSIS_HEIGHT // 2], 12, axis=1)
        warped[ANALYSIS_HEIGHT // 2:] = np.roll(warped[ANALYSIS_HEIGHT // 2:], -10, axis=1)
        frames.append(warped)
        metrics, _pairs = analyze_frames(frames)
        self.assertEqual("review", metrics["status"])
        self.assertGreater(metrics["warpReviewPairs"] + metrics["motionSpikes"], 0)
        self.assertGreater(metrics["p95PostTranslationResidual"], 0)

    def test_competing_center_motion_peaks_are_flagged_for_artifact_review(self) -> None:
        current = np.roll(self.base, 4, axis=1)
        current[:, :ANALYSIS_WIDTH // 2] = np.roll(self.base, -4, axis=1)[:, :ANALYSIS_WIDTH // 2]
        metrics, pairs = analyze_frames([self.base, current])
        self.assertGreater(pairs[0]["centerSecondaryPeakRatio"], 0.65)
        self.assertGreater(pairs[0]["centerPostTranslationResidual"], 8.0)
        self.assertEqual(1, metrics["ambiguousMotionPairs"])
        self.assertEqual("review", metrics["status"])

    def test_boundary_motion_direction_change_is_a_review_signal(self) -> None:
        forward = [np.roll(self.base, 2 * index, axis=1) for index in range(5)]
        backward = [np.roll(self.base, -6 * index, axis=1) for index in range(5)]
        _forward_metrics, forward_pairs = analyze_frames(forward)
        _backward_metrics, backward_pairs = analyze_frames(backward)
        comparison = compare_boundary_motion({"_temporalPairs": forward_pairs}, {"_temporalPairs": backward_pairs})
        self.assertEqual("review", comparison["status"])
        self.assertGreater(comparison["directionChangeDegrees"], 120)
        self.assertIn("intentional cut", comparison["note"])


if __name__ == "__main__":
    unittest.main()
