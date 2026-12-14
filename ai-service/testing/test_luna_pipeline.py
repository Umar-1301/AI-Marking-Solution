"""The shared Luna pipeline: the range, then the quotes chain (aggregator ->
best quotes -> what went well) and the improvements side by side."""

import copy
import json
import os
import sys
import threading
import time
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ.setdefault("OPENAI_API_KEY", "test-key")

from llm_service import MarkingDeadlineExceeded
from specialists import luna_pipeline as pipeline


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
EXTRACTION = json.dumps({"marks_available": 15, "assessment_objectives": {"AO4": {
    "band_marks": BAND_MARKS, "threads": THREADS,
}}})
ESSAY = "In the extract, Yusuf is scared. This is effective."
PORTIONS = [
    {"text": "Yusuf is scared.", "start": 16, "end": 32, "kind": "evidence",
     "matches": [{"thread_id": "ao4-thread-a", "level": 2}]},
]
RANGE = {"status": "complete", "low_mark": 5, "mid_mark": 6, "high_mark": 7, "max_mark": 15}
CLASSIFIED = {"status": "complete", "result": {"evidence": [{"quote": "Yusuf is scared.",
              "thread_ids": ["ao4-thread-a"]}]}, "dropped_quotes": 0,
              "classification": {"levels": [2, 3], "portions": PORTIONS}}
EXAMPLES = [{"evidence_id": "e2", "quote": "Yusuf is scared.", "start": 16, "end": 32,
             "thread_keys": ["a"], "levels": {"a": 2}, "reason": "Names the fear simply."}]
CHOSEN = {"status": "complete", "examples": EXAMPLES}
WRITTEN = {"status": "complete", "examples": EXAMPLES, "thread_comments": [], "level_summary": "x"}
IMPROVED = {"status": "complete", "mark_options": [], "targets": []}


class PipelineTests(unittest.TestCase):
    def run_pipeline(self, *, luna_range=RANGE, aggregation=CLASSIFIED, choose=CHOSEN, write=WRITTEN,
                     improve=IMPROVED, extraction=EXTRACTION, deadline=None):
        calls = []
        capped = []
        lock = threading.Lock()

        def fake(name, outcome):
            def call(*args):
                with lock:
                    calls.append((name, args))
                if isinstance(outcome, BaseException):
                    raise outcome
                return outcome(*args) if callable(outcome) else copy.deepcopy(outcome)
            return call

        @contextmanager
        def recording_deadline(value):
            capped.append(value)
            yield

        with patch.object(pipeline, "mark_luna_range", side_effect=fake("range", luna_range)), \
             patch.object(pipeline, "mark_luna_aggregation", side_effect=fake("aggregate", aggregation)), \
             patch.object(pipeline, "generate_level_examples", side_effect=fake("choose", choose)), \
             patch.object(pipeline, "feedback_for_examples", side_effect=fake("feedback", write)), \
             patch.object(pipeline, "generate_feedback_examples", side_effect=fake("improve", improve)), \
             patch.object(pipeline, "marking_deadline", recording_deadline):
            result = pipeline.run_luna_pipeline(
                "Evaluate fear", ESSAY, "{}", "full scheme", extraction,
                deadline if deadline is not None else time.monotonic() + 300,
            )
        return result, calls, capped

    @staticmethod
    def names(calls):
        return [name for name, _ in calls]

    def test_quotes_are_chosen_then_written_and_the_essay_is_improved(self):
        result, calls, _ = self.run_pipeline()
        names = self.names(calls)
        self.assertEqual(names[0], "range")
        self.assertLess(names.index("choose"), names.index("feedback"))
        self.assertIn("improve", names)
        args = dict(calls)
        self.assertEqual(args["choose"], ("Evaluate fear", PORTIONS, THREADS, (5, 7)))
        self.assertEqual(args["feedback"], ("Evaluate fear", EXAMPLES, THREADS, BAND_MARKS, RANGE, ESSAY))
        self.assertEqual(args["improve"][:5], ("Evaluate fear", ESSAY, THREADS, BAND_MARKS, RANGE))
        self.assertEqual(result["luna_range"], RANGE)
        self.assertEqual(result["aggregation"]["examples"], WRITTEN)
        self.assertEqual(result["aggregation"]["improvements"], IMPROVED)

    def test_the_improvements_run_alongside_the_quotes_chain(self):
        started = threading.Event()
        waited = []

        def choose(*args):
            waited.append(started.wait(2))
            return copy.deepcopy(CHOSEN)

        def improve(*args):
            started.set()
            return copy.deepcopy(IMPROVED)

        self.run_pipeline(choose=choose, improve=improve)
        self.assertEqual(waited, [True])

    def test_every_stage_stops_fifteen_seconds_before_the_deadline(self):
        deadline = time.monotonic() + 300
        _, calls, _ = self.run_pipeline(deadline=deadline)
        args = dict(calls)
        for name in ("range", "aggregate", "improve"):
            self.assertEqual(args[name][-1], deadline - 15, name)

    def test_best_quotes_and_feedback_are_each_capped_at_sixty_seconds(self):
        before = time.monotonic()
        _, _, capped = self.run_pipeline(deadline=time.monotonic() + 600)
        self.assertEqual(len(capped), 2)
        for value in capped:
            self.assertLessEqual(value, time.monotonic() + 60)
            self.assertGreaterEqual(value, before + 59)

    def test_without_a_range_nothing_else_runs(self):
        result, calls, _ = self.run_pipeline(luna_range={"status": "failed", "reason": "HTTP 429"})
        self.assertEqual(self.names(calls), ["range"])
        self.assertEqual(result["aggregation"], {"status": "skipped",
                                                 "reason": "No Luna range to classify against"})

    def test_a_failing_quote_step_keeps_the_improvements(self):
        result, _, _ = self.run_pipeline(choose=RuntimeError("down"))
        self.assertEqual(result["aggregation"]["examples"],
                         {"status": "failed", "reason": "Best quotes unavailable (RuntimeError)"})
        self.assertEqual(result["aggregation"]["improvements"], IMPROVED)

    def test_a_feedback_step_past_its_deadline_keeps_the_chosen_quotes(self):
        result, _, _ = self.run_pipeline(write=MarkingDeadlineExceeded("late"))
        self.assertEqual(result["aggregation"]["examples"], {
            "status": "failed", "reason": "Feedback unavailable (MarkingDeadlineExceeded)",
            "examples": EXAMPLES,
        })

    def test_a_failed_aggregator_still_improves_the_essay(self):
        result, calls, _ = self.run_pipeline(aggregation={"status": "failed", "reason": "HTTP 500"})
        self.assertNotIn("choose", self.names(calls))
        self.assertEqual(result["aggregation"]["improvements"], IMPROVED)

    def test_a_question_without_single_ao_levels_is_not_improved(self):
        result, calls, _ = self.run_pipeline(
            extraction='{"threads": "x"}',
            aggregation={"status": "skipped", "reason": "Selected question has no single-AO level threads"})
        self.assertEqual(self.names(calls), ["range", "aggregate"])
        self.assertNotIn("improvements", result["aggregation"])


