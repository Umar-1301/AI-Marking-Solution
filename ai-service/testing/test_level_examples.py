"""Luna marking chooses the quotes that best show each skill's level from the
Luna aggregator's portions, then writes what works for each with
generate_quote_feedback in its Luna mode (a mark range given). Improvements
come from feedback_examples instead."""

import json
import os
import sys
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ.setdefault("OPENAI_API_KEY", "test-key")

import main
from specialists import feedback


TOKEN = "a" * 32
THREADS = {
    key: {
        "thread_id": f"ao4-thread-{key}",
        "thread_description": f"Skill {key}",
        "levels": [{"descriptor_id": f"ao4-{level}{key}", "text": f"{key} at level {level}"}
                   for level in range(1, 6)],
    }
    for key in "abc"
}
BAND_MARKS = [{"band": "Level 0", "marks": "0"}] + [
    {"band": f"Level {n}", "marks": f"{n * 3 - 2}–{n * 3}"} for n in range(1, 6)
]
ESSAY = "In the extract, Yusuf is scared. The verb \"tilted\" shows danger. This is effective."
PORTIONS = [
    {"text": "In the extract,", "start": 0, "end": 15, "kind": "transitional", "matches": []},
    {"text": "Yusuf is scared.", "start": 16, "end": 32, "kind": "evidence",
     "matches": [{"thread_id": "ao4-thread-a", "level": 2}]},
    {"text": "The verb \"tilted\" shows danger.", "start": 33, "end": 64, "kind": "evidence",
     "matches": [{"thread_id": "ao4-thread-a", "level": 3}, {"thread_id": "ao4-thread-c", "level": 3}]},
    {"text": "This is effective.", "start": 65, "end": 83, "kind": "evidence",
     "matches": [{"thread_id": "ao4-thread-b", "level": 2}]},
]
RANGE = {"status": "complete", "low_mark": 5, "mid_mark": 6, "high_mark": 7, "max_mark": 15}


def selection_response(picks, token=TOKEN):
    parsed = feedback.LevelExamplesResult(delimiter_token=token, examples=[
        feedback.LevelExample(evidence_id=evidence_id, thread_keys=keys, reason=reason)
        for evidence_id, keys, reason in picks
    ])
    return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(refusal=None, parsed=parsed))])


def parsed_response(parsed):
    return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(refusal=None, parsed=parsed))])


class ChoosingBestQuotesTests(unittest.TestCase):
    def choose(self, response):
        sent = {}

        def wrap(text):
            sent["payload"] = json.loads(text)
            return text, TOKEN

        def parse(**request):
            sent["request"] = request
            return response

        with patch("specialists.feedback.ms_ocr_sanitisation.wrap_for_prompt", side_effect=wrap), \
             patch("specialists.feedback._specialist_parse", side_effect=parse):
            result = feedback.generate_level_examples("Evaluate fear", PORTIONS, THREADS, (5, 7))
        return result, sent

    def test_only_evidence_portions_are_sent_in_reading_order_with_their_skills_and_levels(self):
        _, sent = self.choose(selection_response([]))
        payload = sent["payload"]
        self.assertEqual(payload["question"], "Evaluate fear")
        self.assertEqual(payload["mark_range"], "5–7")
        self.assertEqual([item["evidence_id"] for item in payload["evidence"]], ["q1", "q2", "q3"])
        # The level each passage shows, and no band above it.
        self.assertEqual(payload["evidence"][1]["skills"], [
            {"thread_key": "a", "level": 3, "descriptor": "a at level 3"},
            {"thread_key": "c", "level": 3, "descriptor": "c at level 3"},
        ])
        prompt = sent["request"]["messages"][0]["content"]
        self.assertIn("best show the level the student reached", prompt)
        self.assertIn("throughout", prompt)
        self.assertNotIn("next band", prompt)

    def test_picks_come_back_with_their_place_levels_and_reason(self):
        result, _ = self.choose(selection_response([
            ("q2", ["a", "c"], "Explains the verb's effect, the clearest Level 3 analysis."),
            ("q3", ["b"], "The only judgement about the writer's success."),
        ]))
        self.assertEqual(result["status"], "complete")
        self.assertEqual(result["examples"], [
            {"evidence_id": "q2", "quote": "The verb \"tilted\" shows danger.", "start": 33, "end": 64,
             "thread_keys": ["a", "c"], "levels": {"a": 3, "c": 3},
             "reason": "Explains the verb's effect, the clearest Level 3 analysis."},
            {"evidence_id": "q3", "quote": "This is effective.", "start": 65, "end": 83,
             "thread_keys": ["b"], "levels": {"b": 2},
             "reason": "The only judgement about the writer's success."},
        ])

    def test_picks_that_do_not_fit_their_portion_are_dropped(self):
        result, _ = self.choose(selection_response([
            ("q9", ["a"], "Not a real portion."),
            ("q1", ["c"], "Thread c is not on this portion."),
            ("q1", ["a"], "   "),
            ("q1", ["a", "b"], "States how Yusuf feels."),
            ("q1", ["a"], "A second pick of the same portion."),
        ]))
        self.assertEqual([(e["evidence_id"], e["thread_keys"]) for e in result["examples"]], [("q1", ["a"])])

    def test_a_wrong_delimiter_token_fails(self):
        with self.assertLogs("ai-service", level="WARNING") as logs:
            result, _ = self.choose(selection_response([], token="b" * 32))
        self.assertEqual(result["status"], "failed")
        self.assertIn("Delimiter token mismatch (Luna best quotes):", "\n".join(logs.output))

    def test_no_evidence_means_no_call(self):
        with patch("specialists.feedback._specialist_parse", side_effect=AssertionError("model called")):
            result = feedback.generate_level_examples("Q", PORTIONS[:1], THREADS, (5, 7))
        self.assertEqual(result["status"], "skipped")


