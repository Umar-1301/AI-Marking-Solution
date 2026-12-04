import json
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from specialists.feedback import (
    FeedbackGenerationError,
    QuoteExplanation,
    QuoteFeedbackResult,
    ThreadComment,
    _thread_context,
    collect_quote_context,
    generate_quote_feedback,
)
from specialists.resolve import resolve_specialist_final_result


THREADS = {
    "a": {
        "thread_description": "Ideas and interpretation",
        "levels": [
            {"descriptor_id": "ao4-1a", "text": "Simple comment"},
            {"descriptor_id": "ao4-2a", "text": "Explains an idea"},
        ],
    },
    "b": {
        "thread_description": "Judgement about the text",
        "levels": [
            {"descriptor_id": "ao4-1b", "text": "Simple view"},
            {"descriptor_id": "ao4-2b", "text": "Supported judgement"},
        ],
    },
}


def specialist_result():
    return {
        "ao": "AO4", "level": 2, "awarded_band": "Level 2",
        "marks": 5, "max_marks": 6, "missing_threads": [],
        "per_thread": [
            {"thread_key": "a", "descriptor_id": "ao4-2a", "evidence": [
                {"quote": "The storm hides the path.", "explanation": "The setting conceals danger."},
            ]},
            {"thread_key": "b", "descriptor_id": "ao4-2b", "evidence": [
                {"quote": "The storm hides the path.", "explanation": "This supports a judgement about risk."},
                {"quote": "She keeps walking.", "explanation": "The student notices her persistence."},
            ]},
        ],
    }


def response(*items, token="test-token", thread_comments=None,
             level_summary="Your explanation of danger is strongest, while limited judgement holds the response back."):
    if thread_comments is None:
        thread_comments = [
            {"thread_key": "a", "relative_position": "strongest",
             "comment": "Your ideas are strongest because you explain danger through the setting."},
            {"thread_key": "b", "relative_position": "weakest",
             "comment": "Your judgement is weakest because it is less developed."},
        ]
    parsed = QuoteFeedbackResult(
        delimiter_token=token,
        explanations=[QuoteExplanation(**item) for item in items],
        thread_comments=[ThreadComment(**item) for item in thread_comments],
        level_summary=level_summary,
    )
    return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(
        refusal=None, parsed=parsed,
    ))])


