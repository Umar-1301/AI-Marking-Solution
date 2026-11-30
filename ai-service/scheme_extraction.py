"""Extract and validate mark-scheme questions independently.

Multi-question uploads retain usable questions and report omitted ones. A
single-question upload, or a paper with no usable questions, still fails.
Every model call uses a fresh delimiter token and the shared upload deadline.
"""

import functools
import json
from typing import Any, Callable

from openai import OpenAIError
from pydantic import ValidationError

from llm_service import (
    DescriptorContentIntegrityError,
    DescriptorValidationError,
    ExtractionError,
    ExtractionIncompleteError,
    extract_mark_scheme_question,
    extract_question_outline,
    generate_thread_description_response,
)
from security import ms_ocr_sanitisation
from specialists.parallel import run_calls
from validation.band_levels import is_points_objective, mark_range
from validation.outline_coverage import alnum_with_map as _alnum_with_map, possibly_missing
from validation.scheme_checks import CONTENT_REASON, check_questions

# Questions x characters above which each question sees only its section:
# every Language paper measured is under 1.5M, long Literature papers 1.4-26M.
_LONG_PAPER = 2_000_000
_MIN_SECTION_CHARS = 300  # a shorter "section" means the start was found in the wrong place
_EXTRACTION_FAILED = "it could not be extracted from the mark scheme"
_WRONG_GRID = "the mark grid found for it did not match its marks, so it may belong to another question"
_THREAD_FAILED = "its marking threads could not be described"
_OUTLINE_RETRY_HEADROOM = 60  # reserve time for question and thread extraction
_OUTLINE_RETRY_TIMEOUT = 20


class WrongQuestionGridError(ExtractionIncompleteError):
    """The extracted grid still disagrees with the outline after one retry."""


def _remaining(time_left: Callable[[], float] | None) -> float | None:
    return time_left() if time_left is not None else None


def _unique_numbers(numbers: list[str]) -> list[str]:
    """Question numbers must be unique -- threads are stored by number."""
    seen, unique = {}, []
    for number in numbers:
        number = (number or "").strip() or "Question"
        seen[number] = seen.get(number, 0) + 1
        unique.append(number if seen[number] == 1 else f"{number} ({seen[number]})")
    return unique


def _number_key(number) -> str:
    return _alnum_with_map(str(number or ""))[0]


def _applies(section: dict, item: dict, all_keys: set) -> bool:
    """Whether a shared section is for this question. A section whose
    applies_to names no outline question at all is given to every question
    (the safe old behaviour) rather than to none."""
    wanted = {_number_key(n) for n in section.get("applies_to") or []} & all_keys
    if not wanted:
        return True
    return bool({_number_key(item["question_number"]), _number_key(item.get("printed_number"))} & wanted)


def question_texts(clean_text: str, items: list[dict], shared: list[dict]) -> dict[str, str]:
    """{question_number: the text that question's extraction call sees}."""
    if len(items) * len(clean_text) < _LONG_PAPER:
        return {item["question_number"]: clean_text for item in items}
    squashed, index = _alnum_with_map(clean_text)

    def find(phrase, after=0):
        needle = _alnum_with_map(phrase or "")[0]
        if len(needle) < 8:  # too short to place reliably
            return None
        at = squashed.find(needle, after)
        return at if at >= 0 else None

    starts, cursor = {}, 0
    for item in items:  # in order, so a contents list near the front is passed over
        at = find(item.get("section_start"), cursor)
        if at is not None:
            starts[item["question_number"]] = at
            cursor = at + 1
    # Two grids can begin with the same words ("Level 6 Convincing, critical
    # analysis..." heads both AQA Literature Section A and B grids): a start
    # already taken moves on to its next occurrence.
    shared_at, taken = [], set(starts.values())
    for section in shared:
        at = find(section.get("section_start"))
        while at is not None and at in taken:
            at = find(section.get("section_start"), at + 1)
        if at is not None:
            taken.add(at)
        shared_at.append(at)
    boundaries = sorted(taken)

    def section(at):
        later = [b for b in boundaries if b > at]
        end = index[later[0]] if later else len(clean_text)
        return clean_text[index[at]:end]

    all_keys = {_number_key(item["question_number"]) for item in items} | \
               {_number_key(item.get("printed_number")) for item in items}
    texts, shared_counts = {}, []
    for item in items:
        number = item["question_number"]
        own = section(starts[number]) if number in starts else ""
        if len(own) < _MIN_SECTION_CHARS:
            texts[number] = clean_text
            continue
        mine = sorted(at for at, part in zip(shared_at, shared) if at is not None and _applies(part, item, all_keys))
        shared_counts.append(len(mine))
        texts[number] = "\n\n".join([section(at) for at in mine] + [own])
    whole = sum(text is clean_text for text in texts.values())
    print(f"[SCHEME EXTRACTION] long paper: {len(items) - whole} questions get their own section, "
          f"{whole} the whole text; {sum(at is not None for at in shared_at)} of {len(shared)} shared sections found, "
          f"{min(shared_counts, default=0)}-{max(shared_counts, default=0)} per question", flush=True)
    return texts