EXAMPLES = [
    {"evidence_id": "q2", "quote": "The verb \"tilted\" shows danger.", "start": 33, "end": 64,
     "thread_keys": ["a", "c"], "levels": {"a": 3, "c": 3}, "reason": "Clearest analysis."},
    {"evidence_id": "q3", "quote": "This is effective.", "start": 65, "end": 83,
     "thread_keys": ["b"], "levels": {"b": 2}, "reason": "The only judgement."},
]


class FeedbackForBestQuotesTests(unittest.TestCase):
    def write_feedback(self, quote_feedback):
        received = []

        def fake(question, specialist_result, threads, student_text, mark_range=None):
            received.append((question, specialist_result, threads, student_text, mark_range))
            return quote_feedback(specialist_result) if callable(quote_feedback) else quote_feedback

        with patch.object(feedback, "generate_quote_feedback", side_effect=fake):
            result = feedback.feedback_for_examples("Evaluate fear", EXAMPLES, THREADS, BAND_MARKS, RANGE, ESSAY)
        return result, received

    def test_best_quotes_go_to_generate_quote_feedback_as_a_fixed_result_with_the_range(self):
        _, received = self.write_feedback({"quote_feedback": [], "thread_comments": [], "level_summary": ""})
        self.assertEqual(len(received), 1)
        question, result, threads, text, mark_range = received[0]
        self.assertEqual((question, text), ("Evaluate fear", ESSAY))
        # The whole range, with every band it covers and those bands' descriptors.
        self.assertEqual((mark_range["low"], mark_range["high"], mark_range["max"]), (5, 7, 15))
        self.assertEqual([(band["level"], band["marks"]) for band in mark_range["bands"]],
                         [(2, "4–6"), (3, "7–9")])
        # The part of each band inside the range, so the model can't justify a 9.
        self.assertEqual([band["marks_in_range"] for band in mark_range["bands"]], [[5, 6], [7, 7]])
        self.assertEqual(mark_range["bands"][1]["descriptors"], [
            {"thread_key": key, "descriptor": f"{key} at level 3"} for key in "abc"
        ])
        self.assertIs(threads, THREADS)
        # The overall level is the middle of the Luna range: 6 is in Level 2 (4–6).
        self.assertEqual((result["level"], result["awarded_band"], result["marks"], result["max_marks"]),
                         (2, "Level 2", 6, 15))
        by_thread = {entry["thread_key"]: entry for entry in result["per_thread"]}
        self.assertEqual(by_thread["a"]["descriptor_id"], "ao4-3a")
        self.assertEqual(by_thread["a"]["evidence"], [
            {"quote": "The verb \"tilted\" shows danger.", "explanation": "Clearest analysis.",
             "descriptor_id": "ao4-3a"},
        ])
        self.assertEqual(by_thread["b"]["evidence"][0]["descriptor_id"], "ao4-2b")
        self.assertEqual(by_thread["c"]["evidence"][0]["descriptor_id"], "ao4-3c")

    def test_only_what_works_is_attached_to_each_best_quote(self):
        result, _ = self.write_feedback({
            "quote_feedback": [
                {"evidence_ids": ["a-1", "c-1"], "quote": "The verb \"tilted\" shows danger.",
                 "summary": "You explain what the verb suggests."},
                {"evidence_ids": ["b-1"], "quote": "This is effective.", "summary": "You give a view on the writer."},
            ],
            "thread_comments": [{"thread_key": "a", "label": "Skill a", "relative_position": "strongest",
                                 "comment": "Your strongest skill."}],
            "level_summary": "Clear analysis, but judgements need support.",
            "range_feedback": "Your clear explanation earns 5, and your analysis of the verb lifts it to 7.",
        })
        self.assertEqual(result["status"], "complete")
        self.assertEqual([e["what_works"] for e in result["examples"]],
                         ["You explain what the verb suggests.", "You give a view on the writer."])
        for example in result["examples"]:
            self.assertNotIn("how_to_improve", example)
            self.assertNotIn("improved_example", example)
        self.assertEqual(result["thread_comments"][0]["comment"], "Your strongest skill.")
        self.assertEqual(result["level_summary"], "Clear analysis, but judgements need support.")
        self.assertEqual(result["range_feedback"],
                         "Your clear explanation earns 5, and your analysis of the verb lifts it to 7.")

    def test_a_summary_for_each_level_in_the_range_is_passed_on(self):
        summaries = [{"level": 2, "summary": "Clear comments on fear, but your judgements stay simple."},
                     {"level": 3, "summary": "Your analysis of the verb lifts this into the higher band."}]
        result, _ = self.write_feedback({"quote_feedback": [], "thread_comments": [], "level_summary": "",
                                         "level_summaries": summaries})
        self.assertEqual(result["level_summaries"], summaries)

    def test_no_level_summaries_means_none_passed_on(self):
        result, _ = self.write_feedback({"quote_feedback": [], "thread_comments": [], "level_summary": ""})
        self.assertNotIn("level_summaries", result)

    def test_a_feedback_failure_keeps_the_chosen_quotes(self):
        def fail(_):
            raise feedback.FeedbackGenerationError("Quote feedback request failed")

        result, _ = self.write_feedback(fail)
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["reason"], "Quote feedback request failed")
        self.assertEqual([e["evidence_id"] for e in result["examples"]], ["q2", "q3"])


