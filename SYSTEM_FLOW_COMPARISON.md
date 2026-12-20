# System flow: original Azure branch and joined integration

## Scope and how to read this

**Original** means commit `fabb1ec` on `Azure-Dev`, before the staged integration. **Joined** means the current working tree, including the later correction that preserves original student files in Blob storage and restores worker-only student-file validation. This is a source-code trace, not evidence that a deployed Azure environment has been migrated or tested end to end. The initial integration changes 95 tracked files relative to that commit. File paths below are relative to the repository root.

The shortest mental model is: **the Azure branch owns transport and durable job control; the joined code adds question confirmation, Luna marking, and teacher review around it.** Azure Service Bus carries identifiers. Azure SQL holds job state and results. Azure Blob holds uploaded files. The AI service performs OCR and marking. The browser reads status and feedback through the backend.

```mermaid
flowchart LR
    T[Teacher browser] --> F[React frontend]
    F -->|/api, cookie| B[Express backend]
    F -->|short lived SAS PUT| BL[(Azure Blob / Azurite)]
    B --> DB[(Azure SQL / local SQL Server)]
    B -->|publish IDs| SB[(Service Bus / emulator)]
    B -->|mark scheme queue consumer| SB
    SB -->|student-marking| W[Node marking worker]
    W --> DB
    W -->|read student original| BL
    B -->|read mark scheme original| BL
    B -->|mark scheme OCR| AI[FastAPI AI service]
    W -->|student OCR and marking| AI
    AI --> OCR[Datalab OCR]
    AI --> LLM[OpenAI]
    AI --> EX[(Exemplar SQLite store)]
```

The diagram shows logical flows, not a new broker between OCR and marking. Mark scheme queue consumption happens **inside the backend process** (`backend/src/server.js`, `backend/src/services/markSchemeConsumer.js`). Student queue consumption happens in the separate worker (`workers/server.js`, `workers/markingWorker.js`).

### The two paths at a glance

```mermaid
flowchart TD
  A[Original: choose class and scheme] --> B{New or previous scheme?}
  B -->|New| C[Browser PUTs original scheme to Blob]
  C --> D[Backend writes job and publishes mark-scheme-processing]
  D --> E[Backend consumer runs OCR and extraction]
  B -->|Previous| F[Backend clones saved scheme into a new lesson]
  E --> G{More than one question?}
  F --> G
  G -->|Yes| H[Teacher selects question index]
  G -->|No| I[Student upload page]
  H --> I
  I --> J[Browser PUTs original student file to Blob]
  J --> K[Backend writes marking job and publishes student-marking]
  K --> L[Worker claims SQL attempt, validates file, calls OCR]
  L --> M[AI holistic marking]
  M --> N[AI aggregation and final marking]
  N --> O[Worker persists OCR and result]
  O --> P[Teacher feedback]
```

```mermaid
flowchart TD
  A[Joined: choose class and scheme] --> B{New or previous scheme?}
  B -->|New| C[Declared file checks, then browser PUT to Blob]
  C --> D[Blob size check and mark-scheme-processing]
  D --> E[Backend consumer checks original bytes and OCRs an in-memory copy]
  B -->|Previous| F[Backend clones saved scheme into a new lesson]
  E --> G[Teacher confirms question index and wording]
  F --> G
  G --> H[Browser PUTs original student file to Blob]
  H --> I[Teacher presses Mark: backend checks ownership and Blob presence]
  I --> J[SQL marking job and student-marking]
  J --> K[Worker claims SQL attempt, validates original, calls OCR]
  K --> L[Holistic marking with confirmed question]
  L --> M{Single AO with level threads?}
  M -->|Yes| N[Luna pipeline for eligible single-AO questions]
  M -->|No| O[Aggregation and final marking fallback]
  N --> P[SQL result]
  O --> P
  P --> Q[Filtered teacher feedback]
  P --> R{Review feature enabled and question reviewable?}
  R -->|Yes| S[Blind checks and teacher review]
```

## 1. Shared foundations in both versions

