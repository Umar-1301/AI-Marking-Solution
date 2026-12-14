"""The Luna marking pipeline, shared by the live route
(main._mark_student_text_within_deadline) and the local batch
(/experimental/luna-batch-mark).

1. The Luna range: three Luna runs (specialists/luna_range.py).
2. Then, side by side:
   a. the Luna aggregator -> the best quotes -> what went well
      (specialists/luna_aggregation.py, specialists/feedback.py);
   b. the improvements (specialists/feedback_examples.py), which need only
      the range and the question's bands.

Every stage stops RESERVE_SECONDS before the deadline, so the result can still
be returned and stored. The best quotes and what went well are each capped at
QUOTE_STAGE_SECONDS. A stage that fails is recorded with a reason; it never
stops the others or changes the range.
"""

import json
import time
from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context

from llm_service import marking_deadline
from observability import cost_tracker
from specialists.feedback import feedback_for_examples, generate_level_examples
from specialists.feedback_examples import generate_feedback_examples
from specialists.luna_aggregation import mark_luna_aggregation
from specialists.luna_range import mark_luna_range
from specialists.orchestrate import general_engine_ao

RESERVE_SECONDS = 15
QUOTE_STAGE_SECONDS = 60


def _single_ao(thread_extraction: str) -> dict | None:
    try:
        identified = general_engine_ao(json.loads(thread_extraction))
    except (TypeError, ValueError, AttributeError):
        return None
    return identified[1] if identified else None


def _quote_stage(stage_deadline: float):
    return marking_deadline(min(stage_deadline, time.monotonic() + QUOTE_STAGE_SECONDS))


def _quotes_chain(question, student_text, thread_extraction, luna_range, ao, stage_deadline) -> dict:
    """Aggregator -> best quotes -> what went well. -> the aggregation, with
    "examples" once quotes were chosen."""
    cost_tracker.set_stage("luna aggregation")
    aggregation = mark_luna_aggregation(question, student_text, thread_extraction, luna_range, stage_deadline)
    if ao is None or aggregation["status"] != "complete" or not aggregation["result"]["evidence"]:
        return aggregation
    try:
        cost_tracker.set_stage("best quotes")
        with _quote_stage(stage_deadline):
            chosen = generate_level_examples(
                question, aggregation["classification"]["portions"], ao["threads"],
                (luna_range["low_mark"], luna_range["high_mark"]),
            )
    except Exception as exc:
        aggregation["examples"] = {"status": "failed",
                                   "reason": f"Best quotes unavailable ({type(exc).__name__})"}
        return aggregation
    aggregation["examples"] = chosen
    if chosen["status"] != "complete":
        return aggregation
    try:
        cost_tracker.set_stage("feedback")
        with _quote_stage(stage_deadline):
            aggregation["examples"] = feedback_for_examples(
                question, chosen["examples"], ao["threads"], ao["band_marks"], luna_range, student_text,
            )
    except Exception as exc:
        aggregation["examples"] = {"status": "failed",
                                   "reason": f"Feedback unavailable ({type(exc).__name__})",
                                   "examples": chosen["examples"]}
    return aggregation


def _improvements(question, student_text, ao, luna_range, stage_deadline) -> dict:
    cost_tracker.set_stage("feedback examples")
    try:
        return generate_feedback_examples(question, student_text, ao["threads"], ao["band_marks"],
                                          luna_range, stage_deadline)
    except Exception as exc:
        return {"status": "failed", "reason": f"Improvements unavailable ({type(exc).__name__})"}


def run_luna_pipeline(question: str, student_text: str, scheme_text: str, full_scheme_ocr_text: str,
                      thread_extraction: str, deadline: float) -> dict:
    """-> {"luna_range": ..., "aggregation": ...}, as the batch has always saved
    them: the aggregation carries "examples" when quotes were chosen and
    "improvements" when the essay was improved."""
    stage_deadline = deadline - RESERVE_SECONDS
    cost_tracker.set_stage("luna range")
    luna_range = mark_luna_range(scheme_text, student_text, full_scheme_ocr_text, question,
                                 thread_extraction, stage_deadline)
    if luna_range.get("status") != "complete":
        return {"luna_range": luna_range,
                "aggregation": {"status": "skipped", "reason": "No Luna range to classify against"}}
    ao = _single_ao(thread_extraction)
    with ThreadPoolExecutor(max_workers=2) as pool:
        quotes = pool.submit(copy_context().run, _quotes_chain, question, student_text,
                             thread_extraction, luna_range, ao, stage_deadline)
        improved = (pool.submit(copy_context().run, _improvements, question, student_text, ao,
                                luna_range, stage_deadline) if ao else None)
        aggregation = quotes.result()
        if improved is not None:
            aggregation["improvements"] = improved.result()
    _log(luna_range, aggregation)
    return {"luna_range": luna_range, "aggregation": aggregation}


def _log(luna_range: dict, aggregation: dict) -> None:
    """Counts only -- never the student's words."""
    print(f"[LUNA RANGE] marks={luna_range.get('low_mark')}-{luna_range.get('mid_mark')}-"
          f"{luna_range.get('high_mark')}", flush=True)
    if aggregation.get("status") == "complete":
        kinds = [portion.get("kind") for portion in
                 (aggregation.get("classification") or {}).get("portions", [])]
        print(f"[LUNA AGGREGATION] evidence={kinds.count('evidence')} "
              f"transitional={kinds.count('transitional')} unclassified={kinds.count('unclassified')} "
              f"dropped={aggregation.get('dropped_quotes')}", flush=True)
    else:
        print(f"[LUNA AGGREGATION] {aggregation.get('status')} reason={aggregation.get('reason')}", flush=True)
    examples = aggregation.get("examples")
    if examples:
        print(f"[BEST QUOTES] {examples.get('status')} chosen={len(examples.get('examples', []))}", flush=True)
    improvements = aggregation.get("improvements")
    if improvements:
        summary = "; ".join(
            f"L{t.get('from_level')}→L{t.get('to_level')}: " + (
                f"{len(t.get('changes', []))} changes ({t.get('dropped')} dropped)"
                if t.get("status") == "complete" else f"failed ({t.get('reason')})")
            for t in improvements.get("targets", [])
        ) or improvements.get("reason", "")
        print(f"[FEEDBACK EXAMPLES] {improvements.get('status')} {summary}", flush=True)