class RealQuoteFeedbackTests(unittest.TestCase):
    def test_the_real_generate_quote_feedback_writes_what_works_for_the_best_quotes(self):
        payloads, requests = [], []

        def wrap(text):
            payloads.append(json.loads(text))
            return text, TOKEN

        parsed = feedback.QuoteStrengthsRangeResult(
            delimiter_token=TOKEN,
            range_feedback=("Your explanation of the verb earns the bottom of the range, "
                            "and your clear view lifts it to 7; developed judgement would go higher."),
            explanations=[
                feedback.QuoteStrength(evidence_id="q1", summary="You explain the verb."),
                feedback.QuoteStrength(evidence_id="q2", summary="You give a view."),
            ],
            thread_comments=[
                feedback.ThreadComment(thread_key="a", relative_position="strongest", comment="Ideas are strongest."),
                feedback.ThreadComment(thread_key="b", relative_position="weakest", comment="Judgement is weakest."),
                feedback.ThreadComment(thread_key="c", relative_position="middle", comment="References are relevant."),
            ],
            level_summary="Clear analysis of the verb, but your judgement needs support.",
            level_summaries=[
                feedback.LevelSummary(level=3, summary="Your analysis of the verb lifts this into the higher band."),
                feedback.LevelSummary(level=2, summary="Clear comments on fear, but your judgements stay simple."),
            ],
        )

        def parse(**request):
            requests.append(request)
            return parsed_response(parsed)

        with patch("specialists.feedback.ms_ocr_sanitisation.wrap_for_prompt", side_effect=wrap), \
             patch("specialists.feedback._specialist_parse", side_effect=parse):
            result = feedback.feedback_for_examples("Evaluate fear", EXAMPLES, THREADS, BAND_MARKS, RANGE, ESSAY)

        self.assertEqual(result["status"], "complete")
        self.assertEqual(len(requests), 1)
        self.assertIs(requests[0]["response_format"], feedback.QuoteStrengthsRangeResult)
        system = requests[0]["messages"][0]["content"]
        self.assertTrue(system.startswith(feedback.STRENGTHS_SYSTEM_PROMPT))
        self.assertIn("range_feedback", system)
        self.assertIn("level_summaries", system)
        payload = payloads[0]
        self.assertEqual((payload["mark_range"]["low"], payload["mark_range"]["high"]), (5, 7))
        self.assertEqual([(band["level"], band["marks_in_range"]) for band in payload["mark_range"]["bands"]],
                         [(2, [5, 6]), (3, [7, 7])])
        self.assertTrue(result["range_feedback"].startswith("Your explanation of the verb"))
        # In the range's band order, whatever order the model wrote them in.
        self.assertEqual([item["level"] for item in result["level_summaries"]], [2, 3])
        self.assertEqual([e["what_works"] for e in result["examples"]], ["You explain the verb.", "You give a view."])
        self.assertNotIn("how_to_improve", result["examples"][0])
        self.assertEqual([c["relative_position"] for c in result["thread_comments"]], ["strongest", "weakest", "middle"])
        self.assertTrue(result["level_summary"])
        # The quote shared by skills a and c is one card, described at each
        # skill's level, with no band above it to aim at.
        self.assertEqual(payload["fixed_level"], 2)
        self.assertNotIn("next_level", payload)
        first = payload["evidence"][0]
        self.assertEqual([f["descriptor_id"] for f in first["facets"]], ["ao4-3a", "ao4-3c"])
        for facet in first["facets"]:
            self.assertNotIn("next_level_descriptor_id", facet)
            self.assertNotIn("next_level_descriptor_text", facet)