1. **Identity and ingress.** React calls relative `/api` URLs. Vite proxies them locally; nginx does so in the deployed frontend. The backend checks the `aimira_token` HTTP-only JWT cookie, and lesson/class SQL queries join through `classes.teacher_id`. These pathways are in `frontend/src/services/api.js`, `frontend/vite.config.js`, `frontend/nginx.conf.template`, `backend/src/server.js`, `backend/src/middleware/authenticate.js`, and `backend/src/db/index.js`.
2. **Class and student setup.** A teacher signs up or logs in, creates a class, and adds students. `/classes` retains `authenticate` plus `inputSecurity`; class CRUD remains in `backend/src/routes/classes.js`. The joined work does not change this basic onboarding route.
3. **Direct uploads.** The browser requests a short-lived SAS URL and PUTs files directly to a Blob container. The backend owns SAS generation and ownership checks. Student files live under `student-work/<teacher>/<lesson>/<student>/<filename>`; mark schemes live in `mark-schemes/<teacher>/<job>/source`. Browser SAS URLs have `create` and `write` permissions for the specific Blob and expire after ten minutes. See `backend/src/services/blobService.js` and `backend/src/services/markSchemeBlobService.js`.
4. **Durable work.** The backend writes SQL job rows, publishes Service Bus messages, and exposes status reads. A queue message is a wake-up/transport signal; **SQL is the durable source of truth** for status, attempts, leases, deadlines, and recovery. The backend recovery loops republish eligible rows when a send, worker, or lock fails. See `backend/src/services/queueService.js`, `backend/src/services/studentMarkingRecovery.js`, `backend/src/services/markSchemeConsumer.js`, and both `*/SQL/index.js` files.
5. **Local and Azure credentials.** Local development uses SQL username/password, Azurite connection string, and the Service Bus emulator connection string. In Azure, backend and worker use their managed identities for SQL, Blob, and Service Bus. The joined work did not replace these transport choices. See `backend/src/config/index.js`, `backend/src/db/index.js`, `backend/src/services/queueService.js`, `workers/index.js`, `workers/SQL/index.js`, `workers/blob/index.js`.

## 2. One marking session in the original Azure branch

### 2.1 Choose a class and mark scheme

`frontend/src/pages/Home.jsx` loads the teacher's classes and previous lessons. The teacher chooses a class and either a new mark scheme or a previous lesson's scheme.

For a **new scheme**, the browser calls `POST /lessons/mark-scheme-jobs` with class ID, filename, and MIME type. The backend checks that the class belongs to the teacher, creates a `mark_scheme_jobs` row in `awaiting_upload`, and returns a SAS URL. The browser PUTs the original bytes to `mark-schemes`, then calls `POST /lessons/mark-scheme-jobs/:jobId/queue`. The backend records the Blob ETag and changes SQL status to `queued`, then publishes `jobId` to `mark-scheme-processing`. `Home` polls `GET /lessons/mark-scheme-jobs/:jobId` about every two seconds.

The backend's mark scheme consumer claims the SQL row, downloads the Blob **with the recorded ETag condition**, calls AI `/ocr`, and atomically creates a lesson plus `teacher_ocr` row. The AI service uses Datalab OCR, strips delimiter lookalikes from OCR text, sanitises and wraps it for the extraction prompt, extracts structured questions/descriptors with OpenAI, validates boundaries/content/mark totals, and produces the per-question thread extraction. Stored fields include `ocr_text`, `structured_scheme`, and `thread_extraction`. See `backend/src/routes/markSchemeJobs.js`, `backend/src/services/markSchemeConsumer.js`, `backend/src/services/markSchemeBlobService.js`, `ai-service/main.py` (`/ocr`), and `backend/src/db/index.js` (`createLesson`/`completeWithLesson`).

For a **previous scheme**, `POST /lessons/:sourceLessonId/reuse` reads the source `teacher_ocr` row after teacher-ownership checks and creates a **new lesson** with copied scheme/OCR/thread data. It does not copy students or results. There is no new OCR call and no mark scheme queue job. This route existed before integration.

### 2.2 Pick the question

Originally, `Home` navigated to `/select-question/:lessonId` **only when the stored scheme had multiple questions**. For a single-question scheme it went straight to `/student-marking/:lessonId`. On the picker, clicking a question wrote only `selected_question_index` to `teacher_ocr` through `PATCH /lessons/:id/select-question`. The worker later selected that question's structured scheme and corresponding thread extraction; if structured data was unusable, it fell back to OCR text. See the original versions with `git show fabb1ec:frontend/src/pages/Home.jsx` and `git show fabb1ec:frontend/src/pages/SelectQuestion.jsx`.

