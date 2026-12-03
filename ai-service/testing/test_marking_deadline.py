"""The student marking deadline reaches the specialist calls, and both
marking endpoints share one marking path (specialists included).

These cover the merge of the specialist engine into the deadline-bounded,
queue-driven marking pipeline: the worker gives every attempt a deadline, so
no OpenAI call -- specialist calls included -- may run past it.
"""

import asyncio
import json
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import HTTPException
from openai import RateLimitError

import llm_service
from openai_gate import GatedTransport


class FakeClient:
    """Stands in for llm_service.client: records each attempt's options."""

    def __init__(self, outcomes):
        self.outcomes = list(outcomes)
        self.attempts = []
        self.chat = SimpleNamespace(completions=SimpleNamespace(parse=self._parse))

    def with_options(self, **options):
        self.attempts.append(options)
        return self

    def _parse(self, **request):
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


def rate_limit_error():
    response = httpx.Response(
        429, headers={"retry-after-ms": "10"},
        request=httpx.Request("POST", "https://api.openai.com/v1/chat/completions"),
    )
    return RateLimitError("rate limited", response=response, body=None)


class SpecialistDeadlineTests(unittest.TestCase):
    def test_without_a_marking_deadline_the_shared_client_is_used_unchanged(self):
        fake = FakeClient(["result"])
        with patch.object(llm_service, "client", fake):
            self.assertEqual(llm_service._specialist_parse(model="m"), "result")
        self.assertEqual(fake.attempts, [])

    def test_each_attempt_is_bounded_by_the_time_left_without_sdk_retries(self):
        fake = FakeClient(["result"])
        with patch.object(llm_service, "client", fake), \
             llm_service.marking_deadline(time.monotonic() + 30):
            self.assertEqual(llm_service._specialist_parse(model="m"), "result")
        self.assertEqual(len(fake.attempts), 1)
        self.assertEqual(fake.attempts[0]["max_retries"], 0)
        self.assertLessEqual(fake.attempts[0]["timeout"], 30)

    def test_a_rate_limit_is_retried_while_time_remains(self):
        fake = FakeClient([rate_limit_error(), "result"])
        with patch.object(llm_service, "client", fake), \
             llm_service.marking_deadline(time.monotonic() + 30):
            self.assertEqual(llm_service._specialist_parse(model="m"), "result")
        self.assertEqual(len(fake.attempts), 2)
        self.assertLess(fake.attempts[1]["timeout"], fake.attempts[0]["timeout"])

    def test_an_expired_deadline_stops_before_any_request(self):
        fake = FakeClient(["result"])
        with patch.object(llm_service, "client", fake), \
             llm_service.marking_deadline(time.monotonic() - 1):
            with self.assertRaises(llm_service.MarkingDeadlineExceeded):
                llm_service._specialist_parse(model="m")
        self.assertEqual(fake.attempts, [])

    def test_no_retry_is_started_that_cannot_finish_before_the_deadline(self):
        error = rate_limit_error()
        error.response.headers["retry-after-ms"] = "5000"
        fake = FakeClient([error, "result"])
        with patch.object(llm_service, "client", fake), \
             llm_service.marking_deadline(time.monotonic() + 1):
            with self.assertRaises(llm_service.MarkingDeadlineExceeded):
                llm_service._specialist_parse(model="m")
        self.assertEqual(len(fake.attempts), 1)

    def test_the_deadline_is_not_a_marking_failure(self):
        # main.py records ExtractionError as a failed result; a deadline must
        # instead fail the request (504) so the worker's attempts decide.
        self.assertFalse(issubclass(llm_service.MarkingDeadlineExceeded, llm_service.ExtractionError))

    def test_the_deadline_reaches_the_specialist_pool_threads(self):
        from specialists.parallel import run_calls
        deadline = time.monotonic() + 30
        with llm_service.marking_deadline(deadline):
            seen = run_calls([lambda: llm_service._marking_deadline.get()] * 3)
        self.assertEqual(seen, [deadline] * 3)
        self.assertIsNone(llm_service._marking_deadline.get())