def _grid_mark_readings(question: dict) -> set[int]:
    """The question's total marks as its own grid reads -- several readings,
    since a shared grid is often repeated under each AO: the sum of each AO's
    top mark, the largest AO, the sum of distinct grids, and the sum of the
    AOs' stated marks. Empty if no reading is possible."""
    tops, grids, stated = [], {}, []
    for objective in question.get("assessment_objectives") or []:
        if isinstance(objective.get("marks_available"), int):
            stated.append(objective["marks_available"])
        if is_points_objective(objective):
            if isinstance(objective.get("marks_available"), int):
                tops.append(objective["marks_available"])
            continue
        ranges = [r for r in (mark_range(band.get("marks")) for band in objective.get("bands") or []) if r]
        if ranges:
            top = max(high for _, high in ranges)
            tops.append(top)
            grids[tuple(sorted(ranges))] = top
    if not tops:
        return set()
    return {sum(tops), max(tops), sum(grids.values()), sum(stated)} - {0}


def _marks_match(question: dict, outline_marks) -> bool:
    """The wrong-question guard: asked for one question, the model sometimes
    returns another's grid (AQA's 20-mark reading Q4 came back with the 40-mark
    writing grid). True unless the grid clearly disagrees with the outline."""
    readings = _grid_mark_readings(question)
    return not readings or not isinstance(outline_marks, int) or outline_marks in readings


def _extract_one(
    text: str, item: dict, all_numbers: list[str], whole_text: str,
    time_left: Callable[[], float] | None,
) -> dict:
    """Retry a wrong grid once; reject the upload if it remains wrong."""
    for attempt in (1, 2):
        if attempt == 2 and text is not whole_text:
            text = whole_text
            print(f"[SCHEME EXTRACTION] {item['question_number']}: retrying with the whole paper", flush=True)
        wrapped, token = ms_ocr_sanitisation.wrap_for_prompt(text)
        question = extract_mark_scheme_question(
            wrapped, token, item["question_number"], item["marks"],
            item["description"], all_numbers,
            timeout_seconds=_remaining(time_left),
        )
        question["question_number"] = item["question_number"]  # the outline's (unique) number
        if _marks_match(question, item["marks"]):
            return question
        print(f"[SCHEME EXTRACTION] {item['question_number']}: grid marks {sorted(_grid_mark_readings(question))} "
              f"!= {item['marks']} (attempt {attempt})", flush=True)
    raise WrongQuestionGridError(
        f"Question {item['question_number']} extracted a grid with the wrong marks"
    )


def _extract_or_skip(text, item, all_numbers, whole_text, time_left):
    """A failed question is recorded; a deadline or unexpected error fails the job."""
    try:
        return _extract_one(text, item, all_numbers, whole_text, time_left), None
    except (ExtractionError, ms_ocr_sanitisation.TokenMismatchError) as error:
        print(f"[SCHEME EXTRACTION] {item['question_number']}: {type(error).__name__}", flush=True)
        reason = _WRONG_GRID if isinstance(error, WrongQuestionGridError) else _EXTRACTION_FAILED
        return None, reason


