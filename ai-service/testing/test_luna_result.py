"""The live route's final result from the Luna pipeline: the usual envelope
plus a "luna" block, with the middle of the range as the mark."""

import copy
import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ.setdefault("OPENAI_API_KEY", "test-key")

from specialists.luna_result import resolve_luna_final_result


THREADS = {
    key: {
        "thread_id": f"ao4-thread-{key}",
        "thread_description": f"Skill {key}.",
        "levels": [{"descriptor_id": f"ao4-{level}{key}", "text": f"{key} at level {level}"}
                   for level in range(1, 6)],
    }
    for key in "abc"
}
BAND_MARKS = [{"band": "Level 0", "marks": "0"}] + [
    {"band": f"Level {n}", "marks": f"{n * 3 - 2}–{n * 3}"} for n in range(1, 6)
]
AO = {"band_marks": BAND_MARKS, "threads": THREADS}
RANGE = {"status": "complete", "model": "gpt-6-luna", "low_mark": 5, "mid_mark": 6,
         "high_mark": 7, "max_mark": 15}
EXAMPLES = [
    {"evidence_id": "e2", "quote": "Yusuf is scared.", "start": 16, "end": 32,
     "thread_keys": ["a"], "levels": {"a": 2}, "reason": "Names the fear simply.",
     "what_works": "You name the feeling clearly."},
    {"evidence_id": "e3", "quote": "The verb \"tilted\" shows danger.", "start": 33, "end": 64,
     "thread_keys": ["a", "c"], "levels": {"a": 3, "c": 3}, "reason": "Picks out a precise verb.",
     "what_works": "You focus on a well-chosen verb."},
]
COMMENTS = [
    {"thread_key": key, "label": f"Skill {key}", "relative_position": position,
     "comment": f"Comment on {key}."}
    for key, position in (("a", "strongest"), ("b", "weakest"), ("c", "middle"))
]
WRITTEN = {"status": "complete", "examples": EXAMPLES, "thread_comments": COMMENTS,
           "level_summary": "A clear but brief evaluation.",
           "range_feedback": "Level 2 for clear comments; Level 3 for the verb analysis."}
CHANGE = {"original": "Yusuf is scared.", "start": 16, "end": 32,
          "improved": "Yusuf is terrified, as the sea overwhelms him.", "thread_keys": ["a"],
          "reason": "It explains the effect."}
IMPROVEMENTS = {"status": "complete", "model": "gpt-6-luna", "mark_options": [], "targets": [
    {"from_level": 2, "to_level": 3, "marks": "5–6", "status": "complete", "dropped": 1,
     "changes": [CHANGE]},
    {"from_level": 3, "to_level": 4, "marks": "7", "status": "failed", "reason": "HTTP 500"},
]}


def pipeline(luna_range=RANGE, examples=WRITTEN, improvements=IMPROVEMENTS, aggregation_status="complete"):
    aggregation = {"status": aggregation_status, "reason": "HTTP 500",
                   **({"examples": copy.deepcopy(examples)} if examples is not None else {}),
                   **({"improvements": copy.deepcopy(improvements)} if improvements is not None else {})}
    return {"luna_range": dict(luna_range), "aggregation": aggregation}