class StrengthsOnlyTests(unittest.TestCase):
    def test_the_strengths_prompt_is_the_live_one_without_its_improvement_instructions(self):
        prompt = feedback.STRENGTHS_SYSTEM_PROMPT
        self.assertIn("summary: exactly one concise sentence, addressed to the student", prompt)
        self.assertIn("identify one specific thing the student's response does well", prompt)
        self.assertIn("Also return exactly one thread_comment", prompt)
        self.assertIn("Also return level_summary", prompt)
        for improvement in ("how to improve", "next_level", "explanation:", "develop their response"):
            self.assertNotIn(improvement, prompt)

    def test_what_works_is_written_to_the_student_in_plain_words(self):
        # The cards are read by the student: "You show...", never "The
        # response shows...", and not in the mark scheme's examiner wording.
        prompt = " ".join(feedback.STRENGTHS_SYSTEM_PROMPT.split())  # line breaks aside
        self.assertIn('Write each summary to the student, as "you"', prompt)
        self.assertIn('Never refer to "the response", "the student", "the essay" or "the answer"', prompt)
        self.assertIn("do not copy their phrasing", prompt)

    def test_the_specialist_prompt_keeps_its_own_wording(self):
        prompt = " ".join(feedback.SYSTEM_PROMPT.split())
        self.assertNotIn('Write each summary to the student, as "you"', prompt)
        self.assertIn("summary: exactly one concise sentence saying what works well", prompt)

    def call(self, summary):
        parsed = feedback.QuoteStrengthsRangeResult(
            delimiter_token=TOKEN, level_summary="", thread_comments=[], range_feedback="", level_summaries=[],
            explanations=[feedback.QuoteStrength(evidence_id="q1", summary=summary)])
        result = {"level": 2, "awarded_band": "Level 2", "marks": 6, "max_marks": 15, "per_thread": [
            {"thread_key": "a", "descriptor_id": "ao4-2a", "evidence": [
                {"quote": "Yusuf is scared.", "explanation": "x", "descriptor_id": "ao4-2a"}]}]}
        with patch("specialists.feedback.ms_ocr_sanitisation.wrap_for_prompt", return_value=("w", TOKEN)), \
             patch("specialists.feedback._specialist_parse", return_value=parsed_response(parsed)):
            return feedback.generate_quote_feedback(
                "Q", result, {"a": THREADS["a"]}, ESSAY, mark_range={"low": 5, "high": 7, "max": 15, "bands": []})

    def test_a_strength_comes_back_without_an_improvement(self):
        written = self.call("You state Yusuf's fear clearly.")
        self.assertEqual(written["quote_feedback"], [
            {"evidence_ids": ["a-1"], "quote": "Yusuf is scared.", "summary": "You state Yusuf's fear clearly."},
        ])

    def test_an_empty_or_overlong_strength_fails(self):
        for summary in ("  ", "x" * 241):
            with self.assertRaises(feedback.FeedbackGenerationError):
                self.call(summary)


