import os
import re
import sys
import json as _json
import time
from pydantic import ValidationError
from hashlib import sha256
from datetime import datetime, timezone
from pathlib import Path

# Load local.env before any model imports.
_env_file = Path(__file__).parent / "local.env"
if _env_file.exists():
    for _line in _env_file.read_text().splitlines():
        _line = _line.strip()
        if _line and not _line.startswith("#") and "=" in _line:
            _k, _, _v = _line.partition("=")
            os.environ.setdefault(_k.strip(), _v.strip())

from contextlib import asynccontextmanager
from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

# Add parent directory to path so we can find llm_service and ocr_service
sys.path.append(str(Path(__file__).parent))

from llm_service import (
    DescriptorValidationError,
    ExtractionError,
    FinalMarkingValidationError,
    MarkingDeadlineExceeded,
    marking_deadline,
    generate_aggregation_response,
    generate_final_marking_response,
    generate_llm_response,
)
from class_feedback import generate_class_feedback
from ocr_service import extract_text_from_file
from scheme_extraction import describe_threads_by_question, extract_checked_scheme
from student_ocr_service import (
    extract_student_ocr_batch, extract_student_ocr_pdf, extract_student_ocr_with_raw,
)
from observability import cost_tracker
from rag_service import (
    add_exemplar,
    delete_exemplar,
    get_similar,
    list_exemplars,
    scheme_fingerprint,
)
from security import ms_ocr_sanitisation
from specialists.orchestrate import general_engine_ao
from specialists.relevance import off_task_final_result
from specialists.luna_pipeline import run_luna_pipeline
from specialists.luna_result import resolve_luna_final_result
from validation.mark_int_validation import validate_mark_totals
from transformations.segment_transormation import transform_segment_mark_scheme
from aggregation.next_band_threads import get_next_band_threads
from final_marking.context import build_final_marking_context
from observability.event_log import (
    log_descriptor_validation_issues,
    log_mark_scheme_failure,
    log_mark_scheme_stage,
    log_mark_total_validation_event,
    log_security_stripped,
    log_student_ocr_done,
    mark_scheme_log_context,
)
from observability.raw_response_capture import save_raw_student_ocr_response

# When Umar's Chandra OCR is available, swap these two lines back in:
# from model.marker import run_marking
# from model.ocr import _get_model, run_ocr

@asynccontextmanager
async def lifespan(_: FastAPI):
    # _get_model()  # uncomment when Chandra is available
    yield

app = FastAPI(lifespan=lifespan)


class ClassFeedbackInput(BaseModel):
    question: str
    scheme: str
    # Each essay's improvements to the band above, as e1, e2, ... with their
    # changes c1, c2, ... (backend/src/services/classFeedback.js).
    essays: list[dict]
    # The mark scheme's skills, strongest for the class first, each with its
    # comment from every essay.
    skills: list[dict] = []


@app.post("/class-feedback")
async def class_feedback(request: ClassFeedbackInput):
    try:
        feedback = await run_in_threadpool(
            generate_class_feedback, request.question, request.scheme, request.essays, request.skills
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail="Class feedback generation failed") from exc
    return feedback


# ── POST /ocr ─────────────────────────────────────────────────────────────────
# Call 1: OCR the mark scheme, then extract its structure with the LLM.
# Runs once per lesson — the structured result is stored so marking calls
# receive clean JSON rather than raw OCR text on every student submission.
@app.post("/ocr")
def ocr_file(
    file: UploadFile = File(...),
    x_mark_scheme_deadline: str | None = Header(default=None),
    x_mark_scheme_job_id: str | None = Header(default=None),
    x_mark_scheme_attempt_id: str | None = Header(default=None),
):
    with mark_scheme_log_context(x_mark_scheme_job_id, x_mark_scheme_attempt_id):
        started = time.monotonic()
        log_mark_scheme_stage("request", "start", f"file={file.filename}")
        try:
            result = _process_mark_scheme_ocr(file, x_mark_scheme_deadline)
        except HTTPException as exc:
            log_mark_scheme_failure(exc)
            raise
        except Exception as exc:
            log_mark_scheme_failure(exc)
            raise HTTPException(status_code=500, detail="Mark scheme processing failed") from exc
        log_mark_scheme_stage(
            "request", "complete", f"elapsed_ms={round((time.monotonic() - started) * 1000)}"
        )
        return result


