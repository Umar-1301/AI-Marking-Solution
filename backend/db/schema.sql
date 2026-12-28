/* ============================================================================
   Klassio — Azure SQL (T-SQL) schema
   ----------------------------------------------------------------------------
   Apply ONCE, as the Entra admin of the SQL server, using a tool that
   understands GO batch separators (Azure Data Studio, sqlcmd -G, or the portal
   Query editor). The runtime app connects with its managed identity and
   read/write only — it NEVER runs this DDL.

   Azure SQL implementation notes:
     - INTEGER GENERATED ALWAYS AS IDENTITY   ->  INT IDENTITY(1,1)
     - TEXT                                   ->  NVARCHAR(n) / NVARCHAR(MAX)
     - CREATE TABLE IF NOT EXISTS             ->  IF OBJECT_ID(...) IS NULL
     - to_char(now() AT TIME ZONE 'UTC', ...) default  ->
         CONVERT(VARCHAR(19), SYSUTCDATETIME(), 120)  — the SAME
         'YYYY-MM-DD HH:MM:SS' UTC text the frontend already expects.
     - Read-only reference data is protected by INSTEAD OF triggers that THROW
   Idempotent: safe to re-run (tables guarded by IF NOT EXISTS, seed by a count
   check, triggers by CREATE OR ALTER).
   ============================================================================ */

