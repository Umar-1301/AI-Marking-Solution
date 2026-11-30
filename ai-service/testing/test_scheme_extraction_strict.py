"""Per-question extraction retains usable questions and reports omissions."""

import os
from io import BytesIO
from copy import deepcopy
from types import SimpleNamespace
import unittest
from unittest import mock

os.environ.setdefault("OPENAI_API_KEY", "test-key")

import scheme_extraction
import main
from llm_service import DescriptorValidationError, ExtractionIncompleteError
from validation.scheme_checks import check_questions
from transformations.segment_transormation import transform_segment_mark_scheme


def _question(number, marks):
    return {
        "question_number": number,
        "marks": marks,
        "description": "read and respond",
        "question_text": "value not found",
        "assessment_objectives": [{
            "ao": "AO4", "marks_available": marks, "description": "evaluate",
            "bands": [
                {"band": "Level 1", "marks": f"1-{marks // 2}",
                 "descriptor": "Basic", "descriptors": ["Basic"]},
                {"band": "Level 2", "marks": f"{marks // 2 + 1}-{marks}",
                 "descriptor": "Clear", "descriptors": ["Clear"]},
            ],
        }],
        "band_constraints": [],
    }


class LongPaperSectionsTests(unittest.TestCase):
    def test_each_question_receives_only_its_own_shared_grid(self):
        row = "| Level 6 | Convincing critical analysis | 26-30 |"
        grid_a = "Section A grid. " + row + " Modern text detail." * 24
        grid_b = "Section B grid. " + row + " Poetry comparison detail." * 24
        own_a = "Question 01 Macbeth. " + "Ambition and guilt. " * 24
        own_b = "Question 25 Poetry. " + "Jealousy and trust. " * 24
        paper = grid_a + own_a + grid_b + own_b
        items = [
            {"question_number": "01", "printed_number": "01",
             "section_start": "Question 01 Macbeth"},
            {"question_number": "Section B 25", "printed_number": "25",
             "section_start": "Question 25 Poetry"},
        ]
        shared = [
            {"section_start": row, "applies_to": ["01"]},
            {"section_start": row, "applies_to": ["25"]},
        ]
        with mock.patch.object(scheme_extraction, "_LONG_PAPER", 100):
            texts = scheme_extraction.question_texts(paper, items, shared)
        self.assertIn("Modern text detail", texts["01"])
        self.assertNotIn("Poetry comparison", texts["01"])
        self.assertIn("Poetry comparison", texts["Section B 25"])
        self.assertNotIn("Modern text detail", texts["Section B 25"])
        self.assertLess(texts["Section B 25"].index("Poetry comparison"),
                        texts["Section B 25"].index("Jealousy"))

    def test_short_paper_uses_whole_text(self):
        text = "Question 01. Mark against the grid."
        items = [{"question_number": "01", "section_start": "Question 01"}]
        self.assertEqual(scheme_extraction.question_texts(text, items, []), {"01": text})