def _process_mark_scheme_ocr(file: UploadFile, x_mark_scheme_deadline: str | None):
    # This endpoint performs blocking Datalab and OpenAI calls. FastAPI runs a
    # synchronous path function in its thread pool, allowing concurrent jobs.
    remaining_seconds = 180.0
    if x_mark_scheme_deadline:
        try:
            requested_deadline = datetime.fromisoformat(
                x_mark_scheme_deadline.replace("Z", "+00:00")
            )
            if requested_deadline.tzinfo is None:
                raise ValueError("deadline must include timezone")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Invalid mark scheme deadline") from exc
        remaining_seconds = min(
            remaining_seconds,
            (requested_deadline - datetime.now(timezone.utc)).total_seconds(),
        )
    if remaining_seconds <= 0:
        raise HTTPException(status_code=504, detail="Mark scheme processing timed out")
    deadline = time.monotonic() + remaining_seconds

    def time_left() -> float:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise HTTPException(status_code=504, detail="Mark scheme processing timed out")
        return remaining

    file_bytes  = file.file.read()
    log_mark_scheme_stage("ocr", "start", f"bytes={len(file_bytes)}")
    raw_text    = extract_text_from_file(file_bytes, file.filename, deadline=deadline)
    log_mark_scheme_stage("ocr", "pass", f"characters={len(raw_text)}")

    # Run on raw_text, BEFORE sanitize() runs — sanitize()'s HTML-tag
    # stripping (<[^>]*>) matches from the first < to the first >, which
    # mangles a <<<...>>> triple-bracket sequence rather than leaving it
    # intact (e.g. <<<END_MARK_SCHEME_OCR_x>>> loses everything up to the
    # first closing >, not all three). Running after sanitize() would mean
    # checking text where the very thing we're looking for was already
    # destroyed by an unrelated step.
    #
    # Strips rather than just flags — anything matching our delimiter shape
    # is removed here, so it never reaches wrap_for_prompt() or the LLM at
    # all. raw_text is reassigned to the stripped version; everything after
    # this line only ever sees content with no forged marker in it.
    raw_text, lookalikes = ms_ocr_sanitisation.strip_delimiter_like_patterns(raw_text)
    if lookalikes:
        log_security_stripped(lookalikes)

    clean_text = ms_ocr_sanitisation.sanitize(raw_text)

    # The outline and every question use a fresh delimiter token. The raw
    # clean text is still what gets stored, and every call uses this job's
    # remaining time rather than starting a fresh timeout.
    log_mark_scheme_stage("extraction", "start")
    structured_scheme = extract_checked_scheme(
        clean_text, time_left, log_descriptor_validation_issues,
    )
    log_mark_scheme_stage(
        "extraction", "pass",
        f"kept={len(structured_scheme['questions'])} skipped={len(structured_scheme['skipped_questions'])}",
    )

    # Mark totals are checked after per-question descriptor validation.
    log_mark_scheme_stage("mark_totals", "start")
    structured_scheme, corrections = validate_mark_totals(
        structured_scheme,
        event_handler=log_mark_total_validation_event,
    )
    log_mark_scheme_stage("mark_totals", "complete", f"corrections={len(corrections)}")

    log_mark_scheme_stage("thread_extraction", "start")
    thread_scheme_input = transform_segment_mark_scheme(structured_scheme)

    thread_scheme, thread_skipped = describe_threads_by_question(thread_scheme_input, time_left)
    if thread_skipped:
        structured_scheme["skipped_questions"].extend(thread_skipped)
        available = set(thread_scheme["questions"])
        structured_scheme["questions"] = [
            question for question in structured_scheme["questions"]
            if question["question_number"] in available
        ]
        if not structured_scheme["questions"]:
            raise DescriptorValidationError("No question has a usable thread description")
        if structured_scheme["paper_type"] == "single":
            raise DescriptorValidationError("The question's thread description could not be extracted")
    time_left()
    log_mark_scheme_stage(
        "thread_extraction", "pass",
        f"kept={len(structured_scheme['questions'])} skipped={len(thread_skipped)}",
    )

    return {
        "text": clean_text,
        "structured_scheme": structured_scheme,
        "thread_scheme": thread_scheme,
    }