### 2.3 Upload and queue student work

On `/student-marking/:lessonId`, the browser requests `POST /lessons/:lessonId/students/:studentId/upload-url`, PUTs a file directly to the `student-work` Blob, and marks that row `uploaded` in the page. The original file remains in Blob. When the teacher presses the bulk Mark button, the frontend sends up to 200 selected IDs to `POST /lessons/:lessonId/mark-students`. The backend verifies the teacher owns the lesson and every student, confirms each has a Blob, creates durable `marking_jobs` rows, and publishes messages to `student-marking`. The single-student route follows the same SQL/job pathway. See `frontend/src/pages/StudentMarking.jsx`, `backend/src/routes/lessons.js`, `backend/src/services/queueService.js`.

### 2.4 Worker and AI pipeline

The worker receives a `student-marking` message, claims the SQL job with an attempt ID and lease, reads the selected scheme, fetches the **newest** Blob in the student's prefix, checks size/name/MIME/PDF pages and magic bytes, and prepares a sanitised **in-memory** image/PDF copy for OCR. The stored Blob stays original. It calls the AI service with the prepared file, selected scheme, and thread extraction.

With the default `MARKING_OCR_BATCH_SIZE=1`, one worker attempt calls AI `/mark-with-scheme-text`. The AI service OCRs the student work, sanitises/delimits OCR text, retrieves exemplars by question number if available, calls a holistic marker, then tries aggregation and a final marking call. If final marking completes, it supplies the displayed result; if it skips/fails, the UI can fall back to an earlier result. The `MARKING_OCR_BATCH_SIZE>1` experiment instead combines pages into PDF OCR batches (`/student-ocr-pdf-batch`) and calls `/mark-with-ocr-text` per student; the original AI scoring path after OCR was the same. See `workers/markingWorker.js`, `workers/security/*`, `workers/services/aiService.js`, `ai-service/main.py`, `frontend/src/utils/feedbackResult.js`.

The worker sanitises the AI response and transactionally writes `student_files`, `student_ocr`, `marking_results`, then completes `marking_jobs`. Re-marking replaces the current file/OCR/result rows. The frontend polls `/lessons/:lessonId/job-status` while jobs are active and restores completed state from result-presence checks. `/student-feedback/:lessonId` fetched the result rows and displayed the mark, feedback, and annotated OCR essay. See `workers/utils/sanitize.js`, `workers/SQL/index.js`, `backend/src/routes/lessons.js`, `frontend/src/pages/StudentFeedback.jsx`.

## 3. The joined flow: changes at each handoff

### 3.1 Mark scheme admission is stricter

The SAS-issuing route now checks the declared filename and MIME before returning a URL. After upload, the queue route checks Blob content length before publishing. The consumer checks downloaded bytes against declared MIME, validates PDF page count, and re-encodes/strips metadata **in memory** before sending the file to AI `/ocr`. A permanently rejected file fails the SQL job immediately with a useful error; transient failures still consume the existing attempt budget and recovery path. The original mark scheme Blob is not rewritten. See `backend/src/services/fileChecks.js`, `backend/src/routes/markSchemeJobs.js`, `backend/src/services/markSchemeConsumer.js`.

The OCR extraction stages, Service Bus queue name, ETag read, SQL lease/heartbeat, and lesson creation remain the Azure-branch design. The consumer remains in the backend process, not in `workers/`.

### 3.2 Every lesson now goes through question confirmation

After either new scheme OCR or previous-scheme reuse, `Home` always opens `/select-question/:lessonId`, including a single-question paper. The picker fetches the saved scheme through `GET /lessons/:id/questions`, auto-selects the only question when there is one, and pre-fills `question_text` when the extraction has it. The teacher can correct or paste the actual question wording (up to 2,000 characters). Confirming sends `selectedQuestionIndex` **and** `questionText`; the backend stores both in `teacher_ocr`. See `frontend/src/pages/Home.jsx`, `frontend/src/pages/SelectQuestion.jsx`, `backend/src/routes/lessons.js`, `backend/src/db/index.js`.

That new `confirmed_question_text` column is required by both backend and worker reads. It is added by `backend/db/migrations/20261107-specialist-review.sql`. Old lessons retain `NULL`; the worker passes an empty string and AI falls back to the selected scheme description. The picker still asks for text before a new session proceeds. If `GET /questions` fails, the current picker redirects to Home, so a missing column can look like a navigation failure. The local runner `npm run db:migrate:specialist-review` applies the migration only to local SQL; Azure needs the SQL file applied separately.