class RangeFeedbackCheckTests(unittest.TestCase):
    def call(self, range_feedback):
        parsed = feedback.QuoteStrengthsRangeResult(
            delimiter_token=TOKEN, explanations=[], level_summary="",
            thread_comments=[feedback.ThreadComment(thread_key="a", relative_position="similar", comment="No clear support.")],
            range_feedback=range_feedback, level_summaries=[],
        )
        result = {"level": 2, "awarded_band": "Level 2", "marks": 6, "max_marks": 15,
                  "per_thread": [{"thread_key": "a", "descriptor_id": "ao4-2a", "evidence": []}]}
        with patch("specialists.feedback.ms_ocr_sanitisation.wrap_for_prompt", return_value=("w", TOKEN)), \
             patch("specialists.feedback._specialist_parse", return_value=parsed_response(parsed)):
            return feedback.generate_quote_feedback(
                "Q", result, {"a": THREADS["a"]}, ESSAY, mark_range={"low": 5, "high": 7, "max": 15, "bands": []})

    def test_range_feedback_is_returned(self):
        self.assertEqual(self.call("It earns 5 to 7.")["range_feedback"], "It earns 5 to 7.")

    def test_empty_or_overlong_range_feedback_is_left_out(self):
        self.assertNotIn("range_feedback", self.call("  "))
        self.assertNotIn("range_feedback", self.call("x" * 801))


LOWER = "Clear comments on fear, but your judgements stay simple."
HIGHER = "Your analysis of the verb lifts this into the higher band."
TWO_BANDS = [{"level": 2, "marks": "4–6", "marks_in_range": [5, 6], "descriptors": []},
             {"level": 3, "marks": "7–9", "marks_in_range": [7, 7], "descriptors": []}]


class LevelSummariesCheckTests(unittest.TestCase):
    """A one-sentence summary for each level a range covers, so the row can
    explain whichever level the teacher picks. All or none: one bad entry
    drops them all, and the row falls back to the middle mark's summary."""

    def call(self, summaries, bands=TWO_BANDS):
        parsed = feedback.QuoteStrengthsRangeResult(
            delimiter_token=TOKEN, explanations=[], level_summary="", range_feedback="It spans 5 to 7.",
            thread_comments=[feedback.ThreadComment(thread_key="a", relative_position="similar", comment="No clear support.")],
            level_summaries=[feedback.LevelSummary(level=level, summary=summary) for level, summary in summaries],
        )
        result = {"level": 2, "awarded_band": "Level 2", "marks": 6, "max_marks": 15,
                  "per_thread": [{"thread_key": "a", "descriptor_id": "ao4-2a", "evidence": []}]}
        with patch("specialists.feedback.ms_ocr_sanitisation.wrap_for_prompt", return_value=("w", TOKEN)), \
             patch("specialists.feedback._specialist_parse", return_value=parsed_response(parsed)):
            return feedback.generate_quote_feedback(
                "Q", result, {"a": THREADS["a"]}, ESSAY,
                mark_range={"low": 5, "high": 7, "max": 15, "bands": bands})

    def test_one_summary_per_level_comes_back_in_band_order(self):
        written = self.call([(3, f"  {HIGHER} "), (2, LOWER)])
        self.assertEqual(written["level_summaries"], [{"level": 2, "summary": LOWER},
                                                      {"level": 3, "summary": HIGHER}])

    def test_a_missing_extra_or_repeated_level_drops_them_all(self):
        for summaries in ([(2, LOWER)], [(2, LOWER), (3, HIGHER), (4, HIGHER)], [(2, LOWER), (2, LOWER)]):
            self.assertNotIn("level_summaries", self.call(summaries))

    def test_an_empty_long_or_multi_sentence_summary_drops_them_all(self):
        for bad in ("  ", "x" * 140 + ".", "Clear comments. Simple judgements."):
            self.assertNotIn("level_summaries", self.call([(2, bad), (3, HIGHER)]))

    def test_a_range_inside_one_band_has_no_level_summaries(self):
        self.assertNotIn("level_summaries", self.call([(2, LOWER)], bands=TWO_BANDS[:1]))

    def test_the_rest_of_the_feedback_is_kept_when_they_are_dropped(self):
        written = self.call([(2, LOWER)])
        self.assertEqual(written["range_feedback"], "It spans 5 to 7.")


