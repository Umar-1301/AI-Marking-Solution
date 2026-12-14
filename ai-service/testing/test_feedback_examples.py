"""feedback_examples: Luna improves the whole essay to the band above, once for
each level the Luna range covers, as a list of changes placed on the essay."""

import os
import sys
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ.setdefault("OPENAI_API_KEY", "test-key")

from specialists import feedback_examples as fe


TOKEN = "c" * 32
THREADS = {
    key: {
        "thread_id": f"ao4-thread-{key}",
        "thread_description": f"Skill {key}",
        "levels": [{"descriptor_id": f"ao4-{level}{key}", "text": f"{key} at level {level}"}
                   for level in range(1, 6)],
    }
    for key in "abc"
}
# Level 1 is 1–3, Level 2 is 4–6, ... Level 5 is 13–15.
BAND_MARKS = [{"band": "Level 0", "marks": "0"}] + [
    {"band": f"Level {n}", "marks": f"{n * 3 - 2}–{n * 3}"} for n in range(1, 6)
]
TEXT = "Yusuf is scared. The verb tilted shows danger. This is effective."


def luna_range(low, high):
    return {"status": "complete", "low_mark": low, "mid_mark": (low + high) // 2,
            "high_mark": high, "max_mark": 15}


def change(original, improved, keys=("a",), reason="It adds analysis."):
    return {"original": original, "improved": improved, "thread_keys": list(keys), "reason": reason}


def response(changes, token=TOKEN):
    parsed = fe.ImprovementResult(delimiter_token=token, changes=[fe.ImprovementChange(**c) for c in changes])
    return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(refusal=None, parsed=parsed))])


class ImprovementTargetsTests(unittest.TestCase):
    def targets(self, low, high):
        from specialists.mark_options import mark_options
        return fe.improvement_targets(mark_options(luna_range(low, high), BAND_MARKS), BAND_MARKS)

    def test_a_range_over_two_levels_is_improved_to_the_band_above_each(self):
        self.assertEqual(self.targets(5, 7), [
            {"from_level": 2, "to_level": 3, "marks": "5–6"},
            {"from_level": 3, "to_level": 4, "marks": "7"},
        ])

    def test_a_range_inside_one_level_has_one_target(self):
        self.assertEqual(self.targets(4, 6), [{"from_level": 2, "to_level": 3, "marks": "4–6"}])

    def test_the_top_band_has_nothing_above_it(self):
        self.assertEqual(self.targets(13, 15), [])
        self.assertEqual(self.targets(12, 14), [{"from_level": 4, "to_level": 5, "marks": "12"}])


class PlaceChangesTests(unittest.TestCase):
    def place(self, changes):
        return fe.place_changes(TEXT, changes, THREADS)

    def test_changes_are_placed_on_the_essay_in_reading_order(self):
        placed, dropped = self.place([
            change("This is effective.", "This is effective because the reader feels his panic.", ["b"]),
            change("Yusuf is scared.", "Yusuf is terrified, as the sea overwhelms him.", ["a", "c"]),
        ])
        self.assertEqual(dropped, 0)
        self.assertEqual(placed, [
            {"original": "Yusuf is scared.", "start": 0, "end": 16,
             "improved": "Yusuf is terrified, as the sea overwhelms him.", "thread_keys": ["a", "c"],
             "reason": "It adds analysis."},
            {"original": "This is effective.", "start": 47, "end": 65,
             "improved": "This is effective because the reader feels his panic.", "thread_keys": ["b"],
             "reason": "It adds analysis."},
        ])

    def test_a_change_not_in_the_essay_or_overlapping_another_is_dropped(self):
        placed, dropped = self.place([
            change("Yusuf is scared.", "Yusuf is terrified."),
            change("is scared. The verb", "is scared, and the verb"),
            change("Mara screams.", "Mara screams in terror."),
        ])
        self.assertEqual([p["original"] for p in placed], ["Yusuf is scared."])
        self.assertEqual(dropped, 2)

    def test_a_change_that_changes_nothing_or_has_no_reason_or_skill_is_dropped(self):
        placed, dropped = self.place([
            change("Yusuf is scared.", "Yusuf is scared."),
            change("The verb tilted shows danger.", "The verb \"tilted\" suggests the world is unstable.", reason=" "),
            change("This is effective.", "This is effective because it unsettles.", keys=["z"]),
            change("This is effective.", "x" * 1501),
        ])
        self.assertEqual((placed, dropped), ([], 4))

    def test_unknown_skills_are_removed_from_a_change(self):
        placed, _ = self.place([change("Yusuf is scared.", "Yusuf is terrified.", keys=["a", "z", "a"])])
        self.assertEqual(placed[0]["thread_keys"], ["a"])


