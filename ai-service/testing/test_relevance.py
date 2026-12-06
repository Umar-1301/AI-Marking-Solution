import json
import time
import unittest
from unittest.mock import patch

from pydantic import ValidationError

from schemas.marking_result_schema import MarkingResult
from specialists.relevance import off_task_final_result


QUESTION = "How does the writer create fear and helplessness in this extract?"
ESSAY = 'The word "careful" suggests that the man is kind.'
THREADS = {
    "a": {"thread_description": "Ideas", "levels": [
        {"descriptor_id": "ao4-1a", "text": "Description of ideas"},
        {"descriptor_id": "ao4-2a", "text": "Comment on ideas"},
    ]},
}
AO = {
    "marks_available": 15,
    "band_marks": [
        {"band": "Level 0", "marks": "0"},
        {"band": "Level 1", "marks": "1-3"},
        {"band": "Level 2", "marks": "4-6"},
    ],
    "threads": THREADS,
}


def holistic(score=3, band="Level 1"):
    return {
        "score": score,
        "maxScore": 15,
        "answer_relevance": "off_task",
        "answer_relevance_reason": "The response discusses the man's kindness instead of how fear and helplessness are created.",
        "actionable_steps": ["Link the word choice to fear or helplessness in the extract."],
        "rubric_breakdown": [{
            "awarded_band": band,
            "evidence_supporting_awarded_band": [{
                "descriptor_id": "ao4-1a", "status": "met",
                "evidence": [{"quote": 'The word "careful" suggests that the man is kind.',
                              "explanation": "The student interprets a word from the text."}],
            }],
        }],
    }


class OffTaskRelevanceTests(unittest.TestCase):
    def test_holistic_schema_accepts_only_binary_relevance(self):
        payload = {
            "max_score_detected": 15,
            "delimiter_token": "example-token",
            "actionable_steps": [],
            "rubric_breakdown": [],
            "teacher_review_required": False,
            "question_mismatch": False,
            "question_mismatch_reason": None,
            "answer_relevance": "off_task",
            "answer_relevance_reason": "The answer discusses kindness instead of fear.",
        }
        self.assertEqual(MarkingResult.model_validate(payload).answer_relevance, "off_task")
        self.assertEqual(MarkingResult.model_validate({**payload, "answer_relevance": "on_task"}).answer_relevance,
                         "on_task")
        with self.assertRaises(ValidationError):
            MarkingResult.model_validate({**payload, "answer_relevance": "partly_on_task"})

    def test_holistic_level_one_mark_and_ocr_quote_feed_existing_cards(self):
        result = off_task_final_result(holistic(), "AO4", AO, ESSAY, QUESTION)
        self.assertEqual(result["result"]["score"], 3)
        self.assertEqual(result["result"]["breakdown"][0]["awarded_band"], "Level 1")
        self.assertTrue(result["result"]["teacher_review_required"])
        self.assertEqual(result["result"]["evidence"][0]["quote"], ESSAY)
        self.assertEqual(result["quote_feedback"][0]["evidence_ids"], ["off-task-1"])
        self.assertIn("fear or helplessness", result["quote_feedback"][0]["explanation"])

    def test_conflicting_higher_mark_is_capped_without_higher_band_cards(self):
        result = off_task_final_result(holistic(5, "Level 2"), "AO4", AO, ESSAY, QUESTION)
        self.assertEqual(result["result"]["score"], 3)
        self.assertEqual(result["result"]["original_score"], 5)
        self.assertEqual(result["result"]["delta"], -2)
        self.assertEqual(result["result"]["evidence"], [])
        self.assertEqual(result["quote_feedback"], [])

    def test_zero_mark_has_no_quote_cards(self):
        result = off_task_final_result(holistic(0, "Level 0"), "AO4", AO, ESSAY, QUESTION)
        self.assertEqual(result["result"]["score"], 0)
        self.assertEqual(result["result"]["breakdown"][0]["awarded_band"], "Level 0")
        self.assertEqual(result["result"]["evidence"], [])

    def test_unverified_quote_is_not_displayed(self):
        raw = holistic()
        raw["rubric_breakdown"][0]["evidence_supporting_awarded_band"][0]["evidence"][0]["quote"] = "Invented quotation"
        result = off_task_final_result(raw, "AO4", AO, ESSAY, QUESTION)
        self.assertEqual(result["result"]["score"], 3)
        self.assertEqual(result["result"]["evidence"], [])
        self.assertEqual(result["quote_feedback"], [])

    def test_same_quote_for_two_descriptors_becomes_one_combined_card(self):
        raw = holistic()
        raw["rubric_breakdown"][0]["evidence_supporting_awarded_band"].append({
            "descriptor_id": "ao4-1b", "status": "met",
            "evidence": [{"quote": ESSAY,
                          "explanation": "The student offers a simple view of the man."}],
        })
        ao = {**AO, "threads": {**THREADS, "b": {"levels": [
            {"descriptor_id": "ao4-1b", "text": "Limited assertions"},
        ]}}}
        result = off_task_final_result(raw, "AO4", ao, ESSAY, QUESTION)
        self.assertEqual(len(result["result"]["evidence"]), 1)
        self.assertEqual(result["result"]["evidence"][0]["descriptor_ids"],
                         ["ao4-1a", "ao4-1b"])
        self.assertIn("; the student offers", result["quote_feedback"][0]["summary"])

    def test_on_task_or_generic_question_does_not_shortcut_marking(self):
        raw = holistic()
        raw["answer_relevance"] = "on_task"
        self.assertIsNone(off_task_final_result(raw, "AO4", AO, ESSAY, QUESTION))
        raw["answer_relevance"] = "off_task"
        self.assertIsNone(off_task_final_result(raw, "AO4", AO, ESSAY, "Evaluate texts critically."))
        raw["question_mismatch"] = True
        self.assertIsNone(off_task_final_result(raw, "AO4", AO, ESSAY, QUESTION))

    def test_main_skips_specialists_and_feedback_for_off_task(self):
        import main

        extraction = {"marks_available": 15, "assessment_objectives": {"AO4": AO}}
        with patch.object(main, "get_similar", return_value=[]), \
             patch.object(main, "generate_llm_response", return_value=holistic()), \
             patch.object(main, "mark_ao_with_specialists") as specialists, \
             patch.object(main, "generate_quote_feedback") as feedback:
            result = main._mark_ocr_text(
                ESSAY, json.dumps({"description": "Evaluate texts critically"}),
                json.dumps(extraction), QUESTION, time.monotonic() + 60,
            )
        self.assertEqual(result["score"], 3)
        self.assertEqual(result["final_result"]["marking_route"], "holistic_off_task")
        self.assertEqual(result["final_result"]["result"]["score"], 3)
        specialists.assert_not_called()
        feedback.assert_not_called()


if __name__ == "__main__":
    unittest.main()