class SpecialistFeedbackTests(unittest.TestCase):
    def test_thread_synopses_receive_awarded_descriptors_and_evidence_links(self):
        threads = {
            key: {**thread, "levels": [
                *thread["levels"],
                {"descriptor_id": f"ao4-3{key}", "text": f"Developed analysis for {key}"},
            ]}
            for key, thread in THREADS.items()
        }
        result = specialist_result()
        result["per_thread"][0]["descriptor_id"] = "ao4-3a"
        groups = collect_quote_context(result, threads, "The storm hides the path. She keeps walking.")
        contexts = _thread_context(result, threads, groups)
        self.assertEqual([item["thread_awarded_level"] for item in contexts], [3, 2])
        self.assertEqual(contexts[0]["thread_awarded_descriptor"], "Developed analysis for a")
        self.assertEqual(contexts[0]["overall_awarded_descriptor"], "Explains an idea")
        self.assertEqual(contexts[1]["evidence_ids"], ["q1", "q2"])


    def test_thread_comment_is_requested_even_when_a_thread_has_no_verified_quote(self):
        result = specialist_result()
        result["per_thread"][1]["evidence"] = []
        fake_response = response({
            "evidence_id": "q1", "summary": "You explain the danger through setting.",
            "explanation": "Develop how this changes your view of the scene.",
        })
        with patch("specialists.feedback.ms_ocr_sanitisation.wrap_for_prompt",
                   side_effect=lambda text: (text, "test-token")), \
             patch("specialists.feedback._specialist_parse", return_value=fake_response) as model:
            bundle = generate_quote_feedback(
                "How is danger shown?", result, THREADS, "The storm hides the path."
            )
        payload = json.loads(model.call_args.kwargs["messages"][1]["content"])
        self.assertEqual(payload["threads"][1]["evidence_ids"], [])
        self.assertEqual(len(bundle["thread_comments"]), 2)

    def test_overlapping_quote_spans_get_one_feedback_item_covering_both_analyses(self):
        result = specialist_result()
        essay = "The wave creates fear and helplessness as it reaches the boat. She keeps walking."
        result["per_thread"][0]["evidence"][0]["quote"] = (
            "The wave creates fear and helplessness as it reaches the boat."
        )
        result["per_thread"][1]["evidence"][0]["quote"] = (
            "creates fear and helplessness as it reaches the boat"
        )
        groups = collect_quote_context(result, THREADS, essay)
        self.assertEqual(len(groups), 2)
        self.assertEqual(groups[0]["evidence_ids"], ["a-1", "b-1"])
        self.assertEqual(groups[0]["quote"], result["per_thread"][0]["evidence"][0]["quote"])
        self.assertEqual(len(groups[0]["facets"]), 2)

        fake_response = response(
            {"evidence_id": "q1",
             "summary": "You connect the wave's action with the fear and helplessness it creates.",
             "explanation": "Develop this by explaining how the boat's danger shapes your judgement of the scene."},
            {"evidence_id": "q2", "summary": "You notice that she continues walking.",
             "explanation": "Explain what that decision reveals about her response to danger."},
        )
        with patch("specialists.feedback.ms_ocr_sanitisation.wrap_for_prompt",
                   side_effect=lambda text: (text, "test-token")), \
             patch("specialists.feedback._specialist_parse", return_value=fake_response) as model:
            bundle = generate_quote_feedback("How is danger shown?", result, THREADS, essay)

        payload = json.loads(model.call_args.kwargs["messages"][1]["content"])
        self.assertEqual(len(payload["evidence"]), 2)
        self.assertEqual(len(payload["evidence"][0]["facets"]), 2)
        self.assertEqual(bundle["quote_feedback"][0]["evidence_ids"], ["a-1", "b-1"])
        self.assertEqual(bundle["quote_feedback"][0]["summary"], fake_response.choices[0].message.parsed.explanations[0].summary)
        self.assertEqual([item["thread_key"] for item in bundle["thread_comments"]], ["a", "b"])
        self.assertEqual([item["relative_position"] for item in bundle["thread_comments"]],
                         ["strongest", "weakest"])
        self.assertEqual(bundle["level_summary"], fake_response.choices[0].message.parsed.level_summary)

    def test_quotes_with_only_a_small_overlap_remain_separate(self):
        result = specialist_result()
        essay = "The wave creates fear and helplessness makes the boat seem unsafe."
        result["per_thread"][0]["evidence"][0]["quote"] = "The wave creates fear and helplessness"
        result["per_thread"][1]["evidence"][0]["quote"] = "helplessness makes the boat seem unsafe."
        result["per_thread"][1]["evidence"] = result["per_thread"][1]["evidence"][:1]
        groups = collect_quote_context(result, THREADS, essay)
        self.assertEqual(len(groups), 2)

    def test_feedback_receives_the_next_overall_level_for_each_quote_skill(self):
        threads = {
            key: {
                **thread,
                "levels": [
                    *thread["levels"],
                    {"descriptor_id": f"ao4-3{key}", "text": f"Developed {key} analysis"},
                ],
            }
            for key, thread in THREADS.items()
        }
        fake_response = response(
            {"evidence_id": "q1", "summary": "You link the setting to danger.",
             "explanation": "Develop that link by explaining how the hidden path increases the risk."},
            {"evidence_id": "q2", "summary": "You notice the character's persistence.",
             "explanation": "Explain how her decision to continue shapes your judgement of the risk."},
        )
        with patch("specialists.feedback.ms_ocr_sanitisation.wrap_for_prompt",
                   side_effect=lambda text: (text, "test-token")), \
             patch("specialists.feedback._specialist_parse", return_value=fake_response) as model:
            generate_quote_feedback(
                "How is danger shown?", specialist_result(), threads,
                "The storm hides the path. She keeps walking."
            )

        payload = json.loads(model.call_args.kwargs["messages"][1]["content"])
        self.assertEqual(payload["fixed_level"], 2)
        self.assertEqual(payload["next_level"], 3)
        self.assertEqual(
            [facet["next_level_descriptor_id"] for facet in payload["evidence"][0]["facets"]],
            ["ao4-3a", "ao4-3b"],
        )
        self.assertEqual(
            [facet["next_level_descriptor_text"] for facet in payload["evidence"][0]["facets"]],
            ["Developed a analysis", "Developed b analysis"],
        )

        top_result = specialist_result()
        top_result["level"] = 3
        top_groups = collect_quote_context(
            top_result, threads, "The storm hides the path. She keeps walking."
        )
        self.assertIsNone(top_groups[0]["facets"][0]["next_level_descriptor_text"])

    def test_full_delimiter_echo_is_verified_against_the_issued_token(self):
        token = "a" * 32
        fake_response = response(
            {"evidence_id": "q1", "summary": "Danger is made concrete",
             "explanation": "The hidden path makes the danger tangible in the student's reading."},
            {"evidence_id": "q2", "summary": "A sense of persistence",
             "explanation": "The later reference supports a judgement about continuing despite the danger."},
            token=f"<<<END_MARK_SCHEME_OCR_{token}>>>",
        )
        with patch("specialists.feedback.ms_ocr_sanitisation.wrap_for_prompt", return_value=("wrapped", token)), \
             patch("specialists.feedback._specialist_parse", return_value=fake_response):
            self.assertEqual(
                len(generate_quote_feedback("How is danger shown?", specialist_result(), THREADS,
                                            "The storm hides the path. She keeps walking.")["quote_feedback"]), 2
            )

        fake_response.choices[0].message.parsed.delimiter_token = f"<<<END_MARK_SCHEME_OCR_{'b' * 32}>>>"
        with patch("specialists.feedback.ms_ocr_sanitisation.wrap_for_prompt", return_value=("wrapped", token)), \
             patch("specialists.feedback._specialist_parse", return_value=fake_response):
            with self.assertRaises(FeedbackGenerationError):
                generate_quote_feedback("How is danger shown?", specialist_result(), THREADS,
                                        "The storm hides the path. She keeps walking.")

    def test_shared_quote_is_one_card_with_both_threads_and_one_explanation(self):
        groups = collect_quote_context(
            specialist_result(), THREADS, "The storm hides the path. She keeps walking."
        )
        self.assertEqual(len(groups), 2)
        self.assertEqual(groups[0]["evidence_ids"], ["a-1", "b-1"])
        self.assertEqual([facet["thread_key"] for facet in groups[0]["facets"]], ["a", "b"])

        fake_response = response(
            {"evidence_id": "q1", "summary": "A convincing sense of danger",
             "explanation": "The hidden path makes the danger concrete. It also supports the student's judgement that continuing is risky."},
            {"evidence_id": "q2", "summary": "Attention to persistence",
             "explanation": "The student's reference to her continuing shows attention to how she responds to danger."},
        )
        with patch("specialists.feedback.ms_ocr_sanitisation.wrap_for_prompt", side_effect=lambda text: (text, "test-token")), \
             patch("specialists.feedback._specialist_parse", return_value=fake_response) as model:
            bundle = generate_quote_feedback(
                "How is danger shown?", specialist_result(), THREADS,
                "The storm hides the path. She keeps walking."
            )

        cards = bundle["quote_feedback"]
        self.assertEqual(len(cards), 2)
        self.assertEqual(cards[0]["quote"], "The storm hides the path.")
        self.assertEqual(cards[0]["evidence_ids"], ["a-1", "b-1"])
        self.assertIn("continuing is risky", cards[0]["explanation"])
        self.assertIn("summary", cards[0])
        payload = json.loads(model.call_args.kwargs["messages"][1]["content"])
        self.assertEqual(payload["fixed_mark"], 5)
        self.assertEqual(len(payload["evidence"][0]["facets"]), 2)
        self.assertEqual(payload["evidence"][0]["quote"], "The storm hides the path.")
        self.assertEqual([item["thread_key"] for item in payload["threads"]], ["a", "b"])
        self.assertEqual(payload["threads"][0]["thread_awarded_descriptor"], "Explains an idea")
        self.assertEqual(payload["threads"][0]["evidence_ids"], ["q1"])
        self.assertEqual(payload["threads"][1]["evidence_ids"], ["q1", "q2"])

        final = resolve_specialist_final_result(specialist_result(), THREADS)
        self.assertEqual(final["result"]["score"], 5)
        self.assertEqual([item["evidence_id"] for item in final["result"]["evidence"]],
                         ["a-1", "b-1", "b-2"])

    def test_missing_feedback_for_a_quote_fails_instead_of_misassigning_text(self):
        fake_response = response(
            {"evidence_id": "q1", "summary": "Danger", "explanation": "The path is obscured."},
        )
        with patch("specialists.feedback.ms_ocr_sanitisation.wrap_for_prompt", return_value=("wrapped", "test-token")), \
             patch("specialists.feedback._specialist_parse", return_value=fake_response):
            with self.assertRaises(FeedbackGenerationError):
                generate_quote_feedback("How is danger shown?", specialist_result(), THREADS,
                                        "The storm hides the path. She keeps walking.")

    def test_missing_quote_gets_no_supplement_but_remains_in_original_evidence(self):
        fake_response = response({
            "evidence_id": "q1", "summary": "Danger in the setting",
            "explanation": "The hidden path makes the student's view of danger more specific.",
        })
        with patch("specialists.feedback.ms_ocr_sanitisation.wrap_for_prompt",
                   return_value=("wrapped", "test-token")), \
             patch("specialists.feedback._specialist_parse", return_value=fake_response), \
             patch("specialists.feedback.print", create=True) as log:
            bundle = generate_quote_feedback(
                "How is danger shown?", specialist_result(), THREADS,
                "The storm hides the path."
            )
        cards = bundle["quote_feedback"]
        self.assertEqual(cards[0]["evidence_ids"], ["a-1", "b-1"])
        self.assertEqual(len(cards), 1)
        self.assertEqual(log.call_count, 1)
        self.assertIn("[FEEDBACK QUOTE CHECK] dropped evidence_ids=['b-2']", log.call_args.args[0])
        self.assertIn("quote='She keeps walking.'", log.call_args.args[0])
        self.assertEqual(log.call_args.kwargs["flush"], True)
        original = resolve_specialist_final_result(specialist_result(), THREADS)["result"]["evidence"]
        self.assertEqual(len(original), 3)
        self.assertEqual(original[-1]["quote"], "She keeps walking.")

    def test_invalid_thread_mapping_does_not_discard_valid_quote_feedback(self):
        fake_response = response(
            {"evidence_id": "q1", "summary": "You connect setting and danger.",
             "explanation": "Explain how the hidden path increases the risk."},
            {"evidence_id": "q2", "summary": "You notice her persistence.",
             "explanation": "Develop what her decision reveals about danger."},
            thread_comments=[{"thread_key": "a", "relative_position": "strongest",
                              "comment": "Only one thread was returned."}],
        )
        with patch("specialists.feedback.ms_ocr_sanitisation.wrap_for_prompt",
                   return_value=("wrapped", "test-token")), \
             patch("specialists.feedback._specialist_parse", return_value=fake_response), \
             patch("specialists.feedback.print", create=True):
            bundle = generate_quote_feedback(
                "How is danger shown?", specialist_result(), THREADS,
                "The storm hides the path. She keeps walking."
            )
        self.assertEqual(len(bundle["quote_feedback"]), 2)
        self.assertEqual(bundle["thread_comments"], [])

    def test_missing_weakest_ranking_drops_only_thread_comments(self):
        fake_response = response(
            {"evidence_id": "q1", "summary": "You connect setting and danger.",
             "explanation": "Explain how the hidden path increases the risk."},
            {"evidence_id": "q2", "summary": "You notice her persistence.",
             "explanation": "Develop what her decision reveals about danger."},
            thread_comments=[
                {"thread_key": "a", "relative_position": "strongest",
                 "comment": "Your ideas are strongest because you explain the danger."},
                {"thread_key": "b", "relative_position": "middle",
                 "comment": "Your judgement is partly developed."},
            ],
        )
        with patch("specialists.feedback.ms_ocr_sanitisation.wrap_for_prompt",
                   return_value=("wrapped", "test-token")), \
             patch("specialists.feedback._specialist_parse", return_value=fake_response), \
             patch("specialists.feedback.print", create=True):
            bundle = generate_quote_feedback(
                "How is danger shown?", specialist_result(), THREADS,
                "The storm hides the path. She keeps walking."
            )
        self.assertEqual(len(bundle["quote_feedback"]), 2)
        self.assertEqual(bundle["thread_comments"], [])

    def test_marking_keeps_original_mark_and_evidence_with_separate_feedback(self):
        import main

        cards = [{
            "evidence_ids": ["a-1", "b-1"], "quote": "The storm hides the path.",
            "summary": "A convincing sense of danger",
            "explanation": "The obscured path makes danger concrete and supports the student's judgement.",
        }]
        thread_extraction = {
            "marks_available": 6,
            "assessment_objectives": {
                "AO4": {
                    "band_marks": [
                        {"band": "Level 1", "marks": "1-3"},
                        {"band": "Level 2", "marks": "4-6"},
                    ],
                    "threads": THREADS,
                },
            },
        }
        scheme = {
            "description": "How is danger shown?",
            "assessment_objectives": [{"ao": "AO4", "description": "Evaluate the text"}],
        }
        with patch.object(main, "get_similar", return_value=[]), \
             patch.object(main, "get_examples_by_band", return_value=[]), \
             patch.object(main, "generate_llm_response", return_value={
                 "score": 2, "maxScore": 6, "rubric_breakdown": [{"awarded_band": "Level 1"}],
             }), \
             patch.object(main, "mark_ao_with_specialists", return_value=specialist_result()), \
             patch.object(main, "generate_quote_feedback", return_value={
                 "quote_feedback": cards,
                 "thread_comments": [
                     {"thread_key": "a", "label": "Ideas and interpretation",
                      "comment": "You explain how the setting creates danger."},
                     {"thread_key": "b", "label": "Judgement about the text",
                      "comment": "Your judgement is supported but needs more development."},
                 ],
             }) as feedback:
            result = main._mark_ocr_text(
                "The storm hides the path. She keeps walking.",
                json.dumps(scheme), json.dumps(thread_extraction), "How is danger shown?",
                time.monotonic() + 60,
            )

        self.assertEqual(result["score"], 2)
        self.assertEqual(result["final_result"]["result"]["score"], 5)
        self.assertEqual(result["final_result"]["quote_feedback"], cards)
        self.assertEqual(len(result["final_result"]["thread_comments"]), 2)
        self.assertEqual(
            result["final_result"]["result"]["evidence"],
            resolve_specialist_final_result(specialist_result(), THREADS)["result"]["evidence"],
        )
        feedback.assert_called_once()

    def test_feedback_failure_keeps_the_mark_and_does_not_retry_marking(self):
        import main

        with patch.object(main, "get_similar", return_value=[]), \
             patch.object(main, "get_examples_by_band", return_value=[]), \
             patch.object(main, "general_engine_ao", return_value=("AO4", {
                 "band_marks": [], "threads": THREADS,
             })), \
             patch.object(main, "generate_llm_response", return_value={
                 "score": 2, "maxScore": 6, "rubric_breakdown": [{"awarded_band": "Level 1"}],
             }), \
             patch.object(main, "mark_ao_with_specialists", return_value=specialist_result()) as specialist, \
             patch.object(main, "generate_quote_feedback", side_effect=FeedbackGenerationError("failed")):
            result = main._mark_ocr_text(
                "The storm hides the path.",
                json.dumps({"description": "How is danger shown?"}),
                json.dumps({"marks_available": 6}),
                "How is danger shown?", time.monotonic() + 60,
            )
        self.assertEqual(result["final_result"]["status"], "complete")
        self.assertEqual(result["final_result"]["result"]["score"], 5)
        self.assertEqual(len(result["final_result"]["result"]["evidence"]), 3)
        self.assertNotIn("quote_feedback", result["final_result"])
        specialist.assert_called_once()

    def test_feedback_is_skipped_when_the_marking_deadline_is_close(self):
        import main

        with patch.object(main, "get_similar", return_value=[]), \
             patch.object(main, "get_examples_by_band", return_value=[]), \
             patch.object(main, "general_engine_ao", return_value=("AO4", {
                 "band_marks": [], "threads": THREADS,
             })), \
             patch.object(main, "generate_llm_response", return_value={
                 "score": 2, "maxScore": 6, "rubric_breakdown": [{"awarded_band": "Level 1"}],
             }), \
             patch.object(main, "mark_ao_with_specialists", return_value=specialist_result()), \
             patch.object(main, "generate_quote_feedback") as feedback:
            result = main._mark_ocr_text(
                "The storm hides the path.",
                json.dumps({"description": "How is danger shown?"}),
                json.dumps({"marks_available": 6}),
                "How is danger shown?", time.monotonic() + 10,
            )
        self.assertEqual(result["final_result"]["result"]["score"], 5)
        feedback.assert_not_called()


if __name__ == "__main__":
    unittest.main()