### 3.3 Student uploads retain the original worker validation boundary

The browser PUTs the **original file** directly to the same `student-work` Blob path with the same SAS permissions. A successful PUT marks it `uploaded` in the browser. When the teacher presses Mark, `POST /mark-students` (or the single-student `/mark-student` route) verifies teacher/student ownership and checks that a Blob exists. It does **not** download or process the file. The worker downloads the newest student Blob and validates the original bytes, filename, declared/content MIME, PDF page count, and processability before OCR. It prepares only an in-memory copy and leaves the stored original unchanged. See `frontend/src/services/api.js`, `frontend/src/pages/StudentMarking.jsx`, `backend/src/routes/lessons.js`, `workers/security/*`.

This joined behavior differs from the first merge draft, which wrote a cleaned replacement Blob and trusted `metadatastripped=1` metadata. That draft was removed after review. The later `upload-complete` and Mark-time backend byte checks were removed because they duplicated the worker's validation and could disagree with it. The current code has no cleaned-marker trust or student-Blob rewrite path.

### 3.4 The queue and SQL attempt controller remain the same

`student-marking` still carries a job ID plus authorised teacher/lesson/student IDs. The backend creates SQL rows before publishing. The worker claims jobs under global SQL slot limits and fences every update by attempt ID. Heartbeats extend leases; deadlines bound the work; the backend recovery scanner detects expired attempts and republishes eligible rows. The queue is deliberately a transport layer, while SQL decides which attempt owns the job. Existing queue code/config and worker limits were not changed by the integration. See `backend/servicebus/config.json`, `backend/src/services/queueService.js`, `backend/src/services/studentMarkingRecovery.js`, `workers/config/markingProcessing.js`, `workers/markingWorker.js`, `workers/SQL/index.js`.

The local Service Bus emulator lists `student-marking`, `student-ocr-retry`, `mark-scheme-processing`, and `student-paper`. `student-ocr-retry` is used only by the local batch/OCR retry mode. No current sender or receiver references `student-paper`. **There is still no dedicated durable queue between student OCR and the marking model.** In the batch path, OCR and the downstream model are stages of the same worker-owned SQL attempt; `MARKING_MODEL_CONCURRENCY` is an in-process semaphore, not Azure Service Bus backpressure.

### 3.5 The AI now receives a confirmed question and chooses a marking engine

Both worker paths pass the saved question wording to the AI service: multipart `question_text` on `/mark-with-scheme-text` and `/mark-with-ocr-text`. AI strips delimiter lookalikes and sanitises it before including it in prompts. The **holistic marker still runs first** and can flag a question mismatch. Exemplar retrieval now matches a fingerprint of the selected scheme's descriptor IDs/text, not just a question number; examples from a different scheme are not reused. See `workers/services/aiService.js`, `ai-service/main.py`, `ai-service/rag_service.py`.

After holistic marking, AI examines the selected question's `thread_extraction`:

| Question shape | Joined scoring route | Result |
| --- | --- | --- |
| Any eligible single-AO question, level-based threads with supported descriptor IDs, including AO4 | Luna pipeline (`specialists/luna_pipeline.py`, `specialists/luna_result.py`) | Holistic result retained; Luna range and feedback stored in `final_result`. Without `LUNA_GENERAL_API_KEY`, or if the range fails, the holistic mark is shown with the "Earlier mark" notice |
| Multiple AOs, point-based question, missing threads/band marks, malformed descriptor IDs | Original aggregation plus final marking | Uses the Azure-branch path with added evidence checks and the confirmed question |

Eligibility and routing live in `ai-service/specialists/orchestrate.py` and `ai-service/main.py`. Live marking sends eligible single-AO questions to the Luna pipeline (`ai-service/specialists/luna_pipeline.py`, `ai-service/specialists/luna_result.py`). Answers the holistic marker judges off-task keep the holistic mark capped at Level 1 (`specialists/relevance.py`), and the Luna pipeline is not run. The specialist engine is kept but no longer called live. That includes its `SPECIALIST_COMBINE` setting and the calibrated option (which applies only to a matching scheme fingerprint in `calibrations.json`); the older AO4 `current` engine remains available only to the experiment script when explicitly selected. The shipped calibration file contains one AO4 scheme, so calibrated behavior is not a general guarantee for new schemes.