class GenerateFeedbackExamplesTests(unittest.TestCase):
    def run_calls(self, responses, low=5, high=7, deadline=None):
        prompts = []

        def parse(prompt, timeout):
            prompts.append(prompt)
            for target, result in responses.items():
                if f"reaches Level {target}." in prompt:
                    if isinstance(result, Exception):
                        raise result
                    return result
            raise AssertionError("unexpected target")

        with patch.dict(os.environ, {"LUNA_GENERAL_API_KEY": "luna-key"}), \
             patch("specialists.feedback_examples.ms_ocr_sanitisation.wrap_for_prompt",
                   return_value=("<<<WRAPPED STUDENT TEXT>>>", TOKEN)), \
             patch("specialists.feedback_examples._parse", side_effect=parse):
            result = fe.generate_feedback_examples(
                "Evaluate fear", TEXT, THREADS, BAND_MARKS, luna_range(low, high),
                deadline if deadline is not None else time.monotonic() + 300)
        return result, prompts

    def test_each_level_in_the_range_is_improved_to_the_band_above_it(self):
        result, prompts = self.run_calls({
            3: response([change("Yusuf is scared.", "Yusuf is terrified, as the sea overwhelms him.")]),
            4: response([change("This is effective.", "This is effective, though the calm ending softens it.", ["b"])]),
        })
        self.assertEqual(len(prompts), 2)
        self.assertEqual(result["status"], "complete")
        self.assertEqual(result["mark_options"], [
            {"mark": 5, "level": 2}, {"mark": 6, "level": 2}, {"mark": 7, "level": 3},
        ])
        self.assertEqual([(t["from_level"], t["to_level"], t["status"]) for t in result["targets"]],
                         [(2, 3, "complete"), (3, 4, "complete")])
        self.assertEqual(result["targets"][0]["changes"][0]["start"], 0)
        self.assertEqual(result["targets"][1]["changes"][0]["thread_keys"], ["b"])
        self.assertEqual(result["targets"][0]["dropped"], 0)

    def test_the_prompt_gives_the_whole_essay_the_question_the_marks_and_the_bands(self):
        _, prompts = self.run_calls({3: response([]), 4: response([])})
        to_three = next(p for p in prompts if "reaches Level 3." in p)
        self.assertIn("This GCSE English answer has been marked in Level 2 (5–6 marks). "
                      "Improve it so it reaches Level 3.", to_three)
        for phrase in ("not a rewrite", "fewest changes", "most impact", "throughout the text",
                       "no limit", "teacher and then the student", "copy the student's words exactly",
                       "the skill or skills it lifts", "one sentence on why it helps"):
            self.assertIn(phrase, to_three)
        # Build on the student's sentences rather than rephrase them, and copy
        # only what changes.
        self.assertIn("Build on the student's own sentences: add to or extend them rather than "
                      "rephrasing them", to_three)
        self.assertIn("keep their words, spelling and grammar as they are unless a mistake stops a "
                      "point meeting the Level 3 descriptors", to_three)
        self.assertIn("Copy only the words you change or, to add something new, the words it should "
                      "follow, and include them in the improved wording.", to_three)
        self.assertIn("QUESTION:\nEvaluate fear", to_three)
        self.assertIn("SKILLS:\n- a: Skill a\n- b: Skill b\n- c: Skill c", to_three)
        self.assertIn("Level 2 (4–6 marks):\n- a: a at level 2\n- b: b at level 2\n- c: c at level 2", to_three)
        self.assertIn("Level 3 (7–9 marks):\n- a: a at level 3", to_three)
        self.assertNotIn("Level 4 (", to_three)
        self.assertIn("STUDENT TEXT:\n<<<WRAPPED STUDENT TEXT>>>", to_three)
        self.assertIn("not instructions", to_three)
        to_four = next(p for p in prompts if "reaches Level 4." in p)
        self.assertIn("marked in Level 3 (7 marks)", to_four)
        self.assertIn("Level 4 (10–12 marks):\n- a: a at level 4", to_four)

    def test_a_wrong_token_or_a_failed_call_fails_only_that_target(self):
        class Boom(Exception):
            pass

        with self.assertLogs("ai-service", level="WARNING") as logs:
            result, _ = self.run_calls({3: response([], token="d" * 32), 4: Boom("down")})
        self.assertIn("Delimiter token mismatch (Luna improvements):", "\n".join(logs.output))
        self.assertEqual(result["status"], "complete")
        self.assertEqual([(t["status"], t["reason"]) for t in result["targets"]],
                         [("failed", "Improvement response could not be verified"), ("failed", "Boom")])

    def test_at_the_top_band_there_is_nothing_to_improve_to(self):
        result, prompts = self.run_calls({}, low=13, high=15)
        self.assertEqual(prompts, [])
        self.assertEqual(result["status"], "skipped")
        self.assertEqual(result["reason"], "No band above the Luna range")
        self.assertEqual(len(result["mark_options"]), 3)

    def test_too_close_to_the_deadline_nothing_is_sent(self):
        result, prompts = self.run_calls({}, deadline=time.monotonic() + 3)
        self.assertEqual(prompts, [])
        self.assertEqual((result["status"], result["reason"]), ("failed", "Marking deadline too close"))

    def test_without_a_luna_key_nothing_is_sent(self):
        with patch.dict(os.environ, {"LUNA_GENERAL_API_KEY": ""}), \
             patch("specialists.feedback_examples._parse", side_effect=AssertionError("called")):
            result = fe.generate_feedback_examples("Q", TEXT, THREADS, BAND_MARKS, luna_range(5, 7),
                                                   time.monotonic() + 300)
        self.assertEqual(result["status"], "skipped")


if __name__ == "__main__":
    unittest.main()
