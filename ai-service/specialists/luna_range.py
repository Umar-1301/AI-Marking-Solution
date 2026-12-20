"""The Luna range: the Luna initial/lenient prompt, run three times.

The first stage of Luna marking (specialists/luna_pipeline.py), live and in
the local batch. Each run is the Luna initial/lenient prompt (luna_general.py)
on the whole essay, with no aggregator quotes. The model gives the marks; the
range is worked out here in code: the median of the three lenient marks plus
LENIENCY_SHIFT, one mark either side, clipped to the question's scale. The
middle of the range is the saved mark; the teacher picks the final mark from
the range. "lenient_median" keeps the model's own median, before the shift.

Why the lenient median: across ten earlier runs on eight teacher-marked
scripts, a lenient-median range held the teacher's mark for 5 of 8, against
4 of 8 for the average of both marks and 3 of 8 for the initial mark.

Why the shift: in use the lenient median still read as too harsh, so the whole
range moves up one mark (a median of 7 gives 7-8-9, not 6-7-8). The backend's
local batch (backend/scripts/mark-luna-batch-text.mjs) checks ranges against
this same rule.
"""

import time
from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context

from pydantic import ValidationError

from luna_general import MODEL as LUNA_MODEL, mark_with_luna_general


RUNS = 3
# Marks added to the lenient median before the range is built.
LENIENCY_SHIFT = 1
# Luna's default reasoning effort. "high" was tried on 10 Dec 2026 and moved
# the ranges by no more than run-to-run noise (still 5 of 8 in range).
# Per-run cap.
_RUN_TIMEOUT_SECONDS = 90
_MIN_RUN_SECONDS = 2
_RUN_FIELDS = ("initial_mark", "lenient_mark", "initial_explanation", "lenient_explanation")


def _failure_reason(exc: Exception) -> str:
    status_code = getattr(getattr(exc, "response", None), "status_code", None)
    if status_code:
        return f"HTTP {status_code}"
    # pydantic's message embeds input_value snippets of model output.
    if isinstance(exc, ValidationError):
        return type(exc).__name__
    return str(exc)[:160] if isinstance(exc, ValueError) else type(exc).__name__


def _median(marks: list[int]) -> int:
    # Three runs: always the middle run's own mark, never an average.
    return sorted(marks)[len(marks) // 2]


def mark_luna_range(scheme_text: str, student_text: str, full_scheme_ocr_text: str,
                    question_text: str, thread_extraction: str, deadline: float) -> dict:
    """Three Luna runs at once -> {low_mark, mid_mark, high_mark, runs, ...}.

    If any run fails or is skipped, the whole result is failed: a range is
    never built from fewer than three runs.
    """
    timeout = min(_RUN_TIMEOUT_SECONDS, deadline - time.monotonic())
    if timeout < _MIN_RUN_SECONDS:
        return {"status": "failed", "reason": "Marking deadline too close"}

    def one_run():
        try:
            return mark_with_luna_general(
                scheme_text, student_text, timeout, full_scheme_ocr_text, question_text,
                thread_extraction=thread_extraction,
            )
        except Exception as exc:
            return {"status": "failed", "reason": _failure_reason(exc)}

    with ThreadPoolExecutor(max_workers=RUNS) as pool:
        futures = [pool.submit(copy_context().run, one_run) for _ in range(RUNS)]
        runs = [future.result() for future in futures]

    for run in runs:
        if run.get("status") != "complete":
            return {"status": "failed", "reason": run.get("reason") or "A Luna run did not complete"}

    max_mark = runs[0]["max_mark"]
    lenient_median = _median([run["lenient_mark"] for run in runs])
    mid = min(max_mark, lenient_median + LENIENCY_SHIFT)
    return {
        "status": "complete",
        "model": LUNA_MODEL,
        "max_mark": max_mark,
        "runs": [{field: run[field] for field in _RUN_FIELDS} for run in runs],
        "initial_median": _median([run["initial_mark"] for run in runs]),
        "lenient_median": lenient_median,
        "low_mark": max(0, mid - 1),
        "mid_mark": mid,
        "high_mark": min(max_mark, mid + 1),
    }