def _outline(clean_text: str, time_left: Callable[[], float] | None,
             retry: bool = False) -> tuple[dict, list[dict], list[dict]]:
    """Extract an outline and identify printed sections or questions it may have missed."""
    wrapped, token = ms_ocr_sanitisation.wrap_for_prompt(clean_text)
    outline = extract_question_outline(
        wrapped, token,
        timeout_seconds=min(_OUTLINE_RETRY_TIMEOUT, _remaining(time_left)) if retry and time_left
        else _remaining(time_left),
    )
    items = outline.get("questions") or []
    if not items:
        raise ExtractionIncompleteError("No questions were found in the mark scheme")
    numbers = _unique_numbers([item["question_number"] for item in items])
    for item, number in zip(items, numbers):
        item["printed_number"] = item["question_number"]  # what applies_to uses
        item["question_number"] = number
    return outline, items, possibly_missing(clean_text, items)


def extract_mark_scheme_by_question(
    clean_text: str, time_left: Callable[[], float] | None = None,
) -> dict[str, Any]:
    """Return extracted questions, omissions, and an internal retry outline."""
    outline, items, missing = _outline(clean_text, time_left)
    if any(item["name"].startswith("Section") for item in missing) and (
        time_left is None or _remaining(time_left) > _OUTLINE_RETRY_HEADROOM
    ):
        print("[SCHEME EXTRACTION] retrying the outline once", flush=True)
        try:
            again = _outline(clean_text, time_left, retry=True)
        except (ExtractionError, ms_ocr_sanitisation.TokenMismatchError, OpenAIError) as error:
            print(f"[SCHEME EXTRACTION] outline retry failed: {type(error).__name__}", flush=True)
        else:
            if len(again[2]) < len(missing):
                outline, items, missing = again
    numbers = [item["question_number"] for item in items]
    if missing:
        print(f"[SCHEME EXTRACTION] outline may have missed: {', '.join(m['name'] for m in missing)}", flush=True)

    texts = question_texts(clean_text, items, outline.get("shared_sections") or [])
    results = run_calls([
        functools.partial(
            _extract_or_skip, texts[item["question_number"]], item, numbers,
            clean_text, time_left,
        )
        for item in items
    ])
    _remaining(time_left)
    questions = [question for question, _ in results if question is not None]
    skipped = [
        {"question_number": item["question_number"], "reason": reason}
        for item, (question, reason) in zip(items, results) if question is None
    ]
    if not questions:
        raise ExtractionIncompleteError("No question in the mark scheme could be extracted")
    return {
        "paper_type": "multi" if len(items) > 1 else "single",
        "total_marks": outline.get("total_marks"),
        "questions": questions,
        "skipped_questions": skipped,
        "possibly_missing": missing,
        "outline_questions": [{**item, "text": texts[item["question_number"]]} for item in items],
    }


def extract_checked_scheme(
    clean_text: str, time_left: Callable[[], float] | None = None,
    log_issues: Callable[[list], None] = lambda issues: None,
) -> dict[str, Any]:
    """Validate per question, retry content failures once, retain successes."""
    structured = extract_mark_scheme_by_question(clean_text, time_left)
    items = structured.pop("outline_questions")
    first = check_questions(
        structured, log_issues=log_issues, raise_if_empty=False, source_text=clean_text,
    )
    retry_numbers = {
        entry["question_number"] for entry in first["skipped_questions"]
        if entry["reason"] == CONTENT_REASON
    }
    kept = first["questions"]
    skipped = [entry for entry in first["skipped_questions"]
               if entry["question_number"] not in retry_numbers]
    if retry_numbers:
        numbers = [item["question_number"] for item in items]
        retry_items = [item for item in items if item["question_number"] in retry_numbers]
        results = run_calls([
            functools.partial(
                _extract_or_skip, item["text"], item, numbers, clean_text, time_left,
            ) for item in retry_items
        ])
        _remaining(time_left)
        again = [question for question, _ in results if question is not None]
        skipped.extend({"question_number": item["question_number"], "reason": reason}
                       for item, (question, reason) in zip(retry_items, results) if question is None)
        second = check_questions(
            {**structured, "questions": again, "skipped_questions": []},
            log_issues=log_issues, raise_if_empty=False, source_text=clean_text,
        )
        kept.extend(second["questions"])
        skipped.extend(second["skipped_questions"])
        order = {number: index for index, number in enumerate(numbers)}
        kept.sort(key=lambda question: order.get(question.get("question_number"), len(order)))
    if not kept:
        if skipped and all(entry["reason"] == CONTENT_REASON for entry in skipped):
            raise DescriptorContentIntegrityError(
                "Extracted descriptor content did not match the raw descriptor"
            )
        raise DescriptorValidationError("No question in the mark scheme passed the descriptor checks")
    if len(items) == 1 and skipped:
        raise DescriptorValidationError(f"Question {items[0]['question_number']} failed extraction")
    return {**structured, "questions": kept, "skipped_questions": skipped}