class StrictExtractionTests(unittest.TestCase):
    def setUp(self):
        self.parallel = mock.patch.object(
            scheme_extraction, "run_calls", side_effect=lambda calls: [call() for call in calls]
        )
        self.parallel.start()
        self.addCleanup(self.parallel.stop)

    def test_outline_and_all_questions_are_required_with_remaining_timeout(self):
        seen = []

        def outline(wrapped, token, timeout_seconds=None):
            seen.append(("outline", token, timeout_seconds))
            self.assertIn(token, wrapped)
            return {"total_marks": 12, "questions": [
                {"question_number": "01", "marks": 6, "description": "first"},
                {"question_number": "02", "marks": 6, "description": "second"},
            ], "shared_sections": []}

        def extract(wrapped, token, number, marks, description, all_numbers,
                    timeout_seconds=None):
            seen.append((number, token, timeout_seconds))
            self.assertIn(token, wrapped)
            self.assertEqual(all_numbers, ["01", "02"])
            return _question(number, marks)

        with mock.patch.object(scheme_extraction, "extract_question_outline", outline), \
             mock.patch.object(scheme_extraction, "extract_mark_scheme_question", extract):
            result = scheme_extraction.extract_mark_scheme_by_question(
                "A mark scheme.", lambda: 42.0,
            )
        self.assertEqual([entry[0] for entry in seen], ["outline", "01", "02"])
        self.assertEqual(len({entry[1] for entry in seen}), 3)
        self.assertTrue(all(entry[2] == 42.0 for entry in seen))
        self.assertEqual([q["question_number"] for q in result["questions"]], ["01", "02"])
        self.assertEqual(result["skipped_questions"], [])
        self.assertEqual(len(result["outline_questions"]), 2)

    def test_missing_section_retries_outline_and_keeps_better_result(self):
        text = "### Section A\n### Question 1\nFirst question.\n### Section B\n### Question 2\nSecond question."
        outlines = [
            {"questions": [{"question_number": "1", "marks": 6, "description": "Section A",
                            "section_start": "First question"}], "shared_sections": []},
            {"questions": [{"question_number": "1", "marks": 6, "description": "Section A",
                            "section_start": "First question"},
                           {"question_number": "2", "marks": 6, "description": "Section B",
                            "section_start": "Second question"}], "shared_sections": []},
        ]

        def extract(_wrapped, _token, number, marks, *_args, **_kwargs):
            return _question(number, marks)

        with mock.patch.object(scheme_extraction, "extract_question_outline", side_effect=outlines) as outline, \
             mock.patch.object(scheme_extraction, "extract_mark_scheme_question", extract):
            result = scheme_extraction.extract_mark_scheme_by_question(text, lambda: 100.0)
        self.assertEqual(outline.call_count, 2)
        self.assertEqual(outline.call_args_list[1].kwargs["timeout_seconds"], 20)
        self.assertEqual([q["question_number"] for q in result["questions"]], ["1", "2"])
        self.assertEqual(result["possibly_missing"], [])

    def test_low_deadline_headroom_keeps_first_outline_and_warning(self):
        text = "### Section A\n### Question 1\nFirst question.\n### Section B\nMissing writing question."
        outline = {"questions": [{"question_number": "1", "marks": 6, "description": "Section A",
                                 "section_start": "First question"}], "shared_sections": []}
        with mock.patch.object(scheme_extraction, "extract_question_outline", return_value=outline) as extract_outline, \
             mock.patch.object(scheme_extraction, "extract_mark_scheme_question", return_value=_question("1", 6)):
            result = scheme_extraction.extract_mark_scheme_by_question(text, lambda: 42.0)
        extract_outline.assert_called_once()
        self.assertEqual([item["name"] for item in result["possibly_missing"]], ["Section B"])

    def test_one_failed_question_is_reported_and_other_question_kept(self):
        def outline(*args, **kwargs):
            return {"total_marks": 12, "questions": [
                {"question_number": "01", "marks": 6, "description": "first"},
                {"question_number": "02", "marks": 6, "description": "second"},
            ], "shared_sections": []}

        def extract(_wrapped, _token, number, marks, *_args, **_kwargs):
            if number == "02":
                raise ExtractionIncompleteError("second question failed")
            return _question(number, marks)

        with mock.patch.object(scheme_extraction, "extract_question_outline", outline), \
             mock.patch.object(scheme_extraction, "extract_mark_scheme_question", extract):
            result = scheme_extraction.extract_mark_scheme_by_question("A mark scheme.")
        self.assertEqual([q["question_number"] for q in result["questions"]], ["01"])
        self.assertEqual(result["skipped_questions"][0]["question_number"], "02")

    def test_wrong_grid_retries_against_the_whole_paper(self):
        seen = []

        def extract(wrapped, _token, number, _marks, *_args, **_kwargs):
            seen.append(wrapped)
            return _question(number, 4 if len(seen) == 1 else 20)

        item = {"question_number": "04", "marks": 20, "description": "evaluate"}
        with mock.patch.object(scheme_extraction, "extract_mark_scheme_question", extract):
            question = scheme_extraction._extract_one(
                "Its own section.", item, ["04"], "The whole paper.", None,
            )
        self.assertEqual(question["marks"], 20)
        self.assertIn("Its own section.", seen[0])
        self.assertIn("The whole paper.", seen[1])

    def test_wrong_grid_after_retry_rejects_the_whole_scheme(self):
        item = {"question_number": "04", "marks": 20, "description": "evaluate"}
        with mock.patch.object(
            scheme_extraction, "extract_mark_scheme_question",
            return_value=_question("04", 4),
        ) as extract:
            with self.assertRaisesRegex(ExtractionIncompleteError, "wrong marks"):
                scheme_extraction._extract_one(
                    "Its own section.", item, ["04"], "The whole paper.", None,
                )
        self.assertEqual(extract.call_count, 2)

    def test_thread_scheme_keeps_points_questions_without_an_extra_model_call(self):
        points = {"assessment_objectives": {"General": {"threads": {}}}}
        source_levelled = {"marks_available": 6, "assessment_objectives": {"AO4": {
            "marks_available": 6, "band_marks": [],
            "threads": {"a": {"thread_id": "ao4-thread-a", "levels": []}},
        }}}
        levelled = {"marks_available": 6, "assessment_objectives": {"AO4": {
            "marks_available": 6, "band_marks": [],
            "threads": {"a": {"thread_id": "ao4-thread-a", "levels": [],
                              "thread_description": "Ideas"}},
        }}}
        seen = []

        def describe(wrapped, _token, timeout_seconds=None):
            seen.append(wrapped)
            return {"questions": {"02": levelled}}

        with mock.patch.object(scheme_extraction, "generate_thread_description_response", describe):
            result, skipped = scheme_extraction.describe_threads_by_question(
                {"questions": {"01": points, "02": source_levelled}}, lambda: 15.0,
            )
        self.assertEqual(list(result["questions"]), ["01", "02"])
        self.assertEqual(result["questions"]["01"], points)
        self.assertEqual(skipped, [])
        self.assertEqual(len(seen), 1)
        self.assertNotIn('"01"', seen[0])

    def test_missing_thread_description_omits_only_that_question(self):
        thread_input = {"questions": {
            "01": {"assessment_objectives": {"AO4": {"threads": {"a": {"levels": []}}}}},
            "02": {"assessment_objectives": {"AO4": {"threads": {"b": {"levels": []}}}}},
        }}

        def describe(*args, **kwargs):
            return {"questions": {}}

        with mock.patch.object(scheme_extraction, "generate_thread_description_response", describe):
            result, skipped = scheme_extraction.describe_threads_by_question(thread_input)
        self.assertEqual(result["questions"], {})
        self.assertEqual([item["question_number"] for item in skipped], ["01", "02"])

    def test_descriptor_content_failure_is_reextracted_once(self):
        good = _question("01", 6)
        bad = deepcopy(_question("02", 6))
        bad["assessment_objectives"][0]["bands"][0]["descriptors"] = ["Different words entirely"]
        first = {
            "paper_type": "multi", "total_marks": 12,
            "questions": [good, bad], "skipped_questions": [],
            "outline_questions": [
                {"question_number": "01", "text": "Whole paper", "marks": 6, "description": "first"},
                {"question_number": "02", "text": "Whole paper", "marks": 6, "description": "second"},
            ],
        }
        with mock.patch.object(scheme_extraction, "extract_mark_scheme_by_question", return_value=first), \
             mock.patch.object(scheme_extraction, "_extract_or_skip", return_value=(_question("02", 6), None)) as retry:
            checked = scheme_extraction.extract_checked_scheme("Whole paper")
        self.assertEqual(retry.call_count, 1)
        self.assertEqual([q["question_number"] for q in checked["questions"]], ["01", "02"])
        self.assertEqual(checked["skipped_questions"], [])

    def test_single_question_cannot_be_skipped(self):
        bad = deepcopy(_question("01", 6))
        bad["assessment_objectives"][0]["bands"][0]["descriptors"] = ["Different words entirely"]
        first = {
            "paper_type": "single", "total_marks": 6,
            "questions": [bad], "skipped_questions": [],
            "outline_questions": [
                {"question_number": "01", "text": "Whole paper", "marks": 6, "description": "first"},
            ],
        }
        with mock.patch.object(scheme_extraction, "extract_mark_scheme_by_question", return_value=first), \
             mock.patch.object(scheme_extraction, "_extract_or_skip", return_value=(None, "it failed")):
            with self.assertRaises(DescriptorValidationError):
                scheme_extraction.extract_checked_scheme("Whole paper")

    def test_changed_thread_levels_are_rejected(self):
        source = {"marks_available": 6, "assessment_objectives": {"AO4": {
            "marks_available": 6, "band_marks": [{"band": "Level 1", "marks": "1-6"}],
            "threads": {"a": {"thread_id": "ao4-thread-a", "levels": [
                {"descriptor_id": "ao4-1a", "band": "Level 1", "text": "Basic"},
            ]}},
        }}}
        described = deepcopy(source)
        described["assessment_objectives"]["AO4"]["threads"]["a"]["thread_description"] = "Ideas"
        self.assertTrue(scheme_extraction._valid_thread_description(source, described))
        described["assessment_objectives"]["AO4"]["threads"]["a"]["levels"] = []
        self.assertFalse(scheme_extraction._valid_thread_description(source, described))

    def test_same_descriptor_words_with_different_boundaries_are_kept(self):
        question = _question("01", 6)
        band = question["assessment_objectives"][0]["bands"][0]
        band["descriptor"] = "• Basic comment. • Some evidence."
        band["descriptors"] = ["Basic comment. Some evidence."]
        issues = []
        checked = check_questions({"questions": [question]}, log_issues=issues.extend)
        self.assertEqual(checked["skipped_questions"], [])
        self.assertEqual(issues[0]["status"], "advisory")
        self.assertEqual(
            [item["id"] for item in checked["questions"][0]["assessment_objectives"][0]["bands"][0]["descriptors"]],
            ["ao4-1a", "ao4-1b"],
        )

    def test_ao_typo_and_glued_level_label_reach_descriptor_ids(self):
        question = _question("01", 6)
        objective = question["assessment_objectives"][0]
        objective["ao"] = "A05"
        objective["bands"][0]["band"] = "Level 1Basic"
        objective["bands"][1]["band"] = "Level 2Clear"
        checked = check_questions({"questions": [question]})
        self.assertEqual(checked["skipped_questions"], [])
        fixed = checked["questions"][0]["assessment_objectives"][0]
        self.assertEqual(fixed["ao"], "AO5")
        self.assertEqual(fixed["bands"][0]["descriptors"][0]["id"], "ao5-1a")

    def test_zero_marks_wording_does_not_create_a_thread_level(self):
        question = _question("01", 6)
        objective = question["assessment_objectives"][0]
        objective["bands"].insert(0, {"band": "Level 0", "marks": "0 marks",
                                       "descriptor": "Nothing to reward.",
                                       "descriptors": ["Nothing to reward."]})
        checked = check_questions({"questions": [question]})
        threads = transform_segment_mark_scheme(checked)["questions"]["01"]["assessment_objectives"]["AO4"]
        self.assertEqual([level["descriptor_id"] for level in threads["threads"]["a"]["levels"]],
                         ["ao4-1a", "ao4-2a"])
        self.assertEqual(threads["band_marks"][0], {"band": "Level 0", "marks": "0 marks"})

    def test_source_anchored_points_repair_a_grid_heading(self):
        question = _question("01", 6)
        bands = question["assessment_objectives"][0]["bands"]
        bands[0]["descriptor"] = "The candidate:"
        bands[0]["descriptors"] = ["offers a basic response with some evidence"]
        source = "The candidate: offers a basic response with some evidence"
        checked = check_questions({"questions": [question]}, source_text=source)
        repaired = checked["questions"][0]["assessment_objectives"][0]["bands"][0]
        self.assertEqual(checked["skipped_questions"], [])
        self.assertEqual(repaired["band_title"], "The candidate:")
        self.assertEqual(repaired["descriptors"][0]["text"], "offers a basic response with some evidence")


