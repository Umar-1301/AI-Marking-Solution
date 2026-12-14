# Luna marking on the live route: design

Date: 11 December 2026
Status: built and security-reviewed, 11–14 December 2026. Later changes are noted where
they apply.

## Summary

Single-AO, level-based questions are marked today by the specialist engine. This change
replaces that wiring with the Luna pipeline proven in the local batch
(`npm run luna:batch`):

1. holistic marking;
2. a Luna mark range;
3. the Luna aggregator;
4. the best quotes;
5. what went well;
6. improvements to the band above.

The Feedback page then shows the range, a mark picker, the quotes with what works, and
whole-essay improvements.

The specialist code stays in the repo, but nothing on the live route calls it.

The result travels in the existing `final_result` envelope. That way the worker's
sanitiser, the backend's teacher-facing cleaning, the "Earlier mark" fallback and teacher
review all keep working, extended where Luna's output differs.

## Decisions

| Question | Decision |
|---|---|
| What is saved as the mark? | Luna's middle mark, at once. The teacher can pick any mark in the range on the Feedback page; the pick is saved and the improvements switch to that mark's level. |
| Off-task answers | Keep the holistic Level 1 cap (`off_task_final_result`); Luna is not run. |
| The range can't be produced | `final_result` fails with its reason; the essay shows the holistic mark with the existing "Earlier mark" notice. No automatic retry. (14 Dec: the Feedback page offers "Retry marking" on these essays, which queues one new marking job for the same uploaded file.) |
| A later stage fails | Mark and range kept; the missing part shows a short note. |
| Where a pick is saved | `mark_reviews`, through the same writer as "Adjust mark". Saving a pick works with `TEACHER_REVIEW_ENABLED` on or off. |
| Result contract | Approach A: Luna fills the existing `final_result` envelope plus a new `luna` block. No schema change. |
| AI-service prompt-injection gaps | Listed in [Not built this time](#not-built-this-time), not fixed in this change. |

## Current state (11 December 2026)

- `_mark_student_text_within_deadline` (`ai-service/main.py`) runs holistic marking, then,
  for questions where `general_engine_ao` finds one level-based AO:
  - an off-task answer gets the Level 1 cap; or
  - otherwise, `mark_ao_with_specialists` → `resolve_specialist_final_result` →
    optional `generate_quote_feedback` (20-second cap).

  Multi-AO questions use aggregation and final marking.
- The Luna pipeline exists only as `/experimental/luna-batch-mark`, called by
  `backend/scripts/run-luna-batch.mjs`. It saves to `aggregation_result` and
  `general_marking`, and is viewed in the local HTML report.
- Workers allow a marking attempt 5 minutes on both queues; the deadline is the lease
  (`attempt_deadline_at = now + lease`).
- Teacher review is behind `TEACHER_REVIEW_ENABLED` (off by default). Its checks, blind picks
  and "Adjust mark" read the `engine` block of `final_result`.

## Design

### 1. AI service

**One shared pipeline.** Move the batch steps out of `main.py` into
`specialists/luna_pipeline.py`:

```
run_luna_pipeline(question, student_text, scheme_text, full_scheme_ocr_text,
                  thread_extraction, deadline) -> {luna_range, aggregation, examples, improvements}
```

Both the live route and `/experimental/luna-batch-mark` call it, so the batch report keeps
showing what teachers get. Order:

1. Range: three Luna runs in parallel, up to 90 seconds each.
2. Two branches in parallel, each run with `copy_context()` so the marking deadline and
   cost tracking carry over:
   - **a.** Aggregator (up to 180 s) → best quotes (`SPECIALIST_MODEL`, capped at 60 s) →
     what went well (`generate_quote_feedback` in strengths-only mode, capped at 60 s).
   - **b.** Improvements (`generate_feedback_examples`): one call per level in the range
     that has a band above it, in parallel, up to 180 s each. They need only the range and
     the question's bands.
3. Every stage after the range stops 15 seconds before the deadline, so the result can be
   returned and stored.

Worst case: holistic, plus 90 s, plus the longer of (180 + 60 + 60) s and 180 s. That is
about 7–8 minutes in total, inside the new 15-minute attempt.

**Live route.** In `_mark_student_text_within_deadline`, in the single-AO branch:

- Unchanged: holistic marking, the off-task check (still first), and
  `aggregation = {"status": "skipped", ...}`.
- The call to `mark_ao_with_specialists` and the optional `generate_quote_feedback` are
  replaced by `run_luna_pipeline` → `resolve_luna_final_result`.
- The specialist imports and code stay, uncalled.
- `/mark-with-scheme-text` and `/mark-with-ocr-text` accept `full_scheme_ocr_text` again
  and pass it through.
- The single-file route's deadline ceiling rises from 300 to 900 seconds, like the OCR-text
  route.

**`resolve_luna_final_result`** sits next to `resolve_specialist_final_result`, in a new
`specialists/luna_result.py`. Its output:

```json
{
  "status": "complete",
  "marking_route": "luna",
  "result": {
    "score": 6, "original_score": 6, "delta": 0,
    "max_score": 15, "original_max_score": 15, "max_score_delta": 0,
    "summary": "Marked by Luna: range 5–7, middle mark 6.",
    "breakdown": [{"section": "AO4", "awarded_band": "Level 2", "marks": 6, "max_marks": 15,
                   "summary": "<range justification, or the why-this-level line>"}],
    "evidence": [{"evidence_id": "p3", "quote": "<exact essay text>",
                  "summary": "<what works>", "explanation": "<why this quote was chosen>",
                  "descriptor_ids": ["ao4-2a"]}],
    "teacher_review_required": false,
    "featured_evidence_by_thread": [],
    "engine": {"level": 2, "mark": 6, "max_mark": 15, "combine_mode": null,
               "runs_per_thread": null, "fine_score": null, "scheme_key": "<16 hex>",
               "borderline": true, "borderline_levels": [2, 3],
               "threads": [{"label": "<skill>", "reason": "<skill comment>"}]}
  },
  "quote_feedback": [{"evidence_ids": ["p3"], "quote": "<same quote>", "summary": "<what works>"}],
  "thread_comments": ["<as today>"],
  "level_summary": "<as today>",
  "luna": {
    "low_mark": 5, "mid_mark": 6, "high_mark": 7, "max_mark": 15,
    "mark_options": [{"mark": 5, "level": 2}, {"mark": 6, "level": 2}, {"mark": 7, "level": 3}],
    "range_feedback": "<2–4 sentences>",
    "skills": [{"key": "a", "label": "<skill>"}],
    "quote_skills": [{"evidence_id": "p3", "thread_keys": ["a"]}],
    "stages": {"quotes": {"status": "complete"},
               "feedback": {"status": "failed", "reason": "<short reason>"}},
    "improvements": {"status": "complete", "targets": [
      {"from_level": 2, "to_level": 3, "marks": "5–6", "status": "complete", "dropped": 0,
       "changes": [{"start": 0, "end": 16, "original": "<essay words>", "improved": "<wording>",
                    "thread_keys": ["a"], "reason": "<one sentence>"}]}]}
  }
}
```

Field rules:
- `awarded_band` is the band containing the middle mark.
- `breakdown[0].summary` must not be empty (the worker requires it). It is the range
  justification, else the why-this-level line, else "Luna range 5–7 marks."
- `engine.borderline` is true when the range covers two levels; `borderline_levels` are
  those two levels.
- `engine.threads` comes from the skill comments, and is empty if feedback failed.
- `descriptor_ids` holds each quote's descriptor at the level it showed, for each skill it
  was chosen for.
- Evidence and quote feedback are empty if the quotes stage failed.
- Each improvement target is `complete` (with `changes` and `dropped`) or `failed` (with a
  reason). The whole `improvements` block is `skipped` at the top band.
- If the range fails, the result is `{"status": "failed", "reason": ...}`. The holistic
  result then stands, as when the specialists fail today.

### 2. Workers

**Scheme text.** `getMarkFromAIWithSchemeText` and `getMarkFromOcrText` send
`full_scheme_ocr_text` again: the lesson's saved scheme OCR, `teacher_ocr.ocr_text`. Both
marking paths pass it: `markingWorker.js` and `postOcrMarking.js`.

**Time** (`workers/config/markingProcessing.js`):

| Setting | Now | New |
|---|---|---|
| `MARKING_LEASE_SECONDS` / `MARKING_TIMEOUT_MS` | 5 min | 15 min |
| `MODEL_MARKING_LEASE_SECONDS` / `MODEL_MARKING_TIMEOUT_MS` | 5 min | 15 min |
| `MARKING_LOCK_RENEWAL_MS` | 15 min | 25 min |
| `MODEL_MARKING_LOCK_RENEWAL_MS` | 11 min | 21 min |

Attempt limits (three) and concurrency are unchanged.

**`sanitizeFinalResult`.** Every existing check stays. When `marking_route === 'luna'`,
the following are added or relaxed:

- **Quotes are checked against the essay.** `sanitizeAIResult` passes the stored student
  text in. Each evidence quote must appear in it verbatim. A mark with no quotes is
  allowed, because it means the quotes stage failed.
- **Quote feedback is strengths only.** It needs `summary` (non-empty, at most 240
  characters); `explanation` isn't required. Each item must still cover its quote spans
  exactly (`coversMergedQuote`).
- **The range must hold together.** Otherwise the whole result is invalid and the holistic
  fallback shows:
  - `low ≤ mid ≤ high`, `high − low ≤ 2`, all integers in `0..max`;
  - `max_mark === result.max_score`;
  - `mid === result.score === engine.mark`;
  - `mark_options` is exactly `low..high` in order, each with an integer or null level.
- **Improvements, checked change by change.** If any check fails, the improvements become
  `{status: 'failed', reason: 'Invalid improvements'}`; the mark and quotes are untouched.
  - Positions are counted on the AI service's text, so they're shifted by the leading
    whitespace that `safeText` trims.
  - `text.slice(start, end) === original`.
  - Changes are in reading order and don't overlap.
  - `improved` is non-empty and at most 1,500 characters; `reason` is non-empty and at
    most 300.
  - `thread_keys` is a non-empty subset of `skills` keys.
  - `to_level === from_level + 1`.
  - At most 3 targets and 60 changes per target.
- **Text caps.** `range_feedback` up to 800 characters; skill keys up to 30 and labels up
  to 100, at most 10 skills; stage reasons up to 200.
- **Output.** camelCase, as the rest of the sanitiser: `markingRoute: 'luna'`, plus
  `luna: {lowMark, midMark, highMark, maxMark, markOptions, rangeFeedback, skills, stages,
  improvements: {status, reason?, targets: [{fromLevel, toLevel, marks, status, reason?,
  dropped, changes: [{start, end, original, improved, threadKeys, reason}]}]}}`.

### 3. Backend

**Pick route: `PUT /lessons/:lessonId/results/:studentId/mark`, body `{ mark }`.** It goes
in `routes/lessons.js`, behind `authenticate`, and is not behind the review flag.

1. Lesson ID, student ID and mark must be integers; otherwise 400.
2. `reviewDb.getResult(lessonId, studentId, req.user.id)` joins through
   `classes.teacher_id`. A missing essay and another teacher's essay get the same 404
   ("No marked essay for this student").
3. A blind check not yet reviewed (review on) gets the same 404: the results route already
   hides it.
4. The stored `final_result` must be a complete Luna result; otherwise 409. `mark` must lie
   in its stored `lowMark..highMark`; otherwise 400. It is never checked against options
   sent by the browser.
5. The teacher level is the band of the lesson's selected question that contains the mark:
   `levelsFor(selectedQuestionExtraction(...))`.
6. It calls `reviewDb.saveReview` with:
   - review mode `normal`;
   - outcome `confirmed` if the mark equals the engine (middle) mark, otherwise `changed`;
   - `engineSnapshot(row)`;
   - no reason codes.
7. It returns `{ level, mark }`. Errors carry no internal detail.

**Results route.** `GET /lessons/:lessonId/results` reads the teacher's own marks
(`checked`) for every lesson, not only with review on. Blind picks, `checks` and
`reviewAvailable` stay behind the flag.

**`teacherFacing.js`.** When `markingRoute === 'luna'`:

- Text loses any sentence with a descriptor code, "thread", "specialist", "calibrat…" or
  "fine score". Sentences mentioning a level are kept, because they match the picker. This
  applies to:
  - summary and evidence text;
  - quote feedback;
  - skill comments;
  - the why-this-level line;
  - the range justification;
  - change reasons.
- Quote feedback items need only a cleaned `summary`. The existing filter requires
  `summary && explanation`, which would drop every Luna card.
- `improved` and `original` are essay text and are not sentence-filtered.
- Engine internals are stripped as today. Only the fields the page uses go out from `luna`.

**`frontend/src/services/api.js`** gains `pickMark(lessonId, studentId, mark)`.

### 4. Frontend

The local HTML report is the visual reference. Only Luna rows change; multi-AO, off-task and
older specialist rows render as today.

- **Closed row.**
  - Name, why-this-level line, the mark and the range ("6 / 15 · range 5–7").
  - The mark is the teacher's pick (with "Checked by you"), or Luna's middle mark.
  - Existing tags unchanged.
- **Opened row, top section.**
  - A mark picker: one button per mark in the range with its level ("5 L2"), using
    `aria-pressed`, starting on the pick or the middle mark.
    - Clicking saves through `pickMark` and shows a quiet "Saved".
    - On failure the button returns to the previous mark and the existing error banner
      shows.
  - "Why 5–7 marks" with the range justification.
  - The skill comments.
- **View buttons:** "What went well" | "Improvements to L3".
  - **What went well.** The existing `FeedbackScript` with the chosen quotes. Cards show
    the tick, what works and the quote's skills. No "How to improve" line or key on Luna
    rows.
  - **Improvements** for the picked mark's level:
    - **The essay.** Changes are applied as word-level additions: kept words plain, added
      words underlined with a tint, removed words struck through. Changes use one neutral
      "added" style, not the quote colours. Underline versus strike-through is a shape
      difference as well as a colour one, so it reads under colour-vision deficiency.
    - **Numbering.** Changes are numbered in reading order.
    - **The list.** Each change shows its skills, the word-by-word change, "Keeps X% of
      the student's words" and why. Above it: "N changes · X% of the student's words kept".
    - **Switching level.** Picking a mark in another level switches the changes and the
      button label ("Improvements to L4").
    - **Notes.** At the top band: no band above. If the improvements failed or changes were
      dropped, a short note says so.
- **Helpers.** `wordDiff` and the kept-words count move from
  `backend/scripts/aggregator-report.mjs` to `frontend/src/utils/wordDiff.js`, with their
  tests. The report imports them from there.
- **Styles** live in `index.css` with the existing tokens and `feedback-*` conventions: no
  new fonts or palette.
- **Motion** is for state changes only (saved, view switched), and none under
  `prefers-reduced-motion`.
- **Review screens are unchanged.** They show the engine (middle) mark as the suggestion and
  the two borderline levels.

### 5. Error handling

| Failure | What the teacher sees |
|---|---|
| Off-task answer | Holistic Level 1 cap and "Off task" tag (unchanged); Luna not run |
| Range fails or times out | Holistic mark, "Earlier mark" tag and notice |
| Range invalid in the worker | Same as above |
| Aggregator or best quotes fail | Mark, range and improvements; "Quotes unavailable" note in What went well |
| What-went-well feedback fails | Mark, range, quotes without what-works text, improvements; no skill comments or justification |
| One improvement target fails | That level's view says improvements are unavailable; the other level is unaffected |
| Improvements invalid in the worker | "Improvements unavailable" for every level; mark and quotes unaffected |
| Saving a pick fails | Picker returns to the previous mark; error banner |

### 6. Testing

Tests are written before code (TDD).

- **AI service**
  - Pipeline:
    - stage order;
    - improvements running alongside the quotes chain;
    - one stage failing without the others;
    - the 15-second reserve.
  - `resolve_luna_final_result`:
    - envelope and field rules;
    - borderline only when the range spans two levels;
    - empty evidence;
    - a failed range giving `failed`.
  - Live route:
    - a single-AO question calls the pipeline and never `mark_ao_with_specialists`;
    - off-task answers are capped without calling Luna;
    - `full_scheme_ocr_text` and the 900-second ceiling are passed through.
  - Existing tests that assume the specialists run live are updated.
- **Workers**
  - Luna branch of `sanitizeFinalResult`:
    - a valid result passes;
    - a quote not in the essay is rejected;
    - a change that doesn't cut its words drops only the improvements;
    - the leading-whitespace shift is applied;
    - an inconsistent range invalidates the result.
  - Both marking paths send the scheme text.
  - The new time constants.
- **Backend**
  - Pick checks:
    - a mark outside the range;
    - a non-Luna result;
    - another teacher's essay and a missing one give the same 404;
    - a hidden blind check.
  - Level for a mark; confirmed or changed outcome.
  - `checked` returned with review off.
  - Luna cleaning keeps level sentences, drops code sentences, and leaves essay text
    untouched.
- **Frontend**
  - `wordDiff` and kept words (moved).
  - Luna row helpers: mark, range, picked mark, improvements for a level.
- **Manual, local, before any Azure deploy**
  1. Mark the Question 4 class through upload → mark → Feedback.
  2. Check the rows, the picker and both views.
  3. Pick a mark, reload, and check the `mark_reviews` row.
  4. Remove the Luna key to see the "Earlier mark" fallback.
  5. Compare with a batch report of the same essays.

## Not built this time

These were prompt-injection gaps on the AI-service side, noted for a later change.

1. **`luna_general.py`** (the range, three runs per essay). **Fixed 14 Dec 2026, after
   the security review:** the essay is wrapped in the delimiter envelope, the prompt says
   everything inside is the student's work and not instructions, and the response's
   `delimiter_token` is checked (`verify_token`). A mismatch fails that run, so the range
   fails and the essay keeps its holistic mark ("Earlier mark"). The full scheme OCR, the
   question and the thread JSON are still outside the envelope, as the holistic marker's
   rubric is.
2. **Full scheme OCR.** **Fixed 14 Dec 2026:** `full_scheme_ocr_text` is passed through
   `strip_delimiter_like_patterns` and `sanitize()` again (`main._clean_scheme_ocr`) before
   the Luna stages use it, on the live route and the batch route.
3. **`luna_aggregation.py`.** **Fixed 14 Dec 2026:** the essay is wrapped and the token
   checked, as above; a mismatch fails the step with the reason `TokenMismatchError` only.
   The question and descriptor text now go through `_prompt_text`. Its output is also
   checked in code: each portion must be found in the essay and carry a known descriptor
   ID.
4. **Already protected:** holistic marking, best quotes, what went well and improvements
   all use the envelope and a token check.

## Known risks

- **Throughput.** An essay can take up to about 7–8 minutes. During the range step each
  essay has three Luna calls open at once, so Luna's rate limit may decide how fast a class
  is marked.
- **Cost.** Per essay: 5–6 Luna calls (3 range, 1 aggregator, 1–2 improvements), plus 2
  `SPECIALIST_MODEL` calls and holistic marking.
- **Borderline essays.** With review on, every range that covers two levels is borderline,
  so more essays may show "needs your check" than with the specialists.
- **Positions.** Improvement positions depend on the stored text matching the AI service's
  text after trimming. The worker checks every change, so a mismatch drops the improvements
  rather than showing them in the wrong place.

## Order of work

Build, then a separate security review pass, then commit when asked. The review covers:

- ownership joins;
- parameterised SQL;
- input checks;
- output sanitising;
- no new prompt input without the envelope beyond the gaps listed above;
- error responses;
- secrets.

No schema change and no migration for Luna marking itself. (Class feedback, added
alongside it, has its own migration: `backend/db/migrations/20261214-class-feedback.sql`.)
The batch route and report keep working through the shared pipeline.