def _scheme_key(thread_extraction) -> str | None:
    """Fingerprint of the selected question's mark scheme, for matching
    stored examples to the scheme they were marked on."""
    try:
        return scheme_fingerprint(_json.loads(thread_extraction))
    except (TypeError, _json.JSONDecodeError):
        return None

def _question_number_from_scheme(scheme_text: str):
    try:
        parsed = _json.loads(scheme_text)
        return parsed.get("question_number")
    except Exception:
        return None


def _assessment_objective_descriptions_from_scheme(
    scheme_text: str,
) -> list[str]:
    try:
        parsed = _json.loads(scheme_text)
    except (TypeError, _json.JSONDecodeError):
        return []

    if not isinstance(parsed, dict):
        return []

    assessment_objectives = parsed.get("assessment_objectives")
    if not isinstance(assessment_objectives, list):
        return []

    descriptions = []
    for objective in assessment_objectives:
        if not isinstance(objective, dict):
            continue

        description = objective.get("description")
        if not isinstance(description, str) or not description.strip():
            continue

        descriptions.append(description.strip())

    return descriptions

# ── POST /mark-with-scheme-text ───────────────────────────────────────────────
# Like /mark but accepts the mark scheme as pre-extracted text rather than a
# file — avoids re-OCRing the scheme on every student submission.
def _student_deadline(header: str | None, maximum_seconds: float = 300.0) -> float:
    remaining_seconds = maximum_seconds
    if isinstance(header, str) and header:
        try:
            requested_deadline = datetime.fromisoformat(header.replace("Z", "+00:00"))
            if requested_deadline.tzinfo is None:
                raise ValueError("deadline must include timezone")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Invalid student marking deadline") from exc
        remaining_seconds = min(
            remaining_seconds,
            (requested_deadline - datetime.now(timezone.utc)).total_seconds(),
        )
    if remaining_seconds <= 0:
        raise HTTPException(status_code=504, detail="Student marking timed out")
    return time.monotonic() + remaining_seconds


@app.post("/mark-with-scheme-text")
async def mark_with_scheme_text(
    student_work:      UploadFile = File(...),
    scheme_text:       str        = Form(...),
    full_scheme_ocr_text: str     = Form(default=''),
    thread_extraction: str        = Form(default=''),
    # The question wording the teacher confirmed; '' for lessons created
    # before confirmation existed.
    question_text:     str        = Form(default=''),
    x_student_marking_deadline: str | None = Header(default=None),
):
    # Blocking OCR and LLM calls run in FastAPI's thread pool. The deadline
    # travels from the worker and bounds each third-party request.
    deadline = _student_deadline(x_student_marking_deadline, 900.0)

    student_bytes = await student_work.read()
    return await run_in_threadpool(
        _process_student_marking, student_bytes, student_work.filename,
        scheme_text, thread_extraction, question_text, deadline, full_scheme_ocr_text,
    )


def _with_batch_ocr_cost(extract, *args):
    """Runs one batch OCR request with its own cost count. The batch's OCR
    covers several students, and each is then marked by its own
    /mark-with-ocr-text request, so the Datalab cost is logged here per batch
    rather than per essay."""
    cost_tracker.start()
    cost_tracker.set_stage("ocr")
    texts = extract(*args)
    cost = cost_tracker.summary() or {}
    print(f"[COST] batch OCR ${cost.get('datalab_usd', 0):.4f} "
          f"({cost.get('datalab_pages', 0)} page(s), {len(texts)} student file(s))", flush=True)
    return texts