class RangePromptTests(unittest.TestCase):
    """The range prompt: the middle mark is not settled, the range is
    described as a whole, and a summary is asked for each level."""

    def test_the_middle_mark_is_not_treated_as_the_awarded_mark(self):
        prompt = " ".join(feedback.RANGE_FEEDBACK_PROMPT.split())  # line breaks aside
        self.assertIn("fixed_level and fixed_mark are only the middle of the range", prompt)
        self.assertIn("Do not single out the middle mark", prompt)
        self.assertIn("never as a band it fails to reach", prompt)
        self.assertNotIn("what in the response earns the lowest mark", prompt)

    def test_a_summary_is_asked_for_each_level_using_the_marks_inside_the_range(self):
        prompt = " ".join(feedback.RANGE_FEEDBACK_PROMPT.split())  # line breaks aside
        self.assertIn("level_summaries", prompt)
        self.assertIn("marks_in_range", prompt)
        self.assertIn("When mark_range.bands lists only one band, return an empty list.", prompt)


class SpecialistQuoteFeedbackUnchangedTests(unittest.TestCase):
    def test_without_a_mark_range_the_prompt_payload_and_format_are_the_specialist_engines(self):
        sent = {}

        def wrap(text):
            sent["payload"] = json.loads(text)
            return text, TOKEN

        def parse(**request):
            sent.update(request)
            raise feedback.OpenAIError("stop here")

        result = {"level": 2, "awarded_band": "Level 2", "marks": 6, "max_marks": 15, "per_thread": [
            {"thread_key": "a", "descriptor_id": "ao4-2a", "evidence": [
                {"quote": "Yusuf is scared.", "explanation": "x"}]}]}
        with patch("specialists.feedback.ms_ocr_sanitisation.wrap_for_prompt", side_effect=wrap), \
             patch("specialists.feedback._specialist_parse", side_effect=parse):
            with self.assertRaises(feedback.FeedbackGenerationError):
                feedback.generate_quote_feedback("Q", result, {"a": THREADS["a"]}, ESSAY)
        self.assertEqual(sent["messages"][0]["content"], feedback.SYSTEM_PROMPT)
        self.assertIs(sent["response_format"], feedback.QuoteFeedbackResult)
        self.assertEqual(sent["payload"]["next_level"], 3)
        self.assertEqual(sent["payload"]["evidence"][0]["facets"][0]["next_level_descriptor_id"], "ao4-3a")

    def test_the_live_prompt_text_is_byte_for_byte_what_it_was(self):
        # SYSTEM_PROMPT is now assembled from parts shared with the batch's
        # strengths-only prompt; live marking must still send the same text.
        import hashlib
        self.assertEqual(hashlib.sha256(feedback.SYSTEM_PROMPT.encode()).hexdigest(),
                         "c9699ded54caacd87ae60f7395947df0f85caa8f8a954e5a03685ffc52d257af")


class ExplicitDescriptorTests(unittest.TestCase):
    def test_a_quote_carrying_its_descriptor_uses_it_instead_of_its_step_position(self):
        result = {"level": 2, "awarded_band": "Level 2", "marks": 6, "max_marks": 15, "per_thread": [
            {"thread_key": "a", "descriptor_id": "ao4-3a", "evidence": [
                {"quote": "Yusuf is scared.", "explanation": "x", "descriptor_id": "ao4-3a"},
            ]},
        ]}
        groups = feedback.collect_quote_context(result, {"a": THREADS["a"]}, ESSAY)
        self.assertEqual(groups[0]["facets"][0]["descriptor_id"], "ao4-3a")
        self.assertEqual(groups[0]["facets"][0]["descriptor_text"], "a at level 3")
        self.assertEqual(groups[0]["facets"][0]["next_level_descriptor_id"], "ao4-4a")


if __name__ == "__main__":
    unittest.main()
