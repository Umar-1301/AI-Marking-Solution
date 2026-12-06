"""Use a holistic off-task verdict without running the thread specialists.

The holistic call has already seen the confirmed question and selected scheme.
This module only enforces the Level 0/1 ceiling and reshapes its verified
student quotations into the normal final-result and feedback-card format.
"""

import re

from final_marking.context import mark_range
from specialists.quote_match import find_quote
from validation.band_levels import level_numbers


_GENERIC_QUESTIONS = {"evaluate texts critically", "value not found"}
_INTERNAL_WORDS = re.compile(r"\blevel\s*\d|\bao\d+-\d+[a-z]+\b|\bthread\b|\bspecialist", re.I)
_SENTENCE_END = re.compile(r"(?<=[.!?])\s+")


def _short_public_sentence(value: str, fallback: str, limit: int) -> str:
    for sentence in _SENTENCE_END.split((value or "").strip()):
        sentence = sentence.strip()
        if not sentence or _INTERNAL_WORDS.search(sentence):
            continue
        if len(sentence) <= limit:
            return sentence
    return fallback


def _band_for_level(bands: list[dict], wanted: int) -> dict | None:
    numbers = level_numbers(bands)
    if numbers is None:
        return None
    return next((band for band, number in zip(bands, numbers) if number == wanted), None)


def _level_one_ids(threads: dict) -> set[str]:
    return {
        descriptor["descriptor_id"]
        for thread in threads.values()
        for descriptor in thread.get("levels", [])
        if re.search(r"-1[a-z]+$", descriptor.get("descriptor_id", ""))
    }


def _combined_observations(observations: list[str]) -> str:
    if len(observations) == 1:
        return observations[0]
    combined = observations[0].rstrip(".!?")
    for observation in observations[1:]:
        clause = observation.rstrip(".!?")
        candidate = f"{combined}; {clause[:1].lower() + clause[1:]}"
        if len(candidate) + 1 > 240:
            break
        combined = candidate
    return combined + "."


def _holistic_quote_cards(raw: dict, student_text: str, threads: dict) -> tuple[list[dict], list[dict]]:
    """Only display credited Level-1 passages that really occur in the OCR."""
    groups = {}
    allowed_ids = _level_one_ids(threads)
    breakdown = (raw.get("rubric_breakdown") or [{}])[0]
    improvements = [step for step in raw.get("actionable_steps") or [] if isinstance(step, str) and step.strip()]
    for descriptor in breakdown.get("evidence_supporting_awarded_band") or []:
        descriptor_id = descriptor.get("descriptor_id")
        if descriptor_id not in allowed_ids or descriptor.get("status") not in {"met", "partially_met"}:
            continue
        for item in descriptor.get("evidence") or []:
            quote = find_quote(item.get("quote"), student_text)
            if quote is None or (quote not in groups and len(groups) == 3):
                continue
            works = _short_public_sentence(
                item.get("explanation"), "You attempt to discuss a detail from the text.", 240
            )
            group = groups.setdefault(quote, {"descriptor_ids": [], "observations": []})
            if descriptor_id not in group["descriptor_ids"]:
                group["descriptor_ids"].append(descriptor_id)
            if works not in group["observations"]:
                group["observations"].append(works)

    evidence = []
    feedback = []
    for quote, group in groups.items():
        evidence_id = f"off-task-{len(evidence) + 1}"
        works = _combined_observations(group["observations"])
        improve = _short_public_sentence(
            improvements[len(evidence) % len(improvements)] if improvements else "",
            "Connect this detail to what the question asks you to evaluate.", 240,
        )
        evidence.append({
            "evidence_id": evidence_id,
            "quote": quote,
            "explanation": works,
            "summary": works,
            "descriptor_ids": group["descriptor_ids"],
        })
        feedback.append({
            "evidence_ids": [evidence_id],
            "quote": quote,
            "summary": works,
            "explanation": improve,
        })
    return evidence, feedback


def off_task_final_result(raw: dict, ao_key: str, ao: dict, student_text: str,
                          question_text: str) -> dict | None:
    """Return a complete final result only for a supported off-task verdict.

    The holistic mark is retained when it is already in Level 0 or Level 1.
    A conflicting higher mark is capped at the top of Level 1 and sent for
    teacher review; its higher-band quotations are not presented as Level-1
    feedback. Missing or generic question wording cannot justify this gate.
    """
    if (raw.get("answer_relevance") != "off_task" or raw.get("question_mismatch")
            or not question_text.strip()
            or question_text.strip(" \t\n.!?").casefold() in _GENERIC_QUESTIONS):
        return None
    bands = ao.get("band_marks") or []
    level_one = _band_for_level(bands, 1)
    if level_one is None:
        return None
    low, high = mark_range(level_one["marks"])
    max_score = ao.get("marks_available")
    original = raw.get("score")
    if type(max_score) is not int or max_score < high or type(original) is not int or original < 0:
        return None

    score = 0 if original == 0 else min(max(original, low), high)
    level_zero = _band_for_level(bands, 0)
    band = level_zero["band"] if score == 0 and level_zero else "Level 0" if score == 0 else level_one["band"]
    reason = _short_public_sentence(
        raw.get("answer_relevance_reason"),
        "This response does not address the question's central task.", 140,
    )
    raw_band = (raw.get("rubric_breakdown") or [{}])[0].get("awarded_band")
    evidence, quote_feedback = (
        _holistic_quote_cards(raw, student_text, ao.get("threads") or {})
        if score > 0 and original == score and raw_band == level_one["band"] else ([], [])
    )
    return {
        "status": "complete",
        "marking_route": "holistic_off_task",
        "level_summary": reason,
        "quote_feedback": quote_feedback,
        "result": {
            "score": score,
            "original_score": original,
            "delta": score - original,
            "max_score": max_score,
            "original_max_score": max_score,
            "max_score_delta": 0,
            "summary": reason,
            "breakdown": [{
                "section": ao_key,
                "awarded_band": band,
                "marks": score,
                "max_marks": max_score,
                "summary": reason,
            }],
            "evidence": evidence,
            "teacher_review_required": True,
            "featured_evidence_by_thread": [],
            "engine": None,
        },
    }