@app.post("/student-ocr-batch")
async def student_ocr_batch(
    student_works: list[UploadFile] = File(...),
    slot_keys: list[str] = Form(...),
    x_student_marking_deadline: str | None = Header(default=None),
):
    if len(student_works) != len(slot_keys) or not student_works:
        raise HTTPException(status_code=400, detail="Batch files and slot keys must match")
    deadline = _student_deadline(x_student_marking_deadline, 900.0)
    jpegs = [await file.read() for file in student_works]
    names = [re.fullmatch(
        r"queue-test-([A-Za-z0-9-]+)-u(\d+)-student-\d+\.jpe?g",
        file.filename or "", re.IGNORECASE,
    ) for file in student_works]
    same_run = all(names) and all(
        match.group(1) == names[0].group(1) and match.group(2) == names[0].group(2)
        for match in names
    )
    monitor = {
        "run_key": names[0].group(1),
        "user_slot": int(names[0].group(2)),
        "batch_key": sha256("|".join(sorted(slot_keys)).encode()).hexdigest()[:16],
        "file_count": len(jpegs),
    } if same_run else None
    try:
        texts = await run_in_threadpool(
            _with_batch_ocr_cost, extract_student_ocr_batch, jpegs, deadline, monitor
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:
        # This endpoint is used only by the local batch experiment. Return
        # the provider failure so the worker log identifies the failed stage.
        raise HTTPException(status_code=502, detail=f"{type(exc).__name__}: {str(exc)[:250]}") from exc
    return {
        "page_count": len(texts),
        "students": [
            {"slot_key": key, "handwritten_work": text}
            for key, text in zip(slot_keys, texts) if text is not None
        ],
        "empty_slot_keys": [
            key for key, text in zip(slot_keys, texts) if text is None
        ],
    }


@app.post("/student-ocr-pdf-batch")
async def student_ocr_pdf_batch(
    batch_pdf: UploadFile = File(...),
    page_keys: list[str] = Form(...),
    source_names: list[str] = Form(default=[]),
    x_student_marking_deadline: str | None = Header(default=None),
):
    if not 1 <= len(page_keys) <= 6 or len(set(page_keys)) != len(page_keys):
        raise HTTPException(status_code=400, detail="Provide 1 to 6 unique page keys")
    if batch_pdf.content_type != "application/pdf":
        raise HTTPException(status_code=400, detail="Combined OCR file must be a PDF")
    if source_names and len(source_names) != len(page_keys):
        raise HTTPException(status_code=400, detail="Source names must match pages")
    deadline = _student_deadline(x_student_marking_deadline, 900.0)
    pdf_bytes = await batch_pdf.read()
    names = [re.fullmatch(
        r"queue-test-([A-Za-z0-9-]+)-u(\d+)-student-\d+\.jpe?g",
        name, re.IGNORECASE,
    ) for name in source_names]
    same_run = names and all(names) and all(
        match.group(1) == names[0].group(1) and match.group(2) == names[0].group(2)
        for match in names
    )
    monitor = {
        "run_key": names[0].group(1),
        "user_slot": int(names[0].group(2)),
        "batch_key": sha256("|".join(page_keys).encode()).hexdigest()[:16],
        "file_count": len(set(source_names)),
    } if same_run else None
    try:
        texts = await run_in_threadpool(
            _with_batch_ocr_cost, extract_student_ocr_pdf, pdf_bytes, len(page_keys), deadline, monitor, True
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"{type(exc).__name__}: {str(exc)[:250]}") from exc
    return {
        "page_count": len(texts),
        "students": [
            {"slot_key": key, "handwritten_work": text}
            for key, text in zip(page_keys, texts) if isinstance(text, str)
        ],
        "empty_slot_keys": [
            key for key, text in zip(page_keys, texts) if text is None
        ],
        "failed_pages": [
            {"slot_key": key, "error": text["error"]}
            for key, text in zip(page_keys, texts) if isinstance(text, dict)
        ],
    }


@app.post("/mark-with-ocr-text")
async def mark_with_ocr_text(
    student_ocr_text: str = Form(...),
    scheme_text: str = Form(...),
    full_scheme_ocr_text: str = Form(default=''),
    thread_extraction: str = Form(default=''),
    question_text: str = Form(default=''),
    x_student_marking_deadline: str | None = Header(default=None),
):
    deadline = _student_deadline(x_student_marking_deadline, 900.0)
    return await run_in_threadpool(
        _mark_ocr_text, student_ocr_text, scheme_text, thread_extraction,
        question_text, deadline, full_scheme_ocr_text
    )


async def luna_batch_mark_experiment(
    student_ocr_text: str = Form(...),
    scheme_text: str = Form(...),
    full_scheme_ocr_text: str = Form(...),
    thread_extraction: str = Form(...),
    question_text: str = Form(...),
    x_student_marking_deadline: str | None = Header(default=None),
):
    """Local comparison path: holistic, then the shared Luna pipeline
    (specialists/luna_pipeline.py), the same one live marking uses."""
    deadline = _student_deadline(x_student_marking_deadline, 900.0)
    return await run_in_threadpool(
        _run_luna_batch_mark_experiment, student_ocr_text, scheme_text,
        full_scheme_ocr_text, thread_extraction, question_text, deadline
    )


LUNA_BATCH_ROUTE = "/experimental/luna-batch-mark"
LUNA_BATCH_ROUTE_FLAG = "LUNA_BATCH_ROUTE_ENABLED"


def register_luna_batch_route(target: FastAPI, environ=os.environ) -> bool:
    """Add the local batch's route (backend/scripts/run-luna-batch.mjs) only
    when LUNA_BATCH_ROUTE_ENABLED=1, which is set in ai-service/local.env on a
    developer's machine. local.env is never copied into the image, so the
    route doesn't exist in Azure: nothing deployed calls it, and each request
    runs a full holistic mark plus the Luna pipeline."""
    if environ.get(LUNA_BATCH_ROUTE_FLAG) != "1":
        return False
    target.add_api_route(LUNA_BATCH_ROUTE, luna_batch_mark_experiment, methods=["POST"])
    return True


register_luna_batch_route(app)


def _clean_scheme_ocr(text):
    """The whole paper's OCR, cleaned again where the Luna prompts use it.
    /ocr stored it cleaned, but it reaches this service as a form field, so it
    gets the same delimiter stripping and sanitize() as every other prompt
    input here, as the final marker's assembled input does."""
    text, lookalikes = ms_ocr_sanitisation.strip_delimiter_like_patterns(text or "")
    if lookalikes:
        log_security_stripped(lookalikes)
    return ms_ocr_sanitisation.sanitize(text)


def _run_luna_batch_mark_experiment(student_text, scheme_text, full_scheme_ocr_text,
                                    thread_extraction, question_text, deadline):
    student_text, _ = ms_ocr_sanitisation.strip_delimiter_like_patterns(student_text)
    question_text, _ = ms_ocr_sanitisation.strip_delimiter_like_patterns(question_text)
    clean_student = ms_ocr_sanitisation.sanitize(student_text)
    clean_question = ms_ocr_sanitisation.sanitize(question_text).strip()
    wrapped_student, token = ms_ocr_sanitisation.wrap_for_prompt(clean_student)
    cost_tracker.start()
    with marking_deadline(deadline):
        cost_tracker.set_stage("holistic")
        holistic_raw = generate_llm_response(
            question=clean_question, essay=wrapped_student, rubric=scheme_text,
            expected_token=token, max_score=100,
            exemplars=get_similar(
                clean_student, _scheme_key(thread_extraction), n=3,
                timeout_seconds=_time_left(deadline),
            ) or None,
            timeout_seconds=_time_left(deadline),
        )
        breakdown = holistic_raw.get("rubric_breakdown") or []
        awarded_band = breakdown[0].get("awarded_band") if breakdown else None
        if not awarded_band:
            raise ValueError("Holistic marker returned no awarded band")
        holistic = {
            "score": holistic_raw.get("score"),
            "maxScore": holistic_raw.get("maxScore"),
            "breakdown": [{"awardedBand": awarded_band}],
            "answerRelevance": holistic_raw.get("answer_relevance", "on_task"),
            "answerRelevanceReason": holistic_raw.get("answer_relevance_reason", ""),
        }
        cost_tracker.set_stage("luna")
        pipeline = run_luna_pipeline(
            clean_question, clean_student, scheme_text, _clean_scheme_ocr(full_scheme_ocr_text),
            thread_extraction, deadline,
        )
    return {
        "student_ocr_text": clean_student,
        "holistic": holistic,
        "aggregation": pipeline["aggregation"],
        "luna_range": pipeline["luna_range"],
    }


def _process_student_marking(student_bytes, filename, scheme_text, thread_extraction,
                             question_text, deadline, full_scheme_ocr_text=''):
    # One essay's cost, from OCR to the final result; the batch path counts
    # its OCR per batch instead (_with_batch_ocr_cost).
    cost_tracker.start()
    cost_tracker.set_stage("ocr")

    structured_ocr, raw_ocr = extract_student_ocr_with_raw(
        student_bytes,
        filename,
        deadline=deadline,
    )
    _time_left(deadline)
    save_raw_student_ocr_response(structured_ocr, raw_ocr)
    raw_text       = structured_ocr.get("handwritten_work", "")
    log_student_ocr_done(len(raw_text))
    return _mark_student_text(
        raw_text, scheme_text, thread_extraction, question_text, deadline, full_scheme_ocr_text
    )


def _mark_ocr_text(raw_text, scheme_text, thread_extraction, question_text,
                   deadline, full_scheme_ocr_text=''):
    cost_tracker.start()
    return _mark_student_text(
        raw_text, scheme_text, thread_extraction, question_text, deadline, full_scheme_ocr_text
    )


def _time_left(deadline: float) -> float:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise HTTPException(status_code=504, detail="Student marking timed out")
    return remaining


def _mark_student_text(raw_text, scheme_text, thread_extraction, question_text,
                       deadline, full_scheme_ocr_text=''):
    """The one marking path for both the single-file and the batch endpoints:
    holistic marking, then the Luna pipeline (single-AO, level-based
    questions), a holistic off-task result, or aggregation + final marking.
    Every OpenAI call is bounded by the worker's deadline -- the Luna
    calls through marking_deadline(), the rest through time_left()."""
    try:
        with marking_deadline(deadline):
            return _mark_student_text_within_deadline(
                raw_text, scheme_text, thread_extraction, question_text,
                deadline, full_scheme_ocr_text
            )
    except MarkingDeadlineExceeded as exc:
        raise HTTPException(status_code=504, detail="Student marking timed out") from exc


def _mark_student_text_within_deadline(raw_text, scheme_text, thread_extraction,
                                       question_text, deadline, full_scheme_ocr_text=''):
    def time_left() -> float:
        return _time_left(deadline)

    # Same treatment as /ocr gives the mark scheme, run BEFORE sanitize() for
    # the same reason: sanitize()'s HTML-tag stripping (<[^>]*>) matches from
    # the first < to the first >, which mangles a <<<...>>> triple-bracket
    # sequence rather than leaving it intact. Strips rather than just flags —
    # anything matching our delimiter shape is removed here, so it never
    # reaches wrap_for_prompt() or the LLM at all.
    raw_text, lookalikes = ms_ocr_sanitisation.strip_delimiter_like_patterns(raw_text)
    if lookalikes:
        log_security_stripped(lookalikes)

    # Post-OCR sanitisation + delimiting for the student's raw OCR text, same
    # as /ocr does for the mark scheme. Only student_work goes through this
    # here — scheme_text has already passed through its own sanitisation via
    # /ocr by the time it reaches this endpoint.
    student_text                        = ms_ocr_sanitisation.sanitize(raw_text)
    wrapped_student_text, expected_token = ms_ocr_sanitisation.wrap_for_prompt(student_text)

    # The question wording the teacher confirmed. Teacher-typed text that goes
    # straight into prompts, so it gets the same delimiter stripping and
    # sanitisation as every other free-text input. Empty on lessons created
    # before confirmation existed -- callers below fall back as before.
    question_text, question_lookalikes = ms_ocr_sanitisation.strip_delimiter_like_patterns(
        question_text or ""
    )
    if question_lookalikes:
        log_security_stripped(question_lookalikes)
    question_text = ms_ocr_sanitisation.sanitize(question_text).strip()

    assessment_focus = _assessment_objective_descriptions_from_scheme(scheme_text)
    # Examples are matched by a fingerprint of the selected question's mark
    # scheme, not by question number, so they are only ever shown alongside
    # the scheme they were marked on.
    scheme_key      = _scheme_key(thread_extraction)
    cost_tracker.set_stage("examples")
    exemplars       = get_similar(
        student_text, scheme_key, n=3, timeout_seconds=time_left()
    )

    # Route single-AO, level-based questions through the Luna pipeline
    # (specialists/luna_pipeline.py) instead of the existing aggregation +
    # single-call final marking. Anything with several AOs, point-based
    # questions (stored with no level threads, e.g. Q1), or descriptor IDs
    # that can't be parsed keeps using the existing pipeline below. The
    # specialist engine (specialists/orchestrate.py) is kept but not called.
    single_ao = None
    try:
        _probe_thread_extraction = _json.loads(thread_extraction)
        if isinstance(_probe_thread_extraction, dict):
            single_ao = general_engine_ao(_probe_thread_extraction)
    except (TypeError, _json.JSONDecodeError):
        single_ao = None

    cost_tracker.set_stage("holistic")
    raw = generate_llm_response(
        # Holistic marking receives the complete selected-question scheme,
        # including its AO descriptions. With a confirmed question it also
        # checks the question against the scheme (question_mismatch); without
        # one it derives the task from the rubric, as before.
        question=question_text,
        essay=wrapped_student_text,
        rubric=scheme_text,
        expected_token=expected_token,
        max_score=100,
        exemplars=exemplars or None,
        timeout_seconds=time_left(),
    )
    time_left()

    if single_ao is not None:
        ao_key, ao_raw = single_ao
        aggregation = {"status": "skipped", "reason": f"Using Luna marking for {ao_key}"}
        try:
            ao = {
                "ao": ao_key,
                "marks_available": _probe_thread_extraction.get("marks_available"),
                "band_marks": ao_raw["band_marks"],
                "threads": ao_raw["threads"],
            }
            scheme = _json.loads(scheme_text)
            selected_question = question_text or scheme.get("description", "")
            final_result = off_task_final_result(
                raw, ao_key, ao, student_text, question_text
            )
            if final_result is not None:
                print(f"[RELEVANCE] off-task: holistic mark {raw['score']} "
                      f"-> final mark {final_result['result']['score']}; Luna skipped", flush=True)
            else:
                cost_tracker.set_stage("luna")
                pipeline = run_luna_pipeline(
                    selected_question, student_text, scheme_text, _clean_scheme_ocr(full_scheme_ocr_text),
                    thread_extraction, deadline,
                )
                final_result = resolve_luna_final_result(pipeline, ao_key, ao, scheme_key)
                print(f"[LUNA] final result {final_result['status']}", flush=True)
        except (ValueError, TypeError, KeyError, _json.JSONDecodeError) as e:
            # pydantic's ValidationError message embeds model output.
            reason = type(e).__name__ if isinstance(e, ValidationError) else str(e)
            final_result = {"status": "skipped", "reason": reason}
            print("[FINAL MARKING] Skipped (Luna): required inputs unavailable", flush=True)
        except (ExtractionError, ms_ocr_sanitisation.TokenMismatchError) as e:
            final_result = {"status": "failed", "reason": str(e)}
            print("[FINAL MARKING] Failed (Luna): result could not be verified", flush=True)
        except MarkingDeadlineExceeded:
            raise
        except Exception as e:
            # Anything unexpected keeps the holistic mark; a 500 here would
            # make the worker re-run holistic + Luna three times.
            final_result = {"status": "failed", "reason": type(e).__name__}
            print(f"[FINAL MARKING] Failed (Luna): unexpected {type(e).__name__}", flush=True)
    else:
        try:
            rubric_breakdown = raw.get("rubric_breakdown", [])
            if not rubric_breakdown:
                raise ValueError("Aggregation requires an awarded rubric band")

            awarded_band = rubric_breakdown[0].get("awarded_band")
            if not awarded_band:
                raise ValueError("Aggregation requires an awarded rubric band")
            if not assessment_focus:
                raise ValueError(
                    "Aggregation requires assessment-objective descriptions "
                    "from the selected scheme"
                )

            selected_thread_extraction = _json.loads(thread_extraction)
            next_band_threads = get_next_band_threads(
                awarded_band,
                selected_thread_extraction,
            )

            aggregation_mark_scheme = {
                "awarded_band": awarded_band,
                "thread_extraction": selected_thread_extraction,
                "next_band_context": next_band_threads,
            }

            cost_tracker.set_stage("aggregation")
            aggregation_result = generate_aggregation_response(
                assessment_focus=assessment_focus,
                student_response=wrapped_student_text,
                extracted_result=raw,
                mark_scheme_extraction=aggregation_mark_scheme,
                expected_token=expected_token,
                timeout_seconds=time_left(),
            )
            aggregation = {
                "status": "complete",
                "result": aggregation_result,
            }
        except (ValueError, TypeError, _json.JSONDecodeError) as e:
            aggregation = {
                "status": "skipped",
                "reason": str(e),
            }
        except (ExtractionError, ms_ocr_sanitisation.TokenMismatchError) as e:
            aggregation = {
                "status": "failed",
                "reason": str(e),
            }

        try:
            final_context = build_final_marking_context(
                aggregation, _json.loads(scheme_text), _json.loads(thread_extraction)
            )
            final_input, lookalikes = ms_ocr_sanitisation.strip_delimiter_like_patterns(
                _json.dumps(final_context, ensure_ascii=False)
            )
            if lookalikes:
                log_security_stripped(lookalikes)
            wrapped_final_input, final_token = ms_ocr_sanitisation.wrap_for_prompt(
                ms_ocr_sanitisation.sanitize(final_input)
            )
            cost_tracker.set_stage("final marking")
            final_result = {
                "status": "complete",
                "result": generate_final_marking_response(
                    wrapped_final_input, final_token, final_context,
                    timeout_seconds=time_left(),
                ),
            }
        except (ValueError, TypeError) as e:
            final_result = {"status": "skipped", "reason": str(e)}
            print("[FINAL MARKING] Skipped: required inputs unavailable", flush=True)
        except FinalMarkingValidationError as e:
            final_result = {
                "status": "failed",
                "reason": str(e),
                "model_result": e.model_result,
            }
            print("[FINAL MARKING] Failed validation; model result retained", flush=True)
        except (ExtractionError, ms_ocr_sanitisation.TokenMismatchError) as e:
            final_result = {"status": "failed", "reason": str(e)}
            print("[FINAL MARKING] Failed: result could not be verified", flush=True)

    cost = cost_tracker.summary()
    print(cost_tracker.log_line(cost), flush=True)

    time_left()
    return {
        "cost":                     cost,
        "score":                    raw.get("score", 0),
        "maxScore":                 raw.get("maxScore"),
        "strengths":                raw.get("strengths", []),
        "improvements":             raw.get("improvements", []),
        "actionable_steps":         raw.get("actionable_steps", []),
        "rubric_breakdown":         raw.get("rubric_breakdown", []),
        "student_ocr_text":         student_text,
        "teacher_review_required":  (raw.get("teacher_review_required", False)
                                     or raw.get("answer_relevance") == "off_task"),
        "question_mismatch":        raw.get("question_mismatch", False),
        "question_mismatch_reason": raw.get("question_mismatch_reason", None),
        "answer_relevance":         raw.get("answer_relevance", "on_task"),
        "answer_relevance_reason":  raw.get("answer_relevance_reason", ""),
        "annotations":              raw.get("annotations", []),
        "aggregation":              aggregation,
        "final_result":             final_result,
    }

# ── Exemplar management ───────────────────────────────────────────────────────

@app.post("/exemplars")
async def create_exemplar(
    file:            UploadFile = File(...),
    question_number: str        = Form(...),
    score:           int        = Form(...),
    max_marks:       int        = Form(...),
    thread_extraction: str      = Form(...),
    band:            int        = Form(default=None),
    source:          str        = Form(default=""),
):
    # The same per-question thread_extraction JSON the marking endpoint
    # receives -- an example is only ever shown alongside the mark scheme it
    # was marked on.
    scheme_key = _scheme_key(thread_extraction)
    if not scheme_key:
        from fastapi import HTTPException
        raise HTTPException(
            status_code=400,
            detail="thread_extraction must be the selected question's mark scheme, with levels",
        )
    file_bytes  = await file.read()
    essay_text  = extract_text_from_file(file_bytes, file.filename)
    exemplar_id = add_exemplar(
        essay_text=essay_text,
        question_number=question_number,
        score=score,
        max_marks=max_marks,
        scheme_key=scheme_key,
        band=band,
        source=source,
    )
    return {
        "id": exemplar_id,
        "question_number": question_number,
        "scheme_key": scheme_key,
        "score": score,
        "max_marks": max_marks,
    }

@app.get("/exemplars")
async def get_exemplars():
    return {"exemplars": list_exemplars()}

@app.delete("/exemplars/{exemplar_id}")
async def remove_exemplar(exemplar_id: int):
    deleted = delete_exemplar(exemplar_id)
    if not deleted:
        from fastapi import HTTPException
        raise HTTPException(status_code=404, detail="Exemplar not found")
    return {"ok": True}


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