class GateTimeoutTests(unittest.TestCase):
    def test_a_request_gives_up_waiting_for_a_slot_at_its_own_timeout(self):
        class Inner(httpx.BaseTransport):
            def handle_request(self, request):
                return httpx.Response(200)

        gate = GatedTransport(Inner(), max_in_flight=1)
        gate._slots.acquire()  # every slot busy
        request = httpx.Request(
            "POST", "https://api.openai.com/v1/chat/completions",
            extensions={"timeout": httpx.Timeout(0.05).as_dict()},
        )
        started = time.monotonic()
        with self.assertRaises(httpx.PoolTimeout):
            gate.handle_request(request)
        self.assertLess(time.monotonic() - started, 1.0)

    def test_pacing_longer_than_the_timeout_fails_at_once(self):
        class Inner(httpx.BaseTransport):
            def handle_request(self, request):
                raise AssertionError("must not be sent")

        slept = []
        gate = GatedTransport(Inner(), sleep=slept.append)
        gate.budget._resume_at = time.monotonic() + 15
        request = httpx.Request(
            "POST", "https://api.openai.com/v1/chat/completions",
            extensions={"timeout": httpx.Timeout(2.0).as_dict()},
        )
        with self.assertRaises(httpx.PoolTimeout):
            gate.handle_request(request)
        self.assertEqual(slept, [])


def single_ao_threads():
    levels = [
        {"descriptor_id": f"ao4-{n}a", "text": f"Level {n} ideas"} for n in (1, 2, 3)
    ]
    return {
        "marks_available": 15,
        "assessment_objectives": {
            "AO4": {
                "marks_available": 15,
                "band_marks": [{"band": f"Level {n}", "marks": f"{n}-{n + 1}"} for n in (1, 2, 3)],
                "threads": {"a": {"thread_description": "Ideas", "levels": levels}},
            }
        },
    }


class SharedMarkingPathTests(unittest.TestCase):
    def setUp(self):
        import main
        self.main = main

    def _patches(self, specialist_calls):
        def specialists(**kwargs):
            specialist_calls.append(kwargs)
            raise llm_service.MarkingDeadlineExceeded("Student marking timed out")

        return [
            patch.object(self.main, "get_similar", return_value=[]),
            patch.object(self.main, "generate_llm_response", return_value={
                "score": 5, "maxScore": 15, "rubric_breakdown": [{"awarded_band": "Level 2"}],
            }),
            patch.object(self.main, "mark_ao_with_specialists", side_effect=specialists),
        ]

    def _run(self, call, patches):
        for p in patches:
            p.start()
        try:
            return asyncio.run(call)
        finally:
            for p in patches:
                p.stop()

    def test_batch_path_uses_the_specialists_with_the_confirmed_question(self):
        calls = []
        with self.assertRaises(HTTPException) as error:
            self._run(self.main.mark_with_ocr_text(
                student_ocr_text="Student work",
                scheme_text=json.dumps({"description": "Scheme summary"}),
                thread_extraction=json.dumps(single_ao_threads()),
                question_text="How does the writer create tension?",
                x_student_marking_deadline=None,
            ), self._patches(calls))
        self.assertEqual(error.exception.status_code, 504)
        self.assertEqual(calls[0]["question"], "How does the writer create tension?")
        self.assertEqual(calls[0]["engine"], "general")

    def test_single_file_path_uses_the_same_marking(self):
        calls = []
        patches = self._patches(calls) + [
            patch.object(self.main, "extract_student_ocr_with_raw",
                         return_value=({"handwritten_work": "Student work"}, {})),
            patch.object(self.main, "save_raw_student_ocr_response"),
        ]
        with self.assertRaises(HTTPException) as error:
            self._run(self.main.mark_with_scheme_text(
                student_work=SimpleNamespace(read=AsyncMock(return_value=b"image"), filename="a.jpg"),
                scheme_text=json.dumps({"description": "Scheme summary"}),
                thread_extraction=json.dumps(single_ao_threads()),
                question_text="",
                x_student_marking_deadline=None,
            ), patches)
        self.assertEqual(error.exception.status_code, 504)
        # No confirmed question: the specialists fall back to the scheme's summary.
        self.assertEqual(calls[0]["question"], "Scheme summary")


if __name__ == "__main__":
    unittest.main()