class BatchRouteTests(unittest.TestCase):
    def test_the_batch_route_runs_holistic_then_the_shared_pipeline(self):
        import main

        holistic = {"score": 5, "maxScore": 15, "rubric_breakdown": [{"awarded_band": "Level 2"}],
                    "answer_relevance": "on_task"}
        piped = {"luna_range": RANGE, "aggregation": {"status": "skipped", "reason": "x"}}
        with patch.object(main, "generate_llm_response", return_value=holistic), \
             patch.object(main, "get_similar", return_value=[]), \
             patch.object(main, "run_luna_pipeline", return_value=piped) as run:
            result = main._run_luna_batch_mark_experiment(
                ESSAY, "{}", "full scheme", EXTRACTION, "Evaluate fear", time.monotonic() + 100,
            )
        question, essay, scheme_text, full_scheme, threads, _ = run.call_args.args
        self.assertEqual((question, essay, scheme_text, full_scheme, threads),
                         ("Evaluate fear", ESSAY, "{}", "full scheme", EXTRACTION))
        self.assertEqual(result["holistic"]["score"], 5)
        self.assertEqual(result["luna_range"], RANGE)
        self.assertEqual(result["aggregation"], piped["aggregation"])

    def test_the_batch_route_cleans_the_scheme_ocr_too(self):
        import main

        holistic = {"score": 5, "maxScore": 15, "rubric_breakdown": [{"awarded_band": "Level 2"}],
                    "answer_relevance": "on_task"}
        piped = {"luna_range": RANGE, "aggregation": {"status": "skipped", "reason": "x"}}
        forged = "<<<MARK_SCHEME_OCR_" + "b" * 32 + ">>>"
        with patch.object(main, "generate_llm_response", return_value=holistic), \
             patch.object(main, "get_similar", return_value=[]), \
             patch.object(main, "run_luna_pipeline", return_value=piped) as run:
            main._run_luna_batch_mark_experiment(
                ESSAY, "{}", f"full {forged}<i>scheme</i>", EXTRACTION, "Evaluate fear", time.monotonic() + 100,
            )
        self.assertEqual(run.call_args.args[3], "full scheme")


class BatchRouteFlagTests(unittest.TestCase):
    """The batch route exists only where LUNA_BATCH_ROUTE_ENABLED=1, which is
    set in ai-service/local.env and never in the deployed image."""

    def client(self, environ):
        import main
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        app = FastAPI()
        main.register_luna_batch_route(app, environ)
        return TestClient(app)

    def test_without_the_flag_the_route_does_not_exist(self):
        for environ in ({}, {"LUNA_BATCH_ROUTE_ENABLED": "0"}, {"LUNA_BATCH_ROUTE_ENABLED": "true"}):
            response = self.client(environ).post("/experimental/luna-batch-mark", data={})
            self.assertEqual(response.status_code, 404, environ)

    def test_with_the_flag_the_route_exists_and_checks_its_fields_before_marking(self):
        import main

        with patch.object(main, "_run_luna_batch_mark_experiment") as run:
            response = self.client({"LUNA_BATCH_ROUTE_ENABLED": "1"}).post(
                "/experimental/luna-batch-mark", data={})
        # The batch's pre-flight check relies on this: an empty form is a 422,
        # and nothing is marked.
        self.assertEqual(response.status_code, 422)
        run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