class ResolveLunaFinalResultTests(unittest.TestCase):
    def test_the_middle_mark_is_the_mark_with_the_chosen_quotes_as_evidence(self):
        final = resolve_luna_final_result(pipeline(), "AO4", AO, "0123456789abcdef")
        self.assertEqual(final["status"], "complete")
        self.assertEqual(final["marking_route"], "luna")
        result = final["result"]
        self.assertEqual((result["score"], result["original_score"], result["delta"]), (6, 6, 0))
        self.assertEqual((result["max_score"], result["original_max_score"], result["max_score_delta"]),
                         (15, 15, 0))
        self.assertEqual(result["breakdown"], [{
            "section": "AO4", "awarded_band": "Level 2", "marks": 6, "max_marks": 15,
            "summary": WRITTEN["range_feedback"],
        }])
        self.assertEqual(result["evidence"], [
            {"evidence_id": "e2", "quote": "Yusuf is scared.", "summary": "You name the feeling clearly.",
             "explanation": "Names the fear simply.", "descriptor_ids": ["ao4-2a"]},
            {"evidence_id": "e3", "quote": "The verb \"tilted\" shows danger.",
             "summary": "You focus on a well-chosen verb.", "explanation": "Picks out a precise verb.",
             "descriptor_ids": ["ao4-3a", "ao4-3c"]},
        ])
        self.assertFalse(result["teacher_review_required"])
        self.assertEqual(final["quote_feedback"], [
            {"evidence_ids": ["e2"], "quote": "Yusuf is scared.", "summary": "You name the feeling clearly."},
            {"evidence_ids": ["e3"], "quote": "The verb \"tilted\" shows danger.",
             "summary": "You focus on a well-chosen verb."},
        ])
        self.assertEqual(final["thread_comments"], COMMENTS)
        self.assertEqual(final["level_summary"], "A clear but brief evaluation.")

    def test_the_engine_block_is_borderline_when_the_range_spans_two_levels(self):
        engine = resolve_luna_final_result(pipeline(), "AO4", AO, "0123456789abcdef")["result"]["engine"]
        self.assertEqual(engine, {
            "level": 2, "mark": 6, "max_mark": 15, "combine_mode": None, "runs_per_thread": None,
            "fine_score": None, "scheme_key": "0123456789abcdef", "borderline": True,
            "borderline_levels": [2, 3],
            "threads": [{"label": f"Skill {key}", "reason": f"Comment on {key}."} for key in "abc"],
        })

    def test_a_range_inside_one_level_is_not_borderline(self):
        inside = {**RANGE, "low_mark": 4, "mid_mark": 5, "high_mark": 6}
        engine = resolve_luna_final_result(pipeline(luna_range=inside), "AO4", AO, None)["result"]["engine"]
        self.assertFalse(engine["borderline"])
        self.assertIsNone(engine["borderline_levels"])

    def test_the_luna_block_carries_the_range_skills_and_improvements(self):
        luna = resolve_luna_final_result(pipeline(), "AO4", AO, None)["luna"]
        self.assertEqual((luna["low_mark"], luna["mid_mark"], luna["high_mark"], luna["max_mark"]), (5, 6, 7, 15))
        self.assertEqual(luna["mark_options"], [{"mark": 5, "level": 2}, {"mark": 6, "level": 2},
                                                {"mark": 7, "level": 3}])
        self.assertEqual(luna["range_feedback"], WRITTEN["range_feedback"])
        self.assertEqual(luna["skills"], [{"key": key, "label": f"Skill {key}"} for key in "abc"])
        self.assertEqual(luna["quote_skills"], [{"evidence_id": "e2", "thread_keys": ["a"]},
                                                {"evidence_id": "e3", "thread_keys": ["a", "c"]}])
        self.assertEqual(luna["stages"], {"quotes": {"status": "complete"}, "feedback": {"status": "complete"}})
        self.assertEqual(luna["improvements"], {"status": "complete", "targets": [
            {"from_level": 2, "to_level": 3, "marks": "5–6", "status": "complete", "dropped": 1,
             "changes": [CHANGE]},
            {"from_level": 3, "to_level": 4, "marks": "7", "status": "failed", "reason": "HTTP 500"},
        ]})

    def test_the_luna_block_carries_a_summary_for_each_level_in_the_range(self):
        summaries = [{"level": 2, "summary": "Clear comments, but simple judgements."},
                     {"level": 3, "summary": "Your verb analysis lifts this higher."}]
        luna = resolve_luna_final_result(
            pipeline(examples={**WRITTEN, "level_summaries": summaries}), "AO4", AO, None)["luna"]
        self.assertEqual(luna["level_summaries"], summaries)

    def test_level_summaries_that_do_not_match_the_range_levels_are_left_out(self):
        for summaries in ([{"level": 2, "summary": "Clear comments."}],
                          [{"level": 3, "summary": "Lifted."}, {"level": 4, "summary": "Higher."}]):
            luna = resolve_luna_final_result(
                pipeline(examples={**WRITTEN, "level_summaries": summaries}), "AO4", AO, None)["luna"]
            self.assertNotIn("level_summaries", luna)

    def test_no_level_summaries_without_them_from_the_feedback(self):
        self.assertNotIn("level_summaries", resolve_luna_final_result(pipeline(), "AO4", AO, None)["luna"])

    def test_a_failed_range_fails_the_result_so_the_holistic_mark_shows(self):
        final = resolve_luna_final_result(
            pipeline(luna_range={"status": "failed", "reason": "HTTP 429"}), "AO4", AO, None)
        self.assertEqual(final, {"status": "failed", "reason": "HTTP 429"})

    def test_without_quotes_the_mark_and_range_stand(self):
        final = resolve_luna_final_result(pipeline(examples=None, aggregation_status="failed"), "AO4", AO, None)
        self.assertEqual(final["status"], "complete")
        self.assertEqual(final["result"]["evidence"], [])
        self.assertNotIn("quote_feedback", final)
        self.assertEqual(final["result"]["breakdown"][0]["summary"], "Luna range 5–7 marks.")
        self.assertEqual(final["result"]["engine"]["threads"], [])
        self.assertEqual(final["luna"]["stages"], {
            "quotes": {"status": "failed", "reason": "HTTP 500"},
            "feedback": {"status": "skipped", "reason": "No quotes"},
        })

    def test_failed_feedback_keeps_the_quotes_without_what_works(self):
        bare = [{k: v for k, v in example.items() if k != "what_works"} for example in EXAMPLES]
        final = resolve_luna_final_result(
            pipeline(examples={"status": "failed", "reason": "Feedback unavailable (X)", "examples": bare}),
            "AO4", AO, None)
        self.assertEqual([e["summary"] for e in final["result"]["evidence"]],
                         ["Names the fear simply.", "Picks out a precise verb."])
        self.assertNotIn("quote_feedback", final)
        self.assertEqual(final["luna"]["stages"]["feedback"],
                         {"status": "failed", "reason": "Feedback unavailable (X)"})

    def test_at_the_top_band_there_are_no_improvements_to_make(self):
        top = {**RANGE, "low_mark": 13, "mid_mark": 14, "high_mark": 15}
        final = resolve_luna_final_result(
            pipeline(luna_range=top, improvements={"status": "skipped", "reason": "No band above"}),
            "AO4", AO, None)
        self.assertEqual(final["luna"]["improvements"], {"status": "complete", "targets": []})

    def test_missing_or_failed_improvements_are_marked_unavailable(self):
        final = resolve_luna_final_result(pipeline(improvements=None), "AO4", AO, None)
        self.assertEqual(final["luna"]["improvements"],
                         {"status": "failed", "reason": "Improvements unavailable"})


if __name__ == "__main__":
    unittest.main()