def _describe_one(
    question_key: str, question: dict,
    time_left: Callable[[], float] | None,
) -> dict:
    text = json.dumps({"questions": {question_key: question}}, ensure_ascii=False)
    text, _ = ms_ocr_sanitisation.strip_delimiter_like_patterns(text)
    wrapped, token = ms_ocr_sanitisation.wrap_for_prompt(text)
    try:
        response = generate_thread_description_response(
            wrapped, token, timeout_seconds=_remaining(time_left),
        )
        result = response.get("questions", {}) if isinstance(response, dict) else {}
        described = result.get(question_key) if isinstance(result, dict) else None
        if not _valid_thread_description(question, described):
            raise ExtractionIncompleteError(
                f"Thread descriptions incomplete or changed for question {question_key}"
            )
        return described
    except (ExtractionError, ms_ocr_sanitisation.TokenMismatchError, ValidationError) as error:
        print(f"[THREAD SPLIT] {question_key}: {type(error).__name__}", flush=True)
        return None


def _valid_thread_description(expected: dict, described: object) -> bool:
    """The model may add descriptions, but may not lose or alter scheme data."""
    if not isinstance(described, dict) or described.get("marks_available") != expected.get("marks_available"):
        return False
    expected_aos = expected.get("assessment_objectives") or {}
    actual_aos = described.get("assessment_objectives") or {}
    if not isinstance(actual_aos, dict) or set(actual_aos) != set(expected_aos):
        return False
    for ao_key, source in expected_aos.items():
        target = actual_aos.get(ao_key)
        if not isinstance(target, dict):
            return False
        if target.get("marks_available") != source.get("marks_available"):
            return False
        if target.get("band_marks") != source.get("band_marks"):
            return False
        source_threads = source.get("threads") or {}
        target_threads = target.get("threads") or {}
        if not isinstance(target_threads, dict) or set(target_threads) != set(source_threads):
            return False
        for key, original in source_threads.items():
            thread = target_threads[key]
            if not isinstance(thread, dict):
                return False
            if thread.get("thread_id") != original.get("thread_id"):
                return False
            if thread.get("levels") != original.get("levels"):
                return False
            if not isinstance(thread.get("thread_description"), str) or not thread["thread_description"].strip():
                return False
    return True


def _has_threads(question: dict) -> bool:
    return any((objective or {}).get("threads") for objective in (question.get("assessment_objectives") or {}).values())


def describe_threads_by_question(
    thread_input: dict, time_left: Callable[[], float] | None = None,
) -> tuple[dict, list[dict]]:
    """Return the described thread scheme and questions whose split failed."""
    entries = list((thread_input.get("questions") or {}).items())
    to_describe = [(key, question) for key, question in entries if _has_threads(question)]
    results = run_calls([
        functools.partial(_describe_one, key, question, time_left)
        for key, question in to_describe
    ])
    _remaining(time_left)
    described = {key: result for (key, _), result in zip(to_describe, results)
                 if result is not None}
    skipped = [{"question_number": key, "reason": _THREAD_FAILED}
               for (key, _), result in zip(to_describe, results) if result is None]
    merged = {}
    for key, question in entries:  # source order
        if not _has_threads(question):
            merged[key] = question
        elif key in described:
            merged[key] = described[key]
    return {"questions": merged}, skipped