Luna marking runs in stages. Three Luna runs mark the whole essay at once, with no quotes. The range is worked out in code: one mark above the median of the three lenient marks (`LENIENCY_SHIFT`, for leniency), one mark either side, clipped to 0 and the maximum (`ai-service/specialists/luna_range.py`). Then, side by side, the Luna aggregator splits the essay into portions labelled with descriptors, the feedback model chooses best quotes and writes what went well, and whole-essay improvements are made for each band the range covers. `resolve_luna_final_result` reshapes this into the existing final-result envelope, with the mark at the middle of the range and a `luna` block holding the range, mark options, range justification, quote skills and improvements. See `ai-service/specialists/luna_pipeline.py`, `luna_aggregation.py`, `feedback.py`, `feedback_examples.py`, `luna_result.py`. The retained specialist engine, which is not called live, evaluated one marking thread at a time: step-by-step evidence per descriptor level, checked against the OCR text and then combined. See `ai-service/specialists/steps.py`, `quote_match.py`, `combine.py`, `resolve.py`.

When a question is not eligible for the Luna pipeline (several AOs, point-based, or unparseable descriptor IDs), the aggregation/final route remains. The joined final route adds evidence-based checks: it removes unsupported reference-thread credit from quotes with no quotation marks, flags an awarded band above its own evidence ceiling, and flags an unaddressed thread. These flag review; they do not silently change the mark. See `ai-service/final_marking/context.py`.

### 3.6 Parallel calls, limits, and cost

The worker retains its SQL attempt deadlines (15 minutes per attempt, `workers/config/markingProcessing.js`) and the default five global marking slots. Its optional batch mode keeps its own OCR concurrency and limits downstream model calls to `MARKING_MODEL_CONCURRENCY` (default 6) in that worker process. Within one essay, the Luna pipeline runs its three range calls at once, then the aggregator, best quotes and what went well chain beside the improvements. Every stage stops 15 seconds before the deadline; best quotes and what went well are each capped at 60 seconds. Calls share the AI-service thread pool (`OPENAI_MAX_PARALLEL`, default 18). A shared in-process OpenAI transport caps requests in flight (`OPENAI_MAX_IN_FLIGHT`, default 18) and paces calls when provider rate-limit headers show a low remaining budget. Retries are bounded by the marking deadline. These are **in-process gates**, not a new Service Bus queue or a cross-replica capacity guarantee. See `workers/config/markingProcessing.js`, `workers/markingWorker.js`, `ai-service/specialists/luna_pipeline.py`, `ai-service/openai_gate.py`, `ai-service/llm_service.py`.

The joined AI service also records per-essay OpenAI token use and Datalab page cost by stage. Unknown model prices are explicitly marked incomplete rather than guessed. This is observational data, not a billing control. See `ai-service/observability/cost_tracker.py`.

### 3.7 Result storage and teacher-facing feedback

The worker still writes holistic `student_grade`, `aggregation_result`, and `final_result` into SQL with the OCR text; the Luna result fits the existing `final_result` storage shape. The Luna result also carries an internal `engine` block, which the worker validates as before. The worker additionally validates the optional `luna` block (`workers/utils/sanitizeLuna.js`, called from `sanitizeFinalResult.js`). Invalid optional `luna` data is dropped without invalidating the mark. See `workers/utils/sanitizeFinalResult.js`, `workers/utils/sanitize.js`, `workers/SQL/index.js`.

`GET /lessons/:lessonId/results` still reads only the teacher's lesson. Now it runs `teacherFacingResult`/`teacherFacingEnvelope` before responding. This removes descriptor IDs from evidence, calibration mode, scheme key, fine score, runs-per-thread, and raw failed model output; it also cleans internal wording from teacher-facing text. The response **still contains** a limited `engine` block with overall level/mark, borderline fields, and plain-English thread labels/reasons. The normal feedback UI does not render those thread details, but API clients can read them. `frontend/src/utils/feedbackResult.js` selects a complete final result first; if unavailable, it falls back to the complete aggregation result for evidence and then the holistic grade for the displayed mark. Feedback now shows wrong-question warnings, teacher-review prompts, and a teacher's checked level/mark where available. Evidence highlighting is shared between Feedback and Review. See `backend/src/services/teacherFacing.js`, `frontend/src/pages/StudentFeedback.jsx`, `frontend/src/components/ResultCard.jsx`, `frontend/src/utils/evidenceSegments.js`.

