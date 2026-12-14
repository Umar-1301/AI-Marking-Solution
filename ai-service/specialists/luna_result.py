"""The live route's final result from the Luna pipeline (specialists/luna_pipeline.py).

Same envelope as resolve_specialist_final_result, so the worker's checks, the
backend's teacher-facing cleaning, the "Earlier mark" fallback and teacher
review all keep working, plus a "luna" block: the range, the mark options, the
range justification, the skills each quote shows and the improvements. The
mark is the middle of the Luna range. Nothing here calls a model."""

from specialists.feedback import _descriptor_at
from specialists.feedback_examples import improvement_targets
from specialists.mark_options import mark_options
from validation.band_levels import level_numbers, mark_range

_TARGET_FIELDS = ("from_level", "to_level", "marks", "status", "reason", "dropped")
_CHANGE_FIELDS = ("start", "end", "original", "improved", "thread_keys", "reason")


def _band_of(mark: int, band_marks: list[dict]) -> str | None:
    for band, _number in zip(band_marks, level_numbers(band_marks) or []):
        marks = mark_range(band.get("marks"))
        if marks and marks[0] <= mark <= marks[1]:
            return band["band"]
    return None


def _quote_parts(aggregation: dict) -> tuple[list[dict], dict, dict]:
    """-> (chosen quotes, what the feedback wrote, each stage's status)."""
    no_feedback = {"status": "skipped", "reason": "No quotes"}
    block = aggregation.get("examples")
    if aggregation.get("status") != "complete" or block is None:
        reason = aggregation.get("reason") or "No passages were classified as evidence"
        return [], {}, {"quotes": {"status": "failed", "reason": reason}, "feedback": no_feedback}
    if "examples" not in block:
        reason = block.get("reason") or "Best quotes unavailable"
        return [], {}, {"quotes": {"status": "failed", "reason": reason}, "feedback": no_feedback}
    if block.get("status") != "complete":
        reason = block.get("reason") or "Feedback unavailable"
        return block["examples"], {}, {"quotes": {"status": "complete"},
                                       "feedback": {"status": "failed", "reason": reason}}
    return block["examples"], block, {"quotes": {"status": "complete"}, "feedback": {"status": "complete"}}


def _improvements(block: dict | None, options: list[dict], band_marks: list[dict]) -> dict:
    if not improvement_targets(options, band_marks):
        return {"status": "complete", "targets": []}  # the top band: nothing above it
    if not block or block.get("status") != "complete":
        return {"status": "failed", "reason": (block or {}).get("reason") or "Improvements unavailable"}
    return {"status": "complete", "targets": [
        {**{field: target[field] for field in _TARGET_FIELDS if field in target},
         **({"changes": [{field: change[field] for field in _CHANGE_FIELDS} for change in target["changes"]]}
            if target.get("status") == "complete" else {})}
        for target in block.get("targets", [])
    ]}


def resolve_luna_final_result(pipeline: dict, ao_key: str, ao: dict, scheme_key: str | None) -> dict:
    luna_range = pipeline["luna_range"]
    if luna_range.get("status") != "complete":
        return {"status": "failed", "reason": luna_range.get("reason") or "Luna range unavailable"}
    threads, band_marks = ao["threads"], ao["band_marks"]
    low, mid, high, max_mark = (luna_range[key] for key in ("low_mark", "mid_mark", "high_mark", "max_mark"))
    options = mark_options(luna_range, band_marks)
    level_of = {option["mark"]: option["level"] for option in options}
    awarded_band = _band_of(mid, band_marks)
    if awarded_band is None or level_of.get(mid) is None:
        return {"status": "failed", "reason": "The Luna middle mark is in no band"}
    range_levels = sorted({option["level"] for option in options if option["level"] is not None})

    aggregation = pipeline["aggregation"]
    examples, written, stages = _quote_parts(aggregation)
    evidence, quote_feedback, quote_skills = [], [], []
    for example in examples:
        keys = [key for key in example["thread_keys"] if key in threads]
        descriptor_ids = list(dict.fromkeys(
            descriptor for descriptor in
            (_descriptor_at(threads[key], example["levels"][key]) for key in keys) if descriptor))
        if not descriptor_ids:
            continue
        what_works = (example.get("what_works") or "").strip()
        evidence.append({"evidence_id": example["evidence_id"], "quote": example["quote"],
                         "summary": what_works or example["reason"], "explanation": example["reason"],
                         "descriptor_ids": descriptor_ids})
        quote_skills.append({"evidence_id": example["evidence_id"], "thread_keys": keys})
        if what_works:
            quote_feedback.append({"evidence_ids": [example["evidence_id"]], "quote": example["quote"],
                                   "summary": what_works})

    thread_comments = written.get("thread_comments") or []
    level_summary = written.get("level_summary") or ""
    range_feedback = written.get("range_feedback") or ""
    # One "why this level" per level the range covers, so the row can explain
    # the level the teacher picks. Only when they cover exactly those levels.
    level_summaries = written.get("level_summaries") or []
    if [item["level"] for item in level_summaries] != range_levels:
        level_summaries = []
    range_text = f"{low}–{high}" if low != high else str(low)
    return {
        "status": "complete",
        "marking_route": "luna",
        "result": {
            "score": mid, "original_score": mid, "delta": 0,
            "max_score": max_mark, "original_max_score": max_mark, "max_score_delta": 0,
            "summary": f"Marked by Luna: range {range_text}, middle mark {mid}.",
            "breakdown": [{"section": ao_key, "awarded_band": awarded_band, "marks": mid,
                           "max_marks": max_mark,
                           "summary": range_feedback or level_summary or f"Luna range {range_text} marks."}],
            "evidence": evidence,
            "teacher_review_required": False,
            "featured_evidence_by_thread": [],
            "engine": {
                "level": level_of[mid], "mark": mid, "max_mark": max_mark,
                "combine_mode": None, "runs_per_thread": None, "fine_score": None,
                "scheme_key": scheme_key,
                "borderline": len(range_levels) > 1,
                "borderline_levels": [range_levels[0], range_levels[-1]] if len(range_levels) > 1 else None,
                "threads": [{"label": item["label"], "reason": item["comment"]} for item in thread_comments],
            },
        },
        **({"quote_feedback": quote_feedback} if quote_feedback else {}),
        **({"thread_comments": thread_comments} if thread_comments else {}),
        **({"level_summary": level_summary} if level_summary else {}),
        "luna": {
            "low_mark": low, "mid_mark": mid, "high_mark": high, "max_mark": max_mark,
            "mark_options": options,
            **({"range_feedback": range_feedback} if range_feedback else {}),
            **({"level_summaries": [{"level": item["level"], "summary": item["summary"]}
                                    for item in level_summaries]} if level_summaries else {}),
            "skills": [{"key": key, "label": thread["thread_description"].strip().rstrip(".")}
                       for key, thread in threads.items()],
            "quote_skills": quote_skills,
            "stages": stages,
            "improvements": _improvements(aggregation.get("improvements"), options, band_marks),
        },
    }