class UploadValidationTests(unittest.TestCase):
    def test_no_valid_question_still_stops_the_upload_before_thread_extraction(self):
        file = SimpleNamespace(file=BytesIO(b"PDF bytes"), filename="scheme.pdf")
        extracted = {"paper_type": "single", "total_marks": 20,
                     "questions": [_question("04", 20)]}
        with mock.patch.object(main, "extract_text_from_file", return_value="Mark scheme text"), \
             mock.patch.object(main, "extract_checked_scheme", side_effect=DescriptorValidationError("no valid question")), \
             mock.patch.object(main, "describe_threads_by_question") as describe:
            with self.assertRaises(DescriptorValidationError):
                main._process_mark_scheme_ocr(file, None)
        describe.assert_not_called()

    def test_multi_question_upload_omits_failed_thread_description(self):
        file = SimpleNamespace(file=BytesIO(b"PDF bytes"), filename="scheme.pdf")
        extracted = {"paper_type": "multi", "total_marks": 12,
                     "questions": [_question("01", 6), _question("02", 6)],
                     "skipped_questions": [],
                     "possibly_missing": [{"name": "Section C", "reason": "not in outline"}]}
        threads = {"questions": {"01": {"assessment_objectives": {"AO4": {"threads": {}}}}}}
        with mock.patch.object(main, "extract_text_from_file", return_value="Mark scheme text"), \
             mock.patch.object(main, "extract_checked_scheme", return_value=extracted), \
             mock.patch.object(main, "validate_mark_totals", side_effect=lambda s, **_: (s, [])), \
             mock.patch.object(main, "transform_segment_mark_scheme", return_value={"questions": {}}), \
             mock.patch.object(main, "describe_threads_by_question", return_value=(threads, [
                 {"question_number": "02", "reason": "its marking threads could not be described"},
             ])):
            result = main._process_mark_scheme_ocr(file, None)
        self.assertEqual([q["question_number"] for q in result["structured_scheme"]["questions"]], ["01"])
        self.assertEqual(list(result["thread_scheme"]["questions"]), ["01"])
        self.assertEqual(result["structured_scheme"]["skipped_questions"][0]["question_number"], "02")
        self.assertEqual(result["structured_scheme"]["possibly_missing"][0]["name"], "Section C")

    def test_single_question_upload_fails_when_thread_description_fails(self):
        file = SimpleNamespace(file=BytesIO(b"PDF bytes"), filename="scheme.pdf")
        extracted = {"paper_type": "single", "total_marks": 6,
                     "questions": [_question("01", 6)], "skipped_questions": []}
        with mock.patch.object(main, "extract_text_from_file", return_value="Mark scheme text"), \
             mock.patch.object(main, "extract_checked_scheme", return_value=extracted), \
             mock.patch.object(main, "validate_mark_totals", side_effect=lambda s, **_: (s, [])), \
             mock.patch.object(main, "transform_segment_mark_scheme", return_value={"questions": {}}), \
             mock.patch.object(main, "describe_threads_by_question", return_value=(
                 {"questions": {}}, [{"question_number": "01", "reason": "thread description failed"}],
             )):
            with self.assertRaises(DescriptorValidationError):
                main._process_mark_scheme_ocr(file, None)


if __name__ == "__main__":
    unittest.main()