### 3.8 Teacher review is a new optional branch after marking

Review is **off by default**. It is enabled only when the backend has `TEACHER_REVIEW_ENABLED=true`. When off, `/lessons/:lessonId/review...` returns 404 and the feedback page does not offer the review entry. When on, the backend checks that the lesson belongs to the teacher and that its selected question has one level-based AO with usable bands. The browser routes `/review/:lessonId` and `/review/:lessonId/:studentId` then become available. See `backend/src/config/index.js`, `backend/src/routes/review.js`, `frontend/src/App.jsx`.

The list orders attention toward wrong-question, borderline, and other review-required essays. A blind sample is chosen once per lesson on the first review/results request with enough marked essays: zero picks below five, two picks if there are five to nine, three picks if there are ten or more. **The sample does not grow later**: if it is first chosen at seven essays, it stays at two even after the class reaches ten. A blind-picked essay's suggested mark is hidden by the **backend** until the teacher saves their own level; it is also withheld from the normal `/results` response. The review page shows OCR essay text, evidence highlights, suggested overall mark and plain-English skill reasons for non-blind items, a warning when the answer may be for another question, and a form to confirm/change level or choose a mark within that level's range. See `backend/src/services/reviewService.js`, `backend/src/routes/lessons.js`, `frontend/src/pages/ReviewClass.jsx`, `frontend/src/pages/ReviewEssay.jsx`.

Saving a review stores the teacher's level/optional mark, reason codes, time spent, and an internal snapshot of the engine's original result. A blind review becomes immutable once saved. Normal reviews can be changed. The record goes to new `mark_reviews`; blind selections go to `review_blind_picks`. The migration also adds `teacher_ocr.confirmed_question_text`. Review data is teacher-scoped in SQL and internal calibration fields are not returned to the browser. See `backend/db/migrations/20261107-specialist-review.sql`, `backend/src/db/index.js`, `backend/src/routes/review.js`.

## 4. State machines and failure behavior

| Work item | SQL states | Who advances it | What the browser sees |
| --- | --- | --- | --- |
| Mark scheme | `awaiting_upload` → `queued` → `processing` → `ocr` → `complete` or `failed` | Backend HTTP route and in-process mark scheme consumer | Home polls the mark scheme job; completion opens question picker in joined flow |
| Student marking | `queued` → `processing` → `marking` → `complete` or `failed` | Backend creates/publishes; separate worker claims, OCRs, marks, persists | StudentMarking polls job status; Feedback reads persisted result |
| Teacher review | No queue; result is already complete | Teacher action through backend PUT and SQL transaction | Review list/essay and checked mark on Feedback |

Transport `MaxDeliveryCount` is separate from SQL's business attempt counters. The mark scheme and student marking paths each allow three SQL attempts. The mark scheme path has a three-minute attempt timeout, 30-second heartbeat, and a ten-OCR-starts-per-minute admission limit. Student attempts (both the original and the post-OCR queue) have a fifteen-minute timeout and 30-second heartbeat, and optional batch attempts use a fifteen-minute batch timeout; a post-OCR message may also wait up to five minutes for a free per-teacher slot before its attempt starts. Both recovery scans run every 15 seconds. These are code constants and SQL policies, not claims about current Azure resource settings. See `backend/src/config/markSchemeProcessing.js`, `backend/src/config/studentMarkingProcessing.js`, `workers/config/markingProcessing.js`, and the queue/worker files.

If a mark scheme's bytes are invalid, the joined consumer records a final failure immediately; if the AI/network fails, the existing retries/recovery rules apply. If a student's Blob is missing at Mark time, no marking job is created. If the worker rejects a student's file, the SQL job fails without model marking and the original Blob remains in storage. If AI final scoring is skipped or fails, the holistic mark can still be shown, and the UI labels final marking unavailable. A complete Luna result is stored and displayed through the same `final_result` contract as the earlier final stage.

## 5. What changed, what did not, and what still needs work

