"""The Luna range runs the Luna prompt three times and returns a range."""

import os
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ.setdefault("OPENAI_API_KEY", "test-key")

from specialists import luna_range


def luna_run(initial, lenient, max_mark=15):
    return {
        "status": "complete", "model": "gpt-6-luna",
        "initial_mark": initial, "initial_explanation": f"Initial {initial}.",
        "lenient_mark": lenient, "lenient_explanation": f"Lenient {lenient}.",
        "max_mark": max_mark,
    }


class LunaRangeTests(unittest.TestCase):
    def mark(self, outcomes, seconds_left=100):
        """Run mark_luna_range with the Luna prompt replaced by `outcomes`, in call order."""
        calls = []
        remaining = iter(outcomes)
        lock = threading.Lock()

        def general(*args, **kwargs):
            with lock:
                calls.append((args, kwargs))
                outcome = next(remaining)
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

        with patch.object(luna_range, "mark_with_luna_general", side_effect=general):
            result = luna_range.mark_luna_range(
                "scheme", "essay", "full scheme", "question", "threads",
                time.monotonic() + seconds_left,
            )
        return result, calls

    def test_a_validation_error_reason_never_carries_model_output(self):
        from pydantic import BaseModel, ValidationError

        class Shape(BaseModel):
            mark: int

        with self.assertRaises(ValidationError) as caught:
            Shape.model_validate({"mark": "SECRET STUDENT QUOTE"})
        self.assertEqual(luna_range._failure_reason(caught.exception), "ValidationError")
        self.assertEqual(luna_range._failure_reason(ValueError("own message")), "own message")

    def test_range_is_one_mark_above_the_lenient_median_with_one_mark_either_side(self):
        result, calls = self.mark([luna_run(4, 6), luna_run(5, 7), luna_run(4, 6)])

        self.assertEqual(result["status"], "complete")
        self.assertEqual(result["model"], "gpt-6-luna")
        self.assertEqual(result["max_mark"], 15)
        # The model's own medians are kept as they were, before the shift.
        self.assertEqual((result["initial_median"], result["lenient_median"]), (4, 6))
        self.assertEqual(luna_range.LENIENCY_SHIFT, 1)
        self.assertEqual((result["low_mark"], result["mid_mark"], result["high_mark"]), (6, 7, 8))
        self.assertNotIn("aggregator_quote_count", result)
        self.assertEqual(sorted(run["lenient_mark"] for run in result["runs"]), [6, 6, 7])
        self.assertEqual(set(result["runs"][0]), {
            "initial_mark", "lenient_mark", "initial_explanation", "lenient_explanation",
        })

    def test_every_run_gets_the_same_inputs_and_no_quotes(self):
        _, calls = self.mark([luna_run(4, 6)] * 3)

        self.assertEqual(len(calls), 3)
        for (scheme, essay, timeout, full_scheme, question), kwargs in calls:
            self.assertEqual((scheme, essay, full_scheme, question),
                             ("scheme", "essay", "full scheme", "question"))
            self.assertEqual(kwargs, {"thread_extraction": "threads"})
            self.assertTrue(0 < timeout <= 90)

    def test_range_is_clipped_at_the_maximum_mark(self):
        # Median 15: the shift can't go past the maximum, so the range stays 14-15.
        result, _ = self.mark([luna_run(14, 15), luna_run(13, 13), luna_run(14, 15)])
        self.assertEqual(result["lenient_median"], 15)
        self.assertEqual((result["low_mark"], result["mid_mark"], result["high_mark"]), (14, 15, 15))

    def test_a_median_one_below_the_maximum_moves_up_to_it(self):
        result, _ = self.mark([luna_run(13, 14), luna_run(12, 13), luna_run(13, 14)])
        self.assertEqual(result["lenient_median"], 14)
        self.assertEqual((result["low_mark"], result["mid_mark"], result["high_mark"]), (14, 15, 15))

    def test_a_median_of_zero_moves_up_too(self):
        result, _ = self.mark([luna_run(0, 0), luna_run(0, 1), luna_run(0, 0)])
        self.assertEqual(result["lenient_median"], 0)
        self.assertEqual((result["low_mark"], result["mid_mark"], result["high_mark"]), (0, 1, 2))

    def test_one_failed_run_gives_no_range(self):
        result, _ = self.mark([
            luna_run(4, 6), ValueError("Luna general marking did not return a result"), luna_run(4, 6),
        ])
        self.assertEqual(result["status"], "failed")
        self.assertIn("did not return a result", result["reason"])
        self.assertNotIn("mid_mark", result)

    def test_a_token_mismatch_fails_the_range_without_the_tokens_in_the_reason(self):
        from security.ms_ocr_sanitisation import TokenMismatchError
        mismatch = TokenMismatchError(f"Delimiter token mismatch: expected {'a' * 32!r}, model reported 'forged'")
        result, _ = self.mark([luna_run(4, 6), mismatch, luna_run(4, 6)])
        self.assertEqual(result, {"status": "failed", "reason": "TokenMismatchError"})

    def test_a_skipped_run_gives_failed_with_its_reason(self):
        skipped = {"status": "skipped", "reason": "LUNA_GENERAL_API_KEY is not configured"}
        result, _ = self.mark([skipped] * 3)
        self.assertEqual(result, {"status": "failed", "reason": "LUNA_GENERAL_API_KEY is not configured"})

    def test_no_calls_when_the_deadline_is_too_close(self):
        result, calls = self.mark([luna_run(4, 6)] * 3, seconds_left=1)
        self.assertEqual(result["status"], "failed")
        self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()
