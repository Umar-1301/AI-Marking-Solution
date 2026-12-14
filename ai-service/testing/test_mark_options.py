"""The mark picker's preparation step: the marks a teacher can pick in the Luna
range, each with the level of the band it is in."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from specialists import mark_options as module
from specialists.mark_options import mark_options


# Level 1 is 1–3, Level 2 is 4–6, ... Level 5 is 13–15.
BAND_MARKS = [{"band": "Level 0", "marks": "0"}] + [
    {"band": f"Level {n}", "marks": f"{n * 3 - 2}–{n * 3}"} for n in range(1, 6)
]


def luna_range(low, high):
    return {"status": "complete", "low_mark": low, "mid_mark": (low + high) // 2,
            "high_mark": high, "max_mark": 15}


class MarkOptionsTests(unittest.TestCase):
    def test_each_mark_in_the_range_comes_with_its_level(self):
        self.assertEqual(mark_options(luna_range(5, 7), BAND_MARKS), [
            {"mark": 5, "level": 2}, {"mark": 6, "level": 2}, {"mark": 7, "level": 3},
        ])

    def test_a_mark_in_no_band_has_no_level(self):
        gap = [{"band": "Level 1", "marks": "1–3"}, {"band": "Level 2", "marks": "5–6"}]
        self.assertEqual(mark_options(luna_range(3, 5), gap), [
            {"mark": 3, "level": 1}, {"mark": 4, "level": None}, {"mark": 5, "level": 2},
        ])

    def test_per_quote_aims_are_gone(self):
        # Improvements now come from feedback_examples on the whole essay.
        self.assertFalse(hasattr(module, "higher_band_targets"))
        self.assertFalse(hasattr(module, "current_aims"))


if __name__ == "__main__":
    unittest.main()