| Area | Original Azure branch | Joined working tree |
| --- | --- | --- |
| Auth, class ownership, ingress, Blob/Service Bus/SQL identity | Existing controls | Same foundation; new review routes use authentication and teacher-scoped SQL |
| Mark scheme queue and worker startup | Existing `mark-scheme-processing` consumer in backend | Preserved; extra file admission checks, immediate invalid-file failure |
| Previous scheme | Clone OCR/scheme into new lesson; picker only for multi-question schemes | Same clone; always opens picker and confirms question wording |
| Student Blob | Original browser PUT; backend checks existence; worker validates before OCR | Same boundary; no backend student-byte validation or Blob rewrite |
| Student queue, SQL attempts, recovery | Existing durable `student-marking` mechanism | Unchanged queue definitions and recovery mechanics |
| AI scoring | Holistic → aggregation → final | Holistic → Luna pipeline for eligible single-AO questions **or** original aggregation/final fallback |
| Example selection | Question number | Selected-scheme fingerprint |
| Feedback | Full mark/annotations from persisted result | Teacher-facing filtered result, warnings, review/checked-mark additions |
| Teacher review | None | Optional feature flag, blind checks, review tables/routes/pages |
| OCR-to-model backpressure queue | Not present | Still not present; only in-process model limits |

### Operational prerequisites and limitations

- **Migration.** Run `backend/db/migrations/20261107-specialist-review.sql` against each database that runs this backend/worker code. The local npm runner is intentionally restricted to local SQL. A missing `confirmed_question_text` column breaks question reads and worker scheme reads even while review is disabled.
- **Feature flag.** Teacher review requires `TEACHER_REVIEW_ENABLED=true` on the backend. It is `false` by default. Marking and feedback still run when it is off.
- **Conditional Luna route.** A single AO and usable level descriptors are required. A point question or multi-AO paper remains on the earlier route. AO4 takes the same Luna route. The specialist engine and its calibration are no longer called live.
- **Capacity.** Luna marking makes one essay more expensive in calls and time than the previous final stage: holistic marking, three range runs, the aggregator, up to two improvement calls on the Luna model, and two calls on `SPECIALIST_MODEL` (best quotes and what went well). The OpenAI gate and worker semaphore are process-local. The planned durable queue between OCR and the marking model remains a separate implementation step.
- **File mutability.** A student SAS can still overwrite its designated Blob until expiry. The worker validates the file it actually downloads. Mark scheme consumption uses an ETag condition; student marking currently picks the newest Blob under that student path.
- **Previous-scheme picker.** The joined picker redirects Home on *any* `GET /questions` error. If that flow seems to do nothing, inspect the `POST /reuse` response, `GET /questions` response, and backend SQL error. Missing migration is one cause; a missing source OCR row is another.
- **Scope of this assessment.** This report traces code in the current working tree and compares it with `fabb1ec`. It does not assert that Azure SQL migration, feature flags, Blob permissions, live Service Bus queues, AI credentials, or end-to-end load behavior match the source. The original sibling checkout was not used as the baseline; the baseline is your own Azure-Dev commit immediately before integration.

## 6. Practical tracing checklist for one essay

1. In `Home.jsx`, note the class ID and whether the scheme is new or reused. For new schemes, follow `mark_scheme_jobs.job_id` through upload, queue, OCR, and `lesson_id`; for reuse, follow source lesson ID to newly created lesson ID.
2. In `SelectQuestion.jsx`, note `selectedQuestionIndex` and `questionText`; verify `teacher_ocr` holds both for the new lesson.
3. In `StudentMarking.jsx`, note student ID and Blob filename. A successful PUT marks it uploaded locally. The bulk `mark-students` request checks ownership and Blob presence, then creates a `marking_jobs.job_id` for each selected student.
4. In `workers/markingWorker.js`, follow the same job ID, attempt ID, selected scheme, `confirmed_question_text`, Blob bytes, and AI endpoint. Determine whether `MARKING_OCR_BATCH_SIZE` selected single or batch mode.
5. In `ai-service/main.py`, determine whether `general_engine_ao()` returned an eligible AO. That decides Luna versus aggregation/final. Inspect `final_result.status`, `teacher_review_required`, `question_mismatch`, and cost summary.
6. In `workers/SQL/index.js`, verify the result and completed job were committed. In `/results`, note whether teacher-facing filtering and any blind holdback apply. Then inspect Feedback and, if enabled, the Review route and saved review.