/* ---- Reference table: year_groups (explicit ids 7-11, read-only) ---------- */
IF OBJECT_ID(N'dbo.year_groups', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.year_groups (
        id    INT          NOT NULL PRIMARY KEY,   -- explicit ids, no IDENTITY
        label NVARCHAR(50) NOT NULL UNIQUE
    );
END;
GO

-- Seed BEFORE the read-only triggers exist (they would otherwise block it).
IF NOT EXISTS (SELECT 1 FROM dbo.year_groups)
BEGIN
    INSERT INTO dbo.year_groups (id, label) VALUES
        (7,  N'Year 7'),
        (8,  N'Year 8'),
        (9,  N'Year 9'),
        (10, N'Year 10'),
        (11, N'Year 11');
END;
GO

-- Read-only guards: block every write to year_groups (INSTEAD OF ... THROW).
CREATE OR ALTER TRIGGER dbo.year_groups_no_insert
    ON dbo.year_groups INSTEAD OF INSERT
AS
    THROW 50000, 'year_groups is a read-only reference table', 1;
GO
CREATE OR ALTER TRIGGER dbo.year_groups_no_update
    ON dbo.year_groups INSTEAD OF UPDATE
AS
    THROW 50000, 'year_groups is a read-only reference table', 1;
GO
CREATE OR ALTER TRIGGER dbo.year_groups_no_delete
    ON dbo.year_groups INSTEAD OF DELETE
AS
    THROW 50000, 'year_groups is a read-only reference table', 1;
GO

/* ---- Teachers ------------------------------------------------------------- */
-- email_hash: HMAC-SHA256 hex (64 chars). password_hash: bcrypt (60 chars).
IF OBJECT_ID(N'dbo.teachers', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.teachers (
        id            INT           IDENTITY(1,1) PRIMARY KEY,
        name          NVARCHAR(100) NOT NULL,
        email_hash    NVARCHAR(64)  NOT NULL UNIQUE,
        password_hash NVARCHAR(100) NOT NULL,
        created_at    NVARCHAR(30)  NOT NULL
            CONSTRAINT DF_teachers_created_at DEFAULT (CONVERT(VARCHAR(19), SYSUTCDATETIME(), 120))
    );
END;
GO

-- Sign-in with Microsoft Entra External ID: entra_oid is the teacher's Entra
-- account id (the token's oid), set when their first Entra sign-in creates
-- them (backend/src/db/index.js teacherDb.resolveEntraTeacher). An Entra
-- teacher has no password here, so password_hash is NULL for them; teachers
-- on the old password sign-in keep theirs.
IF COL_LENGTH(N'dbo.teachers', N'entra_oid') IS NULL
    ALTER TABLE dbo.teachers ADD entra_oid NVARCHAR(36) NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'UX_teachers_entra_oid'
               AND object_id = OBJECT_ID(N'dbo.teachers'))
    CREATE UNIQUE INDEX UX_teachers_entra_oid ON dbo.teachers (entra_oid) WHERE entra_oid IS NOT NULL;
GO
IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.teachers')
           AND name = N'password_hash' AND is_nullable = 0)
    ALTER TABLE dbo.teachers ALTER COLUMN password_hash NVARCHAR(100) NULL;
GO

/* ---- Classes & students --------------------------------------------------- */
IF OBJECT_ID(N'dbo.classes', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.classes (
        id            INT           IDENTITY(1,1) PRIMARY KEY,
        class_name    NVARCHAR(100) NOT NULL,
        year_group_id INT           NOT NULL REFERENCES dbo.year_groups(id),
        teacher_id    INT           NOT NULL REFERENCES dbo.teachers(id)
    );
END;
GO

IF OBJECT_ID(N'dbo.students', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.students (
        id           INT           IDENTITY(1,1) PRIMARY KEY,
        student_name NVARCHAR(100) NOT NULL,
        class_id     INT           NOT NULL REFERENCES dbo.classes(id)
    );
END;
GO

/* ---- Lessons -------------------------------------------------------------- */
IF OBJECT_ID(N'dbo.lessons', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.lessons (
        id                    INT           IDENTITY(1,1) PRIMARY KEY,
        lesson_title          NVARCHAR(255) NOT NULL,
        class_id              INT           NOT NULL REFERENCES dbo.classes(id),
        mark_scheme_file_name NVARCHAR(255) NOT NULL,
        mark_scheme_mime_type NVARCHAR(100) NOT NULL,
        mark_scheme_ocr       INT           NULL,
        class_feedback_hash   NVARCHAR(64)  NULL,
        class_feedback_text   NVARCHAR(MAX) NULL,
        class_feedback_at     DATETIME2(3)  NULL,
        class_feedback_status NVARCHAR(16)  NULL,
        class_feedback_pending_hash NVARCHAR(64) NULL,
        class_feedback_status_at DATETIME2(3) NULL,
        created_at            NVARCHAR(30)  NOT NULL
            CONSTRAINT DF_lessons_created_at DEFAULT (CONVERT(VARCHAR(19), SYSUTCDATETIME(), 120))
    );
END;
GO

IF COL_LENGTH(N'dbo.lessons', N'class_feedback_hash') IS NULL
    ALTER TABLE dbo.lessons ADD class_feedback_hash NVARCHAR(64) NULL;
GO
-- class_feedback_text holds up to three class points as JSON
-- (services/classFeedback.js); it was NVARCHAR(350) when it held one sentence.
IF COL_LENGTH(N'dbo.lessons', N'class_feedback_text') IS NULL
    ALTER TABLE dbo.lessons ADD class_feedback_text NVARCHAR(MAX) NULL;
GO
IF COL_LENGTH(N'dbo.lessons', N'class_feedback_text') <> -1
    ALTER TABLE dbo.lessons ALTER COLUMN class_feedback_text NVARCHAR(MAX) NULL;
GO
IF COL_LENGTH(N'dbo.lessons', N'class_feedback_at') IS NULL
    ALTER TABLE dbo.lessons ADD class_feedback_at DATETIME2(3) NULL;
GO
-- A class feedback generation in progress or failed, for the marks it was for
-- (lessonDb.claimClassFeedback). See migrations/20261214-class-feedback.sql.
IF COL_LENGTH(N'dbo.lessons', N'class_feedback_status') IS NULL
    ALTER TABLE dbo.lessons ADD class_feedback_status NVARCHAR(16) NULL;
GO
IF COL_LENGTH(N'dbo.lessons', N'class_feedback_pending_hash') IS NULL
    ALTER TABLE dbo.lessons ADD class_feedback_pending_hash NVARCHAR(64) NULL;
GO
IF COL_LENGTH(N'dbo.lessons', N'class_feedback_status_at') IS NULL
    ALTER TABLE dbo.lessons ADD class_feedback_status_at DATETIME2(3) NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_lessons_class_feedback_status')
    ALTER TABLE dbo.lessons ADD CONSTRAINT CK_lessons_class_feedback_status
        CHECK (class_feedback_status IS NULL OR class_feedback_status IN (N'generating', N'failed'));
GO

IF COL_LENGTH('dbo.lessons', 'session_submitted_at') IS NULL
    ALTER TABLE dbo.lessons ADD session_submitted_at DATETIME2(3) NULL;
GO

IF OBJECT_ID(N'dbo.lesson_uploads', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.lesson_uploads (
        lesson_id INT NOT NULL REFERENCES dbo.lessons(id),
        student_id INT NOT NULL REFERENCES dbo.students(id),
        blob_name NVARCHAR(300) NOT NULL,
        file_name NVARCHAR(255) NOT NULL,
        mime_type NVARCHAR(100) NOT NULL,
        size_bytes INT NOT NULL,
        page_count INT NOT NULL,
        uploaded_at DATETIME2(3) NOT NULL CONSTRAINT DF_lesson_uploads_uploaded_at DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_lesson_uploads PRIMARY KEY (lesson_id, student_id)
    );
END;
GO

/* ---- File & OCR tables ---------------------------------------------------- */
IF OBJECT_ID(N'dbo.student_files', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.student_files (
        id          INT           IDENTITY(1,1) PRIMARY KEY,
        student_id  INT           NOT NULL REFERENCES dbo.students(id),
        lesson_id   INT           NOT NULL REFERENCES dbo.lessons(id),
        file_name   NVARCHAR(255) NOT NULL,
        mime_type   NVARCHAR(100) NOT NULL,
        uploaded_at NVARCHAR(30)  NOT NULL
            CONSTRAINT DF_student_files_uploaded_at DEFAULT (CONVERT(VARCHAR(19), SYSUTCDATETIME(), 120))
    );
END;
GO

IF OBJECT_ID(N'dbo.student_ocr', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.student_ocr (
        id       INT           IDENTITY(1,1) PRIMARY KEY,
        file_id  INT           NOT NULL UNIQUE REFERENCES dbo.student_files(id),
        ocr_text NVARCHAR(MAX) NOT NULL,
        ocr_at   NVARCHAR(30)  NOT NULL
            CONSTRAINT DF_student_ocr_ocr_at DEFAULT (CONVERT(VARCHAR(19), SYSUTCDATETIME(), 120))
    );
END;
GO

/* ---- Lesson OCR & marking ------------------------------------------------- */
IF OBJECT_ID(N'dbo.teacher_ocr', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.teacher_ocr (
        id         INT           IDENTITY(1,1) PRIMARY KEY,
        lesson_id  INT           NOT NULL REFERENCES dbo.lessons(id),
        ocr_text   NVARCHAR(MAX) NOT NULL,
        created_at NVARCHAR(30)  NOT NULL
            CONSTRAINT DF_teacher_ocr_created_at DEFAULT (CONVERT(VARCHAR(19), SYSUTCDATETIME(), 120))
    );
END;
GO

-- Added later: holds the LLM-extracted {paper_type, questions[]} JSON produced
-- once per mark scheme upload, so per-student marking calls can reuse it
-- instead of re-extracting. ALTER, not part of CREATE TABLE above, because
-- IF OBJECT_ID(...) IS NULL only guards table creation — it has no effect on
-- a table that already exists live, so this needs its own guard.
IF COL_LENGTH('dbo.teacher_ocr', 'structured_scheme') IS NULL
BEGIN
    ALTER TABLE dbo.teacher_ocr
        ADD structured_scheme NVARCHAR(MAX) NOT NULL
            CONSTRAINT DF_teacher_ocr_structured_scheme DEFAULT N'';
END;
GO

-- Stores the descriptor-thread structure produced after mark-scheme
-- extraction. It is retained separately from structured_scheme so later
-- paragraph-level analysis can reuse it without re-running enrichment.
IF COL_LENGTH('dbo.teacher_ocr', 'thread_extraction') IS NULL
BEGIN
    ALTER TABLE dbo.teacher_ocr
        ADD thread_extraction NVARCHAR(MAX) NOT NULL
            CONSTRAINT DF_teacher_ocr_thread_extraction DEFAULT N'';
END;
GO

-- Added later: which question (index into structured_scheme's questions[])
-- the teacher picked, for multi-question papers. NULL until they choose —
-- single-question papers never need this set at all.
IF COL_LENGTH('dbo.teacher_ocr', 'selected_question_index') IS NULL
BEGIN
    ALTER TABLE dbo.teacher_ocr
        ADD selected_question_index INT NULL;
END;
GO

-- Added later: the question wording the teacher confirmed for the selected
-- question. Essay questions are often printed only on the question paper,
-- not the mark scheme, so extraction can't be relied on to find them; the
-- teacher confirms (or pastes) it before marking. NULL on lessons created
-- before this existed -- marking falls back to the scheme's short summary.
IF COL_LENGTH('dbo.teacher_ocr', 'confirmed_question_text') IS NULL
BEGIN
    ALTER TABLE dbo.teacher_ocr
        ADD confirmed_question_text NVARCHAR(2000) NULL;
END;
GO

/* ---- Asynchronous marking jobs ------------------------------------------ */
-- One job per new mark scheme. The lesson is created only after OCR succeeds,
-- so class_id and teacher_id identify the upload until lesson_id is available.
IF OBJECT_ID(N'dbo.mark_scheme_jobs', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.mark_scheme_jobs (
        job_id        UNIQUEIDENTIFIER NOT NULL
            CONSTRAINT DF_mark_scheme_jobs_job_id DEFAULT (NEWID()),
        teacher_id    INT              NOT NULL REFERENCES dbo.teachers(id),
        class_id      INT              NOT NULL REFERENCES dbo.classes(id),
        blob_name     NVARCHAR(512)    NULL,
        blob_etag     NVARCHAR(128)    NULL,
        file_name     NVARCHAR(255)    NOT NULL,
        mime_type     NVARCHAR(100)    NOT NULL,
        lesson_id     INT              NULL REFERENCES dbo.lessons(id),
        status        NVARCHAR(20)     NOT NULL
            CONSTRAINT DF_mark_scheme_jobs_status DEFAULT N'awaiting_upload',
        has_multiple_questions BIT     NULL,
        error_message NVARCHAR(500)   NULL,
        created_at    DATETIME2(3)     NOT NULL
            CONSTRAINT DF_mark_scheme_jobs_created_at DEFAULT (SYSUTCDATETIME()),
        queued_at     DATETIME2(3)     NULL,
        processing_at DATETIME2(3)     NULL,
        ocr_at        DATETIME2(3)     NULL,
        completed_at  DATETIME2(3)     NULL,
        owner_id      NVARCHAR(128)    NULL,
        attempt_id    UNIQUEIDENTIFIER NULL,
        attempt_count INT              NOT NULL
            CONSTRAINT DF_mark_scheme_jobs_attempt_count DEFAULT (0),
        heartbeat_at  DATETIME2(3)     NULL,
        lease_expires_at DATETIME2(3)  NULL,
        attempt_deadline_at DATETIME2(3) NULL,
        recovery_due_at DATETIME2(3)   NULL,
        recovery_enqueued_at DATETIME2(3) NULL,
        updated_at    DATETIME2(3)     NOT NULL
            CONSTRAINT DF_mark_scheme_jobs_updated_at DEFAULT (SYSUTCDATETIME()),
        CONSTRAINT PK_mark_scheme_jobs PRIMARY KEY (job_id),
        CONSTRAINT CK_mark_scheme_jobs_status CHECK (
            status IN (N'awaiting_upload', N'queued', N'processing', N'ocr', N'complete', N'failed')
        )
    );
END;
GO

IF COL_LENGTH('dbo.mark_scheme_jobs', 'ocr_at') IS NULL
BEGIN
    ALTER TABLE dbo.mark_scheme_jobs ADD ocr_at DATETIME2(3) NULL;
END;
GO

IF COL_LENGTH('dbo.mark_scheme_jobs', 'owner_id') IS NULL
    ALTER TABLE dbo.mark_scheme_jobs ADD owner_id NVARCHAR(128) NULL;
GO
IF COL_LENGTH('dbo.mark_scheme_jobs', 'attempt_id') IS NULL
    ALTER TABLE dbo.mark_scheme_jobs ADD attempt_id UNIQUEIDENTIFIER NULL;
GO
IF COL_LENGTH('dbo.mark_scheme_jobs', 'attempt_count') IS NULL
    ALTER TABLE dbo.mark_scheme_jobs ADD attempt_count INT NOT NULL
        CONSTRAINT DF_mark_scheme_jobs_attempt_count DEFAULT (0);
GO
IF COL_LENGTH('dbo.mark_scheme_jobs', 'heartbeat_at') IS NULL
    ALTER TABLE dbo.mark_scheme_jobs ADD heartbeat_at DATETIME2(3) NULL;
GO
IF COL_LENGTH('dbo.mark_scheme_jobs', 'lease_expires_at') IS NULL
    ALTER TABLE dbo.mark_scheme_jobs ADD lease_expires_at DATETIME2(3) NULL;
GO
IF COL_LENGTH('dbo.mark_scheme_jobs', 'attempt_deadline_at') IS NULL
    ALTER TABLE dbo.mark_scheme_jobs ADD attempt_deadline_at DATETIME2(3) NULL;
GO
IF COL_LENGTH('dbo.mark_scheme_jobs', 'recovery_due_at') IS NULL
    ALTER TABLE dbo.mark_scheme_jobs ADD recovery_due_at DATETIME2(3) NULL;
GO
IF COL_LENGTH('dbo.mark_scheme_jobs', 'recovery_enqueued_at') IS NULL
    ALTER TABLE dbo.mark_scheme_jobs ADD recovery_enqueued_at DATETIME2(3) NULL;
GO

-- Give attempts started by the previous application version time to finish
-- during rollout. The recovery scan will reclaim them after this grace period
-- if they have no heartbeat from a new worker.
UPDATE dbo.mark_scheme_jobs
SET lease_expires_at = DATEADD(SECOND, 180, SYSUTCDATETIME())
WHERE status IN (N'processing', N'ocr') AND lease_expires_at IS NULL;
GO

-- The table may have been created by an earlier local version of this flow.
-- Reapply the status constraint to include the OCR phase.
IF EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_mark_scheme_jobs_status')
BEGIN
    ALTER TABLE dbo.mark_scheme_jobs DROP CONSTRAINT CK_mark_scheme_jobs_status;
END;
ALTER TABLE dbo.mark_scheme_jobs ADD CONSTRAINT CK_mark_scheme_jobs_status CHECK (
    status IN (N'awaiting_upload', N'queued', N'processing', N'ocr', N'complete', N'failed')
);
GO

-- Admission timestamps enforce the OCR provider's 10-request rolling-minute
-- limit across every backend replica. Admission happens just before OCR.
IF OBJECT_ID(N'dbo.mark_scheme_ocr_admissions', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.mark_scheme_ocr_admissions (
        attempt_id UNIQUEIDENTIFIER NOT NULL PRIMARY KEY,
        started_at DATETIME2(3) NOT NULL DEFAULT (SYSUTCDATETIME())
    );
END;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes
               WHERE object_id = OBJECT_ID(N'dbo.mark_scheme_ocr_admissions')
                 AND name = N'IX_mark_scheme_ocr_admissions_started_at')
    CREATE INDEX IX_mark_scheme_ocr_admissions_started_at
        ON dbo.mark_scheme_ocr_admissions (started_at);
GO

-- One row represents one job to mark one student's work, with up to three
-- processing attempts. Service Bus
-- delivers the work, while this table is the durable application-level source
-- of truth used by the worker and the authenticated frontend status route.
IF OBJECT_ID(N'dbo.marking_jobs', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.marking_jobs (
        job_id        UNIQUEIDENTIFIER NOT NULL
            CONSTRAINT DF_marking_jobs_job_id DEFAULT (NEWID()),
        try_id        UNIQUEIDENTIFIER NULL,
        ocr_retry_pending BIT NOT NULL
            CONSTRAINT DF_marking_jobs_ocr_retry_pending DEFAULT (0),
        ocr_try_count INT NOT NULL
            CONSTRAINT DF_marking_jobs_ocr_try_count DEFAULT (0),
        teacher_id    INT              NOT NULL REFERENCES dbo.teachers(id),
        lesson_id     INT              NOT NULL REFERENCES dbo.lessons(id),
        student_id    INT              NOT NULL REFERENCES dbo.students(id),
        status        NVARCHAR(20)     NOT NULL,
        queued_at     DATETIME2(3)     NOT NULL
            CONSTRAINT DF_marking_jobs_queued_at DEFAULT (SYSUTCDATETIME()),
        processing_at DATETIME2(3)     NULL,
        marking_at    DATETIME2(3)     NULL,
        completed_at  DATETIME2(3)     NULL,
        updated_at    DATETIME2(3)     NOT NULL
            CONSTRAINT DF_marking_jobs_updated_at DEFAULT (SYSUTCDATETIME()),
        owner_id      NVARCHAR(128)    NULL,
        attempt_id    UNIQUEIDENTIFIER NULL,
        attempt_count INT              NOT NULL
            CONSTRAINT DF_marking_jobs_attempt_count DEFAULT (0),
        ocr_id        INT              NULL,
        marking_attempt_count INT      NOT NULL
            CONSTRAINT DF_marking_jobs_marking_attempt_count DEFAULT (0),
        marking_dlq_pending BIT        NOT NULL
            CONSTRAINT DF_marking_jobs_marking_dlq_pending DEFAULT (0),
        heartbeat_at  DATETIME2(3)     NULL,
        lease_expires_at DATETIME2(3) NULL,
        attempt_deadline_at DATETIME2(3) NULL,
        recovery_due_at DATETIME2(3) NULL,
        recovery_enqueued_at DATETIME2(3) NULL,
        error_message NVARCHAR(500) NULL,
        CONSTRAINT PK_marking_jobs PRIMARY KEY (job_id),
        CONSTRAINT CK_marking_jobs_status
            CHECK (status IN (N'queued', N'processing', N'marking_queued', N'marking', N'complete', N'failed'))
    );
END;
GO

IF COL_LENGTH('dbo.marking_jobs', 'owner_id') IS NULL
    ALTER TABLE dbo.marking_jobs ADD owner_id NVARCHAR(128) NULL;
GO
IF COL_LENGTH('dbo.marking_jobs', 'try_id') IS NULL
    ALTER TABLE dbo.marking_jobs ADD try_id UNIQUEIDENTIFIER NULL;
GO
IF COL_LENGTH('dbo.marking_jobs', 'ocr_retry_pending') IS NULL
    ALTER TABLE dbo.marking_jobs ADD ocr_retry_pending BIT NOT NULL
        CONSTRAINT DF_marking_jobs_ocr_retry_pending DEFAULT (0);
GO
IF COL_LENGTH('dbo.marking_jobs', 'ocr_try_count') IS NULL
    ALTER TABLE dbo.marking_jobs ADD ocr_try_count INT NOT NULL
        CONSTRAINT DF_marking_jobs_ocr_try_count DEFAULT (0);
GO
IF COL_LENGTH('dbo.marking_jobs', 'attempt_id') IS NULL
    ALTER TABLE dbo.marking_jobs ADD attempt_id UNIQUEIDENTIFIER NULL;
GO
IF COL_LENGTH('dbo.marking_jobs', 'attempt_count') IS NULL
    ALTER TABLE dbo.marking_jobs ADD attempt_count INT NOT NULL
        CONSTRAINT DF_marking_jobs_attempt_count DEFAULT (0);
GO
IF COL_LENGTH('dbo.marking_jobs', 'ocr_id') IS NULL
    ALTER TABLE dbo.marking_jobs ADD ocr_id INT NULL;
GO
IF COL_LENGTH('dbo.marking_jobs', 'marking_attempt_count') IS NULL
    ALTER TABLE dbo.marking_jobs ADD marking_attempt_count INT NOT NULL
        CONSTRAINT DF_marking_jobs_marking_attempt_count DEFAULT (0);
GO
IF COL_LENGTH('dbo.marking_jobs', 'marking_dlq_pending') IS NULL
    ALTER TABLE dbo.marking_jobs ADD marking_dlq_pending BIT NOT NULL
        CONSTRAINT DF_marking_jobs_marking_dlq_pending DEFAULT (0);
GO
IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys
               WHERE name = N'FK_marking_jobs_student_ocr'
                 AND parent_object_id = OBJECT_ID(N'dbo.marking_jobs'))
    ALTER TABLE dbo.marking_jobs ADD CONSTRAINT FK_marking_jobs_student_ocr
        FOREIGN KEY (ocr_id) REFERENCES dbo.student_ocr(id) ON DELETE SET NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes
               WHERE name = N'UX_marking_jobs_ocr_id'
                 AND object_id = OBJECT_ID(N'dbo.marking_jobs'))
    CREATE UNIQUE INDEX UX_marking_jobs_ocr_id
        ON dbo.marking_jobs (ocr_id) WHERE ocr_id IS NOT NULL;
GO
IF COL_LENGTH('dbo.marking_jobs', 'heartbeat_at') IS NULL
    ALTER TABLE dbo.marking_jobs ADD heartbeat_at DATETIME2(3) NULL;
GO
IF COL_LENGTH('dbo.marking_jobs', 'lease_expires_at') IS NULL
    ALTER TABLE dbo.marking_jobs ADD lease_expires_at DATETIME2(3) NULL;
GO
IF COL_LENGTH('dbo.marking_jobs', 'attempt_deadline_at') IS NULL
    ALTER TABLE dbo.marking_jobs ADD attempt_deadline_at DATETIME2(3) NULL;
GO
IF COL_LENGTH('dbo.marking_jobs', 'recovery_due_at') IS NULL
    ALTER TABLE dbo.marking_jobs ADD recovery_due_at DATETIME2(3) NULL;
GO
IF COL_LENGTH('dbo.marking_jobs', 'recovery_enqueued_at') IS NULL
    ALTER TABLE dbo.marking_jobs ADD recovery_enqueued_at DATETIME2(3) NULL;
GO
IF COL_LENGTH('dbo.marking_jobs', 'error_message') IS NULL
    ALTER TABLE dbo.marking_jobs ADD error_message NVARCHAR(500) NULL;
GO
IF EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_marking_jobs_status'
           AND parent_object_id = OBJECT_ID(N'dbo.marking_jobs'))
    ALTER TABLE dbo.marking_jobs DROP CONSTRAINT CK_marking_jobs_status;
ALTER TABLE dbo.marking_jobs ADD CONSTRAINT CK_marking_jobs_status CHECK (
    status IN (N'queued', N'processing', N'marking_queued', N'marking', N'complete', N'failed')
);
GO

IF OBJECT_ID(N'dbo.marking_ocr_tries', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.marking_ocr_tries (
        try_id UNIQUEIDENTIFIER NOT NULL PRIMARY KEY,
        job_id UNIQUEIDENTIFIER NOT NULL
            REFERENCES dbo.marking_jobs(job_id) ON DELETE CASCADE,
        attempt_id UNIQUEIDENTIFIER NOT NULL,
        try_number INT NOT NULL,
        outcome NVARCHAR(20) NOT NULL DEFAULT (N'processing'),
        started_at DATETIME2(3) NOT NULL DEFAULT (SYSUTCDATETIME()),
        finished_at DATETIME2(3) NULL
    );
    CREATE INDEX IX_marking_ocr_tries_job_id
        ON dbo.marking_ocr_tries(job_id, try_number);
END;
GO

IF OBJECT_ID(N'dbo.marking_ocr_pages', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.marking_ocr_pages (
        job_id UNIQUEIDENTIFIER NOT NULL REFERENCES dbo.marking_jobs(job_id) ON DELETE CASCADE,
        page_index INT NOT NULL,
        source_blob_name NVARCHAR(300) NOT NULL,
        status NVARCHAR(20) NOT NULL CONSTRAINT DF_marking_ocr_pages_status DEFAULT (N'pending'),
        attempt_count INT NOT NULL CONSTRAINT DF_marking_ocr_pages_attempts DEFAULT (0),
        ocr_text NVARCHAR(MAX) NULL,
        error_message NVARCHAR(500) NULL,
        updated_at DATETIME2(3) NOT NULL CONSTRAINT DF_marking_ocr_pages_updated DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_marking_ocr_pages PRIMARY KEY (job_id, page_index),
        CONSTRAINT CK_marking_ocr_pages_index CHECK (page_index >= 0 AND page_index < 30),
        CONSTRAINT CK_marking_ocr_pages_attempts CHECK (attempt_count BETWEEN 0 AND 3),
        CONSTRAINT CK_marking_ocr_pages_status CHECK (status IN (N'pending', N'processing', N'retry_needed', N'complete'))
    );
END;
GO

-- Supports the lesson-level status check and selecting the newest attempt for
-- each student without scanning the full job history.
IF NOT EXISTS (
    SELECT 1
    FROM sys.indexes
    WHERE name = N'IX_marking_jobs_lesson_teacher_student_queued'
      AND object_id = OBJECT_ID(N'dbo.marking_jobs')
)
BEGIN
    CREATE INDEX IX_marking_jobs_lesson_teacher_student_queued
        ON dbo.marking_jobs (lesson_id, teacher_id, student_id, queued_at DESC);
END;
GO

-- UNIQUE(lesson_id, student_id): a student can't be graded twice in one lesson.
IF OBJECT_ID(N'dbo.marking_results', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.marking_results (
        id            INT           IDENTITY(1,1) PRIMARY KEY,
        lesson_id     INT           NOT NULL REFERENCES dbo.lessons(id),
        student_id    INT           NOT NULL REFERENCES dbo.students(id),
        ocr_id        INT           NOT NULL UNIQUE REFERENCES dbo.student_ocr(id),
        student_grade NVARCHAR(MAX) NOT NULL,
        aggregation_result NVARCHAR(MAX) NULL,
        final_result NVARCHAR(MAX) NULL,
        general_marking NVARCHAR(MAX) NULL,
        marked_at     NVARCHAR(30)  NOT NULL
            CONSTRAINT DF_marking_results_marked_at DEFAULT (CONVERT(VARCHAR(19), SYSUTCDATETIME(), 120)),
        CONSTRAINT UQ_marking_lesson_student UNIQUE (lesson_id, student_id)
    );
END;
GO

IF COL_LENGTH(N'dbo.marking_results', N'aggregation_result') IS NULL
BEGIN
    ALTER TABLE dbo.marking_results
    ADD aggregation_result NVARCHAR(MAX) NULL;
END;
GO

IF COL_LENGTH(N'dbo.marking_results', N'final_result') IS NULL
BEGIN
    ALTER TABLE dbo.marking_results
    ADD final_result NVARCHAR(MAX) NULL;
END;
GO

-- The local Luna batch's range (backend/scripts/run-luna-batch.mjs). Live
-- marking never writes it; it is NULL on every row the app marks.
IF COL_LENGTH(N'dbo.marking_results', N'general_marking') IS NULL
BEGIN
    ALTER TABLE dbo.marking_results
    ADD general_marking NVARCHAR(MAX) NULL;
END;
GO

-- A teacher's review of one marked essay. Holds a snapshot of what the engine
-- gave (so a review survives the essay being re-marked: re-marking deletes and
-- re-inserts the marking_results row, which sets marking_result_id to NULL
-- here rather than blocking or deleting the review). Never stores essay text.
-- review_mode 'blind': the teacher chose a level before seeing the
-- suggestion; those reviews are a held-out accuracy check and are kept out of
-- calibration.
IF OBJECT_ID(N'dbo.mark_reviews', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.mark_reviews (
        id                     INT           IDENTITY(1,1) PRIMARY KEY,
        marking_result_id      INT           NULL REFERENCES dbo.marking_results(id) ON DELETE SET NULL,
        lesson_id              INT           NOT NULL REFERENCES dbo.lessons(id),
        student_id             INT           NOT NULL REFERENCES dbo.students(id),
        teacher_id             INT           NOT NULL REFERENCES dbo.teachers(id),
        review_mode            NVARCHAR(10)  NOT NULL
            CONSTRAINT CK_mark_reviews_mode CHECK (review_mode IN (N'normal', N'blind')),
        outcome                NVARCHAR(10)  NOT NULL
            CONSTRAINT CK_mark_reviews_outcome CHECK (outcome IN (N'confirmed', N'changed')),
        scheme_key             NVARCHAR(32)  NULL,
        engine_combine_mode    NVARCHAR(20)  NULL,
        engine_runs_per_thread INT           NULL,
        engine_fine_score      DECIMAL(6,3)  NULL,
        engine_level           INT           NULL,
        engine_mark            INT           NOT NULL,
        engine_max_mark        INT           NOT NULL,
        engine_marked_at       NVARCHAR(30)  NOT NULL,
        teacher_level          INT           NOT NULL,
        teacher_mark           INT           NULL,
        reason_codes           NVARCHAR(200) NULL,
        seconds_spent          INT           NULL,
        reviewed_at            NVARCHAR(30)  NOT NULL
            CONSTRAINT DF_mark_reviews_reviewed_at DEFAULT (CONVERT(VARCHAR(19), SYSUTCDATETIME(), 120))
    );
END;
GO

-- One review per current marking result. Filtered, because reviews of
-- earlier (since re-marked) results all have a NULL marking_result_id.
IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = N'UX_mark_reviews_marking_result' AND object_id = OBJECT_ID(N'dbo.mark_reviews')
)
BEGIN
    CREATE UNIQUE INDEX UX_mark_reviews_marking_result
        ON dbo.mark_reviews (marking_result_id) WHERE marking_result_id IS NOT NULL;
END;
GO

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = N'IX_mark_reviews_lesson_student' AND object_id = OBJECT_ID(N'dbo.mark_reviews')
)
BEGIN
    CREATE INDEX IX_mark_reviews_lesson_student ON dbo.mark_reviews (lesson_id, student_id);
END;
GO

-- Essays picked at random for a blind check, chosen once per lesson. Keyed by
-- student (not marking result) so a pick survives the essay being re-marked.
IF OBJECT_ID(N'dbo.review_blind_picks', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.review_blind_picks (
        id         INT          IDENTITY(1,1) PRIMARY KEY,
        lesson_id  INT          NOT NULL REFERENCES dbo.lessons(id),
        student_id INT          NOT NULL REFERENCES dbo.students(id),
        picked_at  NVARCHAR(30) NOT NULL
            CONSTRAINT DF_review_blind_picks_picked_at DEFAULT (CONVERT(VARCHAR(19), SYSUTCDATETIME(), 120)),
        CONSTRAINT UQ_review_blind_picks UNIQUE (lesson_id, student_id)
    );
END;
GO

-- Request limits (backend/src/config/limits.js): one row per counted request,
-- for a limit and who it is counted against (subject: "t:<teacher id>", or a
-- keyed hash of an IP or email, never the IP or email itself). A limit is
-- checked by counting its subject's rows inside the window under an update
-- lock (backend/src/db/index.js takeLimitSlot). Rows outside the window are
-- deleted as each subject is checked, and anything older than a day by
-- limitDb.pruneExpired.
IF OBJECT_ID(N'dbo.request_limit_events', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.request_limit_events (
        id         BIGINT        IDENTITY(1,1) NOT NULL
            CONSTRAINT PK_request_limit_events PRIMARY KEY,
        limit_name NVARCHAR(40)  NOT NULL,
        subject    NVARCHAR(80)  NOT NULL,
        created_at DATETIME2(3)  NOT NULL
            CONSTRAINT DF_request_limit_events_created_at DEFAULT (SYSUTCDATETIME())
    );
END;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_request_limit_events_subject'
               AND object_id = OBJECT_ID(N'dbo.request_limit_events'))
    CREATE INDEX IX_request_limit_events_subject
        ON dbo.request_limit_events (limit_name, subject, created_at);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_request_limit_events_created_at'
               AND object_id = OBJECT_ID(N'dbo.request_limit_events'))
    CREATE INDEX IX_request_limit_events_created_at ON dbo.request_limit_events (created_at);
GO

-- The class and student caps count a teacher's classes and a class's students
-- under an update lock; these keep those counts (and their locks) to the one
-- teacher or class.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_classes_teacher_id'
               AND object_id = OBJECT_ID(N'dbo.classes'))
    CREATE INDEX IX_classes_teacher_id ON dbo.classes (teacher_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_students_class_id'
               AND object_id = OBJECT_ID(N'dbo.students'))
    CREATE INDEX IX_students_class_id ON dbo.students (class_id);
GO

/* ============================================================================
   AFTER the schema exists, grant the app's managed identity READ/WRITE only
   (run once, as admin). Replace <backend-container-app-name> with the backend
   Container App's resource name. NO DDL rights are granted — the app can never
   create/alter tables.
   ----------------------------------------------------------------------------
   CREATE USER [<backend-container-app-name>] FROM EXTERNAL PROVIDER;
   ALTER ROLE db_datareader ADD MEMBER [<backend-container-app-name>];
   ALTER ROLE db_datawriter ADD MEMBER [<backend-container-app-name>];
   ============================================================================ */
