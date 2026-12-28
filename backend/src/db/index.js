import sql from 'mssql'
import config from '../config/index.js'
import {
    MARK_SCHEME_LEASE_SECONDS,
    MARK_SCHEME_MAX_CONCURRENT,
    MARK_SCHEME_OCR_STARTS_PER_MINUTE,
    MARK_SCHEME_MAX_ATTEMPTS,
    MARK_SCHEME_RECOVERY_RESEND_SECONDS,
} from '../config/markSchemeProcessing.js'
import {
    STUDENT_MARKING_MAX_ATTEMPTS,
    STUDENT_MARKING_RECOVERY_RESEND_SECONDS,
    STUDENT_OCR_RETRY_ENABLED,
} from '../config/studentMarkingProcessing.js'
import { LimitError, limitFor, teacherSubject } from '../services/limits.js'
import { POOL_SETTINGS, connectWithRetry } from './connect.js'

// Azure SQL connection pool. Authentication uses Entra ID through
// DefaultAzureCredential by default: the Container App's managed identity in
// Azure, or an authenticated developer identity locally. No database password
// is stored in source code or environment variables for that path.
//
// Local-only exception: if SQL_USER/SQL_PASSWORD are set (only true in a
// local .env, pointing at the docker-compose SQL Server container — see
// docker-compose.yml and db/apply-schema.mjs), SQL authentication is used
// instead, so local development doesn't depend on the live Azure SQL server
// being reachable. Production never sets these two variables, so it always
// takes the Entra ID branch below — this file behaves identically to before
// in that case, not just similarly.
const dbConfig = (config.SQL_USER && config.SQL_PASSWORD)
    ? {
        server: config.SQL_SERVER,
        database: config.SQL_DATABASE,
        user: config.SQL_USER,
        password: config.SQL_PASSWORD,
        options: {
            encrypt: true,
            // The container's TLS cert is self-signed — there's no CA to
            // validate it against locally, unlike Azure SQL's real cert.
            trustServerCertificate: true,
        },
        connectionTimeout: 30000,
        pool: POOL_SETTINGS,
    }
    : {
        server: config.SQL_SERVER,
        database: config.SQL_DATABASE,
        authentication: { type: 'azure-active-directory-default' },
        options: {
            encrypt: true,
            trustServerCertificate: false,
        },
        connectionTimeout: 30000,
        // Keeping no idle connections open allows an Azure SQL serverless database
        // to auto-pause when the application is quiet; a request after a pause
        // waits while it resumes (db/connect.js POOL_SETTINGS).
        pool: POOL_SETTINGS,
    }

export const pool = new sql.ConnectionPool(dbConfig)
// The first connection, retried while a paused database resumes (db/connect.js).
export const poolConnect = connectWithRetry(() => pool.connect())

// Parameter descriptors keep every query explicitly typed. This prevents the
// driver or SQL Server from guessing types and preserves Unicode input.
const intParam = (name, value) => {
    const parsed = typeof value === 'number' ? value : Number(value)
    if (!Number.isSafeInteger(parsed)) {
        throw new TypeError(`${name} must be an integer`)
    }
    return { name, type: sql.Int, value: parsed }
}

const textParam = (name, length, value) => {
    if (typeof value !== 'string') {
        throw new TypeError(`${name} must be a string`)
    }
    return { name, type: sql.NVarChar(length), value }
}

const nullableTextParam = (name, length, value) => {
    if (value !== null && typeof value !== 'string') {
        throw new TypeError(`${name} must be a string or null`)
    }
    return { name, type: sql.NVarChar(length), value }
}

const uuidParam = (name, value) => {
    if (typeof value !== 'string') {
        throw new TypeError(`${name} must be a UUID string`)
    }
    return { name, type: sql.UniqueIdentifier, value }
}

// Execute against either the shared pool or an mssql Transaction. Accessor
// method signatures remain unchanged: methods use the pool by default, while
// transactional callers pass their Transaction as the optional executor `e`.
const exec = async (e, queryText, params = []) => {
    const request = new sql.Request(e)
    for (const { name, type, value } of params) {
        request.input(name, type, value)
    }
    return request.query(queryText)
}

async function inTransaction(work) {
    const transaction = new sql.Transaction(pool)
    await transaction.begin(sql.ISOLATION_LEVEL.READ_COMMITTED)

    try {
        const result = await work(transaction)
        await transaction.commit()
        return result
    } catch (err) {
        // Preserve the original database/application error if SQL Server has
        // already aborted the transaction and rollback consequently also fails.
        try {
            await transaction.rollback()
        } catch (rollbackErr) {
            err.rollbackError = rollbackErr
        }
        throw err
    }
}

// ─── Request limits (config/limits.js, services/limits.js) ───────────────────
// Takes one slot from a limit for a subject, inside the caller's transaction.
// The subject's rows are counted under an update lock that is held until the
// transaction ends, so two requests (two tabs, two backend replicas) can't
// both take the last slot. Rows that have left the window are deleted, and
// the request is recorded if there is room. Times are SQL Server's.
// -> { allowed: true, eventId } | { allowed: false, retryAfterSeconds }
async function takeLimitSlot(transaction, name, subject) {
    const { max, windowSeconds } = limitFor(name)
    const row = (await exec(transaction, `
        DECLARE @now DATETIME2(3) = SYSUTCDATETIME();
        DECLARE @windowStart DATETIME2(3) = DATEADD(SECOND, -@windowSeconds, @now);
        DECLARE @used INT, @oldest DATETIME2(3), @eventId BIGINT = NULL;

        SELECT @used = COUNT(CASE WHEN created_at > @windowStart THEN 1 END),
               @oldest = MIN(CASE WHEN created_at > @windowStart THEN created_at END)
        FROM dbo.request_limit_events WITH (UPDLOCK, HOLDLOCK)
        WHERE limit_name = @name AND subject = @subject;

        DELETE FROM dbo.request_limit_events
        WHERE limit_name = @name AND subject = @subject AND created_at <= @windowStart;

        IF @used < @max
        BEGIN
            INSERT INTO dbo.request_limit_events (limit_name, subject, created_at)
            VALUES (@name, @subject, @now);
            SET @eventId = SCOPE_IDENTITY();
        END;

        SELECT CONVERT(NVARCHAR(20), @eventId) AS event_id,
               DATEDIFF(SECOND, @now, DATEADD(SECOND, @windowSeconds, @oldest)) AS retry_after_seconds;
    `, [
        textParam('name', 40, name), textParam('subject', 80, subject),
        intParam('max', max), intParam('windowSeconds', windowSeconds),
    ])).recordset[0]
    return row.event_id
        ? { allowed: true, eventId: row.event_id }
        : { allowed: false, retryAfterSeconds: Math.max(1, row.retry_after_seconds ?? windowSeconds) }
}

// Rows older than a day are pruned at most once an hour, and only when a
// limit is being checked anyway: no timer, so an idle app sends SQL nothing
// and the database can pause (services/workScanner.js explains why).
const PRUNE_EVERY_MS = 60 * 60 * 1000
let lastPrunedAt = 0

function pruneWhenDue() {
    if (Date.now() - lastPrunedAt < PRUNE_EVERY_MS) return
    lastPrunedAt = Date.now()
    limitDb.pruneExpired().catch(err => console.error(`Could not prune request limits: ${err.message}`))
}

export const limitDb = {
    // One slot in its own transaction, for limits that aren't part of another
    // write: the class and student routes, sign-up and sign-in. The AI-work
    // limits are taken inside the transaction that queues the work (below).
    consume: async (name, subject) => {
        const slot = await inTransaction(transaction => takeLimitSlot(transaction, name, subject))
        pruneWhenDue()
        return slot
    },

    // Gives back a slot whose request didn't happen. Only that subject's
    // event under that limit can be removed.
    refund: async (name, subject, eventId) => {
        limitFor(name)
        if (typeof eventId !== 'string' || !/^\d{1,19}$/.test(eventId)) return
        await exec(pool, `
            DELETE FROM dbo.request_limit_events
            WHERE id = CAST(@eventId AS BIGINT) AND limit_name = @name AND subject = @subject
        `, [textParam('eventId', 20, eventId), textParam('name', 40, name), textParam('subject', 80, subject)])
    },

    // Every slot a subject holds under a limit: a successful sign-in clears
    // the email's failed attempts.
    clear: async (name, subject) => {
        limitFor(name)
        await exec(pool, `
            DELETE FROM dbo.request_limit_events WHERE limit_name = @name AND subject = @subject
        `, [textParam('name', 40, name), textParam('subject', 80, subject)])
    },

    // Rows older than a day, left behind by subjects that weren't seen again
    // (the longest window is an hour). Run by pruneWhenDue above.
    pruneExpired: () => exec(pool, `
        DELETE TOP (5000) FROM dbo.request_limit_events
        WHERE created_at < DATEADD(DAY, -1, SYSUTCDATETIME())
    `),
}

// Least-privilege application accessor for the teachers table.
export const teacherDb = {
    findByEmailHash: async (emailHash, e = pool) =>
        (await exec(e, `
            SELECT id, name, email_hash, password_hash, created_at
            FROM dbo.teachers
            WHERE email_hash = @emailHash
        `, [
            textParam('emailHash', 64, emailHash),
        ])).recordset[0],

    insert: async (name, emailHash, passwordHash, e = pool) =>
        (await exec(e, `
            INSERT INTO dbo.teachers (name, email_hash, password_hash)
            OUTPUT INSERTED.id
            VALUES (@name, @emailHash, @passwordHash)
        `, [
            textParam('name', 100, name),
            textParam('emailHash', 64, emailHash),
            textParam('passwordHash', 100, passwordHash),
        ])).recordset[0],

    // The teacher for an Entra External ID account (routes/entraAuth.js), in
    // one transaction under update locks, so two first sign-ins at once make
    // one teacher: the teacher with this Entra id, else a new teacher with no
    // password. The name is set only when the teacher is created.
    //
    // A teacher is never found by email. The old password sign-up never
    // checked that the person owned the email they gave, so someone could
    // sign up with a teacher's email and a password of their own; linking
    // the real teacher to that row would let them into everything the
    // teacher adds. An email already used by any other teacher is refused.
    // -> { teacher: { id, name }, outcome: 'existing' | 'created' } | { conflict: true }
    resolveEntraTeacher: async ({ oid, emailHash, name }) => inTransaction(async transaction => {
        const params = [textParam('oid', 36, oid), textParam('emailHash', 64, emailHash)]
        const byOid = (await exec(transaction, `
            SELECT id, name FROM dbo.teachers WITH (UPDLOCK, HOLDLOCK) WHERE entra_oid = @oid
        `, params)).recordset[0]
        if (byOid) return { teacher: byOid, outcome: 'existing' }

        const emailInUse = (await exec(transaction, `
            SELECT 1 AS taken FROM dbo.teachers WITH (UPDLOCK, HOLDLOCK) WHERE email_hash = @emailHash
        `, params)).recordset[0]
        if (emailInUse) return { conflict: true }

        const created = (await exec(transaction, `
            INSERT INTO dbo.teachers (name, email_hash, entra_oid)
            OUTPUT INSERTED.id, INSERTED.name
            VALUES (@name, @emailHash, @oid)
        `, [...params, textParam('name', 100, name)])).recordset[0]
        return { teacher: created, outcome: 'created' }
    }),
}

// Lessons are always joined through their class so teacher ownership remains
// part of the database predicate, not a frontend assumption.
const SQL_LESSON_SESSION_SELECT = `
    SELECT l.id, l.lesson_title, l.class_id, l.created_at, c.class_name,
           l.session_submitted_at,
           CASE WHEN EXISTS (
             SELECT 1 FROM dbo.teacher_ocr AS t
             WHERE t.lesson_id = l.id AND NULLIF(LTRIM(RTRIM(t.confirmed_question_text)), N'') IS NOT NULL
           ) THEN CAST(1 AS BIT) ELSE CAST(0 AS BIT) END AS question_confirmed,
           COALESCE(uploads.upload_count, 0) AS upload_count,
           COALESCE(jobs.job_count, 0) AS submitted_count,
           COALESCE(jobs.complete_count, 0) AS complete_count,
           COALESCE(jobs.active_count, 0) AS active_count,
           CASE
             WHEN l.session_submitted_at IS NULL THEN N'upload_needed'
             WHEN COALESCE(jobs.failed_count, 0) > 0 THEN N'needs_attention'
             WHEN COALESCE(jobs.active_count, 0) > 0 THEN N'processing'
             WHEN COALESCE(jobs.job_count, 0) > 0 OR EXISTS (
                 SELECT 1 FROM dbo.marking_results AS r WHERE r.lesson_id = l.id
             ) THEN N'feedback_ready'
             ELSE N'processing'
           END AS session_status
    FROM dbo.lessons AS l
    JOIN dbo.classes AS c ON l.class_id = c.id
    OUTER APPLY (
        SELECT COUNT(*) AS upload_count FROM dbo.lesson_uploads AS u WHERE u.lesson_id = l.id
    ) AS uploads
    OUTER APPLY (
        SELECT COUNT(*) AS job_count,
               SUM(CASE WHEN latest.status = N'complete' THEN 1 ELSE 0 END) AS complete_count,
               SUM(CASE WHEN latest.status = N'failed' THEN 1 ELSE 0 END) AS failed_count,
               SUM(CASE WHEN latest.status NOT IN (N'complete', N'failed') THEN 1 ELSE 0 END) AS active_count
        FROM (
            SELECT j.status, ROW_NUMBER() OVER (
                PARTITION BY j.student_id ORDER BY j.queued_at DESC, j.job_id DESC
            ) AS rn
            FROM dbo.marking_jobs AS j WHERE j.lesson_id = l.id
        ) AS latest WHERE latest.rn = 1
    ) AS jobs
`

const SQL_LIST_LESSONS = `
    ${SQL_LESSON_SESSION_SELECT}
    WHERE c.teacher_id = @teacherId
    ORDER BY l.created_at DESC
`

const SQL_FIND_LESSON = `
    ${SQL_LESSON_SESSION_SELECT}
    WHERE l.id = @lessonId AND c.teacher_id = @teacherId
`

const SQL_LESSON_CLASS_CHECK = `
    SELECT id, class_name
    FROM dbo.classes
    WHERE id = @classId AND teacher_id = @teacherId
`

// Central read for everything about a lesson's mark scheme — ownership-checked
// once here, reused by every endpoint that needs any piece of this data
// (GET /:id/ocr, GET /:id/questions) rather than each running its own query.
const SQL_LESSON_OCR_TEXT = `
    SELECT t.ocr_text, t.structured_scheme, t.thread_extraction,
           t.selected_question_index, t.confirmed_question_text
    FROM dbo.teacher_ocr AS t
    JOIN dbo.lessons AS l ON t.lesson_id = l.id
    JOIN dbo.classes AS c ON l.class_id = c.id
    WHERE l.id = @lessonId AND c.teacher_id = @teacherId
`

// Everything needed to clone a lesson's already-extracted mark scheme into a
// brand-new lesson, without touching students or marking_results — backs
// POST /:sourceLessonId/reuse, which starts a genuinely new session rather
// than resuming the old one.
const SQL_LESSON_SCHEME_FOR_REUSE = `
    SELECT l.lesson_title, l.mark_scheme_file_name, l.mark_scheme_mime_type,
           t.ocr_text, t.structured_scheme, t.thread_extraction
    FROM dbo.teacher_ocr AS t
    JOIN dbo.lessons AS l ON t.lesson_id = l.id
    JOIN dbo.classes AS c ON l.class_id = c.id
    WHERE l.id = @lessonId AND c.teacher_id = @teacherId
`

// A class feedback generation still marked "generating" after this long has
// lost its backend replica: the backend waits at most 120 seconds for the AI
// service (services/classFeedback.js), so the next request may take it over.
export const CLASS_FEEDBACK_STALE_SECONDS = 150

// The claim itself (lessonDb.claimClassFeedback): one conditional UPDATE
// under an update lock. -> true when this request won it.
async function claimClassFeedbackRow(e, lessonId, teacherId, hash, retry) {
    return (await exec(e, `
        UPDATE l SET class_feedback_status = N'generating',
                     class_feedback_pending_hash = @hash,
                     class_feedback_status_at = SYSUTCDATETIME()
        FROM dbo.lessons AS l WITH (UPDLOCK, HOLDLOCK)
        JOIN dbo.classes AS c ON c.id = l.class_id
        WHERE l.id = @lessonId AND c.teacher_id = @teacherId
          AND (@retry = 1 OR l.class_feedback_hash IS NULL OR l.class_feedback_hash <> @hash
               OR l.class_feedback_text IS NULL)
          AND (l.class_feedback_status IS NULL
               OR l.class_feedback_pending_hash IS NULL
               OR l.class_feedback_pending_hash <> @hash
               OR (l.class_feedback_status = N'generating'
                   AND l.class_feedback_status_at < DATEADD(SECOND, -@staleSeconds, SYSUTCDATETIME()))
               OR (l.class_feedback_status = N'failed' AND @retry = 1))
    `, [
        intParam('lessonId', lessonId), intParam('teacherId', teacherId),
        textParam('hash', 64, hash), intParam('retry', retry ? 1 : 0),
        intParam('staleSeconds', CLASS_FEEDBACK_STALE_SECONDS),
    ])).rowsAffected[0] === 1
}

export const lessonDb = {
    listLessons: async (teacherId, e = pool) =>
        (await exec(e, SQL_LIST_LESSONS, [
            intParam('teacherId', teacherId),
        ])).recordset,

    findLesson: async (lessonId, teacherId, e = pool) =>
        (await exec(e, SQL_FIND_LESSON, [
            intParam('lessonId', lessonId),
            intParam('teacherId', teacherId),
        ])).recordset[0],

    // Class feedback (routes/classFeedback.js): the cached takeaway with the
    // marks it was written for (class_feedback_hash), and any generation in
    // progress or failed, with the marks it is for (class_feedback_pending_hash).
    getClassFeedback: async (lessonId, teacherId, e = pool) =>
        (await exec(e, `
            SELECT l.class_feedback_hash, l.class_feedback_text,
                   l.class_feedback_status, l.class_feedback_pending_hash
            FROM dbo.lessons AS l
            JOIN dbo.classes AS c ON c.id = l.class_id
            WHERE l.id = @lessonId AND c.teacher_id = @teacherId
        `, [intParam('lessonId', lessonId), intParam('teacherId', teacherId)])).recordset[0],

    // Starts a generation for these marks unless one is already running for
    // them, or already failed for them and this isn't a retry, or they're
    // already cached and this isn't a retry. One conditional UPDATE under an
    // update lock, so of two tabs or two backend replicas only one wins. A
    // "generating" older than CLASS_FEEDBACK_STALE_SECONDS (longer than the
    // backend ever waits for the AI service) is taken over: its replica
    // stopped. A claim also takes a slot from the teacher's class feedback
    // limit (config/limits.js classFeedback) in the same transaction; when
    // there is none the claim is rolled back. Checks that can't claim (a poll
    // while it generates, cached feedback) never touch the limit.
    // -> { claimed: true } when this request should call the model,
    //    { claimed: false } otherwise, with `limited` (a LimitError) when the
    //    limit was the reason.
    claimClassFeedback: async (lessonId, teacherId, hash, retry) => {
        try {
            return await inTransaction(async transaction => {
                if (!await claimClassFeedbackRow(transaction, lessonId, teacherId, hash, retry)) {
                    return { claimed: false }
                }
                const slot = await takeLimitSlot(transaction, 'classFeedback', teacherSubject(teacherId))
                if (!slot.allowed) throw new LimitError('classFeedback', slot.retryAfterSeconds)
                return { claimed: true }
            })
        } catch (err) {
            if (err instanceof LimitError) return { claimed: false, limited: err }
            throw err
        }
    },

    // Saves the points (JSON, services/classFeedback.js) only if this
    // generation still holds the claim: marks that changed meanwhile, or a
    // takeover, mean a newer one owns it.
    saveClassFeedback: async (lessonId, teacherId, hash, pointsJson, e = pool) =>
        (await exec(e, `
            UPDATE l SET class_feedback_hash = @hash,
                         class_feedback_text = @points,
                         class_feedback_at = SYSUTCDATETIME(),
                         class_feedback_status = NULL,
                         class_feedback_pending_hash = NULL,
                         class_feedback_status_at = NULL
            FROM dbo.lessons AS l
            JOIN dbo.classes AS c ON c.id = l.class_id
            WHERE l.id = @lessonId AND c.teacher_id = @teacherId
              AND l.class_feedback_status = N'generating' AND l.class_feedback_pending_hash = @hash
        `, [
            intParam('lessonId', lessonId), intParam('teacherId', teacherId),
            textParam('hash', 64, hash), textParam('points', sql.MAX, pointsJson),
        ])).rowsAffected[0] === 1,

    // Records a failed generation for these marks, under the same condition.
    // Until a retry or a change of marks, checks are answered "failed" rather
    // than calling the model again.
    failClassFeedback: async (lessonId, teacherId, hash, e = pool) =>
        (await exec(e, `
            UPDATE l SET class_feedback_status = N'failed',
                         class_feedback_status_at = SYSUTCDATETIME()
            FROM dbo.lessons AS l
            JOIN dbo.classes AS c ON c.id = l.class_id
            WHERE l.id = @lessonId AND c.teacher_id = @teacherId
              AND l.class_feedback_status = N'generating' AND l.class_feedback_pending_hash = @hash
        `, [
            intParam('lessonId', lessonId), intParam('teacherId', teacherId), textParam('hash', 64, hash),
        ])).rowsAffected[0] === 1,

    findClass: async (classId, teacherId, e = pool) =>
        (await exec(e, SQL_LESSON_CLASS_CHECK, [
            intParam('classId', classId),
            intParam('teacherId', teacherId),
        ])).recordset[0],

    // Lock the lesson while accepting a submission. A repeated request can
    // return its existing jobs, while a failed student's job can be retried.
    submitUploads: async (lessonId, teacherId, studentIds) => inTransaction(async transaction => {
        const lesson = (await exec(transaction, `
            SELECT l.session_submitted_at
            FROM dbo.lessons AS l WITH (UPDLOCK, HOLDLOCK)
            JOIN dbo.classes AS c ON c.id = l.class_id
            WHERE l.id = @lessonId AND c.teacher_id = @teacherId
        `, [intParam('lessonId', lessonId), intParam('teacherId', teacherId)])).recordset[0]
        if (!lesson) throw Object.assign(new Error('Session not found'), { status: 404 })

        const selected = (await exec(transaction, `
            WITH latest AS (
                SELECT j.student_id, j.status,
                       CONVERT(NVARCHAR(36), j.job_id) AS job_id,
                       ROW_NUMBER() OVER (PARTITION BY j.student_id ORDER BY j.queued_at DESC, j.job_id DESC) AS rn
                FROM dbo.marking_jobs AS j WHERE j.lesson_id = @lessonId
            )
            SELECT ids.student_id, u.blob_name, latest.status, latest.job_id
            FROM OPENJSON(@studentIds) WITH (student_id INT '$') AS ids
            LEFT JOIN dbo.students AS s ON s.id = ids.student_id
            LEFT JOIN dbo.lessons AS l ON l.id = @lessonId AND l.class_id = s.class_id
            LEFT JOIN dbo.lesson_uploads AS u ON u.lesson_id = l.id AND u.student_id = ids.student_id
            LEFT JOIN latest ON latest.student_id = ids.student_id AND latest.rn = 1
        `, [intParam('lessonId', lessonId), textParam('studentIds', 4000, JSON.stringify(studentIds))])).recordset
        const missing = selected.find(row => !row.blob_name)
        if (missing) throw Object.assign(new Error(`Student ${missing.student_id} has no saved upload`),
            { status: 400, studentId: missing.student_id })

        if (lesson.session_submitted_at) {
            if (selected.every(row => row.job_id && row.status !== 'failed')) {
                return { jobs: selected.map(row => ({ job_id: row.job_id, student_id: row.student_id })), created: false }
            }
            if (selected.some(row => row.status !== 'failed')) {
                throw Object.assign(new Error('Only failed student work can be resubmitted'), { status: 409 })
            }
        } else {
            await exec(transaction, `
                UPDATE dbo.lessons SET session_submitted_at = SYSUTCDATETIME()
                WHERE id = @lessonId AND session_submitted_at IS NULL
            `, [intParam('lessonId', lessonId)])
        }
        // One slot from the teacher's marking limit (config/limits.js
        // markingSubmit) for a submission that queues work, whatever its
        // size. A repeat returned above without one; a refused submission
        // rolls back, so nothing is queued and the session stays open.
        const slot = await takeLimitSlot(transaction, 'markingSubmit', teacherSubject(teacherId))
        if (!slot.allowed) throw new LimitError('markingSubmit', slot.retryAfterSeconds)
        const jobs = await markingJobDb.createQueuedBulk(teacherId, lessonId, studentIds, transaction)
        return { jobs, created: true }
    }),

    // Queue one marking job for an essay whose final marking was unavailable
    // (routes/retryMarking.js). The lesson row is locked through the
    // teacher's class, as in submitUploads, so two requests can't both queue.
    // refusalFor(row) -> reason or null decides eligibility from the saved
    // result, its review, its upload and its latest job. An eligible essay
    // takes a slot from the teacher's retry limit (config/limits.js
    // markingRetry); with none left it throws a LimitError and queues nothing.
    // -> { notFound } | { refusal } | { jobId }
    queueMarkingRetry: async (lessonId, teacherId, studentId, refusalFor) => inTransaction(async transaction => {
        const lesson = (await exec(transaction, `
            SELECT l.id
            FROM dbo.lessons AS l WITH (UPDLOCK, HOLDLOCK)
            JOIN dbo.classes AS c ON c.id = l.class_id
            WHERE l.id = @lessonId AND c.teacher_id = @teacherId
        `, [intParam('lessonId', lessonId), intParam('teacherId', teacherId)])).recordset[0]
        if (!lesson) return { notFound: true }

        const row = (await exec(transaction, `
            SELECT mr.final_result, r.id AS review_id, u.blob_name,
                   (SELECT TOP (1) j.status FROM dbo.marking_jobs AS j
                    WHERE j.lesson_id = mr.lesson_id AND j.student_id = mr.student_id
                    ORDER BY j.queued_at DESC, j.job_id DESC) AS latest_status
            FROM dbo.marking_results AS mr
            LEFT JOIN dbo.mark_reviews AS r ON r.marking_result_id = mr.id
            LEFT JOIN dbo.lesson_uploads AS u ON u.lesson_id = mr.lesson_id AND u.student_id = mr.student_id
            WHERE mr.lesson_id = @lessonId AND mr.student_id = @studentId
        `, [intParam('lessonId', lessonId), intParam('studentId', studentId)])).recordset[0]
        if (!row) return { notFound: true }

        const refusal = refusalFor(row)
        if (refusal) return { refusal }
        const slot = await takeLimitSlot(transaction, 'markingRetry', teacherSubject(teacherId))
        if (!slot.allowed) throw new LimitError('markingRetry', slot.retryAfterSeconds)
        const { job_id: jobId } = await markingJobDb.createQueued(teacherId, lessonId, studentId, transaction)
        return { jobId }
    }),

    getOcrText: async (lessonId, teacherId, e = pool) =>
        (await exec(e, SQL_LESSON_OCR_TEXT, [
            intParam('lessonId', lessonId),
            intParam('teacherId', teacherId),
        ])).recordset[0],

    getSchemeForReuse: async (lessonId, teacherId, e = pool) =>
        (await exec(e, SQL_LESSON_SCHEME_FOR_REUSE, [
            intParam('lessonId', lessonId),
            intParam('teacherId', teacherId),
        ])).recordset[0],

    // Saves which question the teacher selected and the question wording they
    // confirmed for it. Ownership enforced via the same lessons -> classes -> teacher_id join used
    // everywhere else in this file, not just trusted from the request.
    updateSelectedQuestion: async (lessonId, teacherId, index, questionText, e = pool) =>
        exec(e, `
            UPDATE t
            SET t.selected_question_index = @index,
                t.confirmed_question_text = @questionText
            FROM dbo.teacher_ocr AS t
            JOIN dbo.lessons AS l ON t.lesson_id = l.id
            JOIN dbo.classes AS c ON l.class_id = c.id
            WHERE l.id = @lessonId AND c.teacher_id = @teacherId
        `, [
            intParam('index', index),
            textParam('questionText', 2000, questionText),
            intParam('lessonId', lessonId),
            intParam('teacherId', teacherId),
        ]),

    // Insert the lesson and OCR row, then link them atomically. Both extracted
    // scheme representations come from main.py's /ocr and are stored for
    // future marking and segmentation work.
    createLesson: async (
        lessonTitle,
        classId,
        fileName,
        mimeType,
        ocrText,
        structuredScheme,
        threadExtraction,
        executor = null,
        { jobId = null, attemptId = null } = {}
    ) => {
        const jobContext = jobId ? `job=${jobId}, attempt=${attemptId ?? '-'}, ` : ''
        const work = async (transaction) => {
            const lesson = (await exec(transaction, `
                INSERT INTO dbo.lessons (
                    lesson_title,
                    class_id,
                    mark_scheme_file_name,
                    mark_scheme_mime_type
                )
                OUTPUT INSERTED.id
                VALUES (@lessonTitle, @classId, @fileName, @mimeType)
            `, [
                textParam('lessonTitle', 255, lessonTitle),
                intParam('classId', classId),
                textParam('fileName', 255, fileName),
                textParam('mimeType', 100, mimeType),
            ])).recordset[0]

            const ocr = (await exec(transaction, `
                INSERT INTO dbo.teacher_ocr (
                    lesson_id,
                    ocr_text,
                    structured_scheme,
                    thread_extraction
                )
                OUTPUT INSERTED.id
                VALUES (
                    @lessonId,
                    @ocrText,
                    @structuredScheme,
                    @threadExtraction
                )
            `, [
                intParam('lessonId', lesson.id),
                textParam('ocrText', sql.MAX, ocrText),
                textParam('structuredScheme', sql.MAX, structuredScheme ?? ''),
                textParam('threadExtraction', sql.MAX, threadExtraction ?? ''),
            ])).recordset[0]

            console.log(
                `[THREAD EXTRACTION][BACKEND] 4/5 Inserting thread extraction into teacher_ocr — ${jobContext}ocr_id=${ocr.id}, characters=${(threadExtraction ?? '').length}`
            )

            const storedThreadExtraction = (await exec(transaction, `
                SELECT
                    DATALENGTH(thread_extraction) AS thread_extraction_bytes,
                    thread_extraction
                FROM dbo.teacher_ocr
                WHERE id = @ocrId
            `, [
                intParam('ocrId', ocr.id),
            ])).recordset[0]

            console.log(
                `[THREAD EXTRACTION][BACKEND] 5/5 SQL readback confirmed — ${jobContext}ocr_id=${ocr.id}, stored_bytes=${storedThreadExtraction?.thread_extraction_bytes ?? 0}`
            )

            await exec(transaction, `
                UPDATE dbo.lessons
                SET mark_scheme_ocr = @ocrId
                WHERE id = @lessonId
            `, [
                intParam('ocrId', ocr.id),
                intParam('lessonId', lesson.id),
            ])

            return lesson.id
        }
        return executor ? work(executor) : inTransaction(work)
    },
}

export const lessonUploadDb = {
    listForLesson: async (lessonId, teacherId, e = pool) =>
        (await exec(e, `
            SELECT u.student_id, u.file_name, u.page_count, u.uploaded_at
            FROM dbo.lesson_uploads AS u
            JOIN dbo.lessons AS l ON l.id = u.lesson_id
            JOIN dbo.classes AS c ON c.id = l.class_id
            WHERE u.lesson_id = @lessonId AND c.teacher_id = @teacherId
        `, [intParam('lessonId', lessonId), intParam('teacherId', teacherId)])).recordset,

    save: async (lessonId, studentId, teacherId, upload) => inTransaction(async transaction => {
        const row = (await exec(transaction, `
            SELECT l.session_submitted_at, s.id AS student_id,
                   (SELECT TOP (1) j.status FROM dbo.marking_jobs AS j
                    WHERE j.lesson_id = l.id AND j.student_id = @studentId
                    ORDER BY j.queued_at DESC, j.job_id DESC) AS latest_status
            FROM dbo.lessons AS l WITH (UPDLOCK, HOLDLOCK)
            JOIN dbo.classes AS c ON c.id = l.class_id
            LEFT JOIN dbo.students AS s ON s.class_id = l.class_id AND s.id = @studentId
            WHERE l.id = @lessonId AND c.teacher_id = @teacherId
        `, [intParam('lessonId', lessonId), intParam('studentId', studentId),
            intParam('teacherId', teacherId)])).recordset[0]
        if (!row || !row.student_id) throw Object.assign(new Error('Student not found in this session'), { status: 404 })
        if (row.session_submitted_at && row.latest_status !== 'failed') {
            throw Object.assign(new Error('This session has already been submitted'), { status: 409 })
        }
        const previous = (await exec(transaction, `
            SELECT blob_name FROM dbo.lesson_uploads WITH (UPDLOCK, HOLDLOCK)
            WHERE lesson_id = @lessonId AND student_id = @studentId
        `, [intParam('lessonId', lessonId), intParam('studentId', studentId)])).recordset[0]
        await exec(transaction, `
            UPDATE dbo.lesson_uploads
            SET blob_name = @blobName, file_name = @fileName,
                mime_type = @mimeType, size_bytes = @sizeBytes,
                page_count = @pageCount, uploaded_at = SYSUTCDATETIME()
            WHERE lesson_id = @lessonId AND student_id = @studentId;
            IF @@ROWCOUNT = 0
                INSERT INTO dbo.lesson_uploads
                    (lesson_id, student_id, blob_name, file_name, mime_type, size_bytes, page_count)
                VALUES (@lessonId, @studentId, @blobName, @fileName, @mimeType, @sizeBytes, @pageCount);
        `, [intParam('lessonId', lessonId), intParam('studentId', studentId),
            textParam('blobName', 300, upload.blobName),
            textParam('fileName', 255, upload.fileName),
            textParam('mimeType', 100, upload.mimeType),
            intParam('sizeBytes', upload.sizeBytes), intParam('pageCount', upload.pageCount)])
        return previous?.blob_name ?? null
    }),

    // The phone camera reopens a student's saved pages. Ownership is the
    // lesson → class → teacher join, and the student must belong to the
    // lesson's class; the blob name only ever comes from this row.
    findForStudent: async (lessonId, studentId, teacherId, e = pool) =>
        (await exec(e, `
            SELECT u.blob_name, u.mime_type, u.size_bytes
            FROM dbo.lesson_uploads AS u
            JOIN dbo.lessons AS l ON l.id = u.lesson_id
            JOIN dbo.classes AS c ON c.id = l.class_id
            JOIN dbo.students AS s ON s.id = u.student_id AND s.class_id = l.class_id
            WHERE u.lesson_id = @lessonId AND u.student_id = @studentId AND c.teacher_id = @teacherId
        `, [intParam('lessonId', lessonId), intParam('studentId', studentId),
            intParam('teacherId', teacherId)])).recordset[0],

    // Removes a student's saved work when the teacher deletes every page in
    // the camera and submits. Same ownership and submitted-session rules as
    // save(). The Blob is deleted while the lesson row is locked, before the
    // receipt is removed. If Blob Storage rejects deletion, the transaction
    // rolls back so the receipt remains available for a retry.
    remove: async (lessonId, studentId, teacherId, deleteBlob) => inTransaction(async transaction => {
        const row = (await exec(transaction, `
            SELECT l.session_submitted_at, s.id AS student_id,
                   (SELECT TOP (1) j.status FROM dbo.marking_jobs AS j
                    WHERE j.lesson_id = l.id AND j.student_id = @studentId
                    ORDER BY j.queued_at DESC, j.job_id DESC) AS latest_status
            FROM dbo.lessons AS l WITH (UPDLOCK, HOLDLOCK)
            JOIN dbo.classes AS c ON c.id = l.class_id
            LEFT JOIN dbo.students AS s ON s.class_id = l.class_id AND s.id = @studentId
            WHERE l.id = @lessonId AND c.teacher_id = @teacherId
        `, [intParam('lessonId', lessonId), intParam('studentId', studentId),
            intParam('teacherId', teacherId)])).recordset[0]
        if (!row || !row.student_id) throw Object.assign(new Error('Student not found in this session'), { status: 404 })
        if (row.session_submitted_at && row.latest_status !== 'failed') {
            throw Object.assign(new Error('This session has already been submitted'), { status: 409 })
        }
        const upload = (await exec(transaction, `
            SELECT blob_name FROM dbo.lesson_uploads WITH (UPDLOCK, HOLDLOCK)
            WHERE lesson_id = @lessonId AND student_id = @studentId
        `, [intParam('lessonId', lessonId), intParam('studentId', studentId)])).recordset[0]
        if (!upload) return false
        await deleteBlob(upload.blob_name)
        const result = await exec(transaction, `
            DELETE FROM dbo.lesson_uploads
            WHERE lesson_id = @lessonId AND student_id = @studentId
        `, [intParam('lessonId', lessonId), intParam('studentId', studentId)])
        return result.rowsAffected[0] > 0
    }),
}

// Least-privilege application accessor for a student's marked work.
export const markingDb = {
    // Confirms the student belongs to a class that owns this lesson, and that
    // the lesson belongs to this teacher — ownership chain check before
    // marking runs, not just trusted from the request body.
    validateStudent: async (studentId, lessonId, teacherId, e = pool) =>
        (await exec(e, `
            SELECT s.id
            FROM dbo.students AS s
            JOIN dbo.classes AS c ON c.id = s.class_id
            JOIN dbo.lessons AS l ON l.class_id = c.id
            WHERE s.id = @studentId AND l.id = @lessonId AND c.teacher_id = @teacherId
        `, [
            intParam('studentId', studentId),
            intParam('lessonId', lessonId),
            intParam('teacherId', teacherId),
        ])).recordset[0],

    // Transaction: upsert a student's mark — delete any previous result for
    // this student/lesson pair (re-marking replaces, it doesn't accumulate),
    // then insert the new file, OCR, and grade rows in FK order.
    // Called only by the local Luna batch (scripts/run-luna-batch.mjs), so it
    // writes general_marking, a local-only column (db:migrate:general-marking);
    // the workers save live results through workers/SQL.
    markStudent: async (
        studentId,
        lessonId,
        fileName,
        mimeType,
        ocrText,
        gradeJson,
        aggregationResultJson = null,
        finalResultJson = null,
        generalMarkingJson = null
    ) =>
        inTransaction(async (transaction) => {
            const existing = (await exec(transaction, `
                SELECT mr.ocr_id, so.file_id
                FROM dbo.marking_results AS mr
                JOIN dbo.student_ocr AS so ON so.id = mr.ocr_id
                WHERE mr.lesson_id = @lessonId AND mr.student_id = @studentId
            `, [
                intParam('lessonId', lessonId),
                intParam('studentId', studentId),
            ])).recordset

            if (existing.length > 0) {
                const { ocr_id, file_id } = existing[0]

                await exec(transaction, `
                    DELETE FROM dbo.marking_results
                    WHERE lesson_id = @lessonId AND student_id = @studentId
                `, [
                    intParam('lessonId', lessonId),
                    intParam('studentId', studentId),
                ])
                await exec(transaction, `
                    DELETE FROM dbo.student_ocr WHERE id = @ocrId
                `, [intParam('ocrId', ocr_id)])
                await exec(transaction, `
                    DELETE FROM dbo.student_files WHERE id = @fileId
                `, [intParam('fileId', file_id)])
            }

            const file = (await exec(transaction, `
                INSERT INTO dbo.student_files (student_id, lesson_id, file_name, mime_type)
                OUTPUT INSERTED.id
                VALUES (@studentId, @lessonId, @fileName, @mimeType)
            `, [
                intParam('studentId', studentId),
                intParam('lessonId', lessonId),
                textParam('fileName', 255, fileName),
                textParam('mimeType', 100, mimeType),
            ])).recordset[0]

            const ocr = (await exec(transaction, `
                INSERT INTO dbo.student_ocr (file_id, ocr_text)
                OUTPUT INSERTED.id
                VALUES (@fileId, @ocrText)
            `, [
                intParam('fileId', file.id),
                textParam('ocrText', sql.MAX, ocrText),
            ])).recordset[0]

            await exec(transaction, `
                INSERT INTO dbo.marking_results (
                    lesson_id,
                    student_id,
                    ocr_id,
                    student_grade,
                    aggregation_result,
                    final_result,
                    general_marking
                )
                VALUES (
                    @lessonId,
                    @studentId,
                    @ocrId,
                    @grade,
                    @aggregationResult,
                    @finalResult,
                    @generalMarking
                )
            `, [
                intParam('lessonId', lessonId),
                intParam('studentId', studentId),
                intParam('ocrId', ocr.id),
                textParam('grade', sql.MAX, gradeJson),
                nullableTextParam('aggregationResult', sql.MAX, aggregationResultJson),
                nullableTextParam('finalResult', sql.MAX, finalResultJson),
                nullableTextParam('generalMarking', sql.MAX, generalMarkingJson),
            ])
        }),

    // Lightweight true/false check for whether a result already exists for
    // this student in this lesson — a student can belong to multiple
    // lessons, so both ids are required to identify the right row. Scoped
    // to the teacher's own classes, same join as getResults/validateStudent.
    // Only checks presence of student_grade, never returns its contents.
    checkResultPresence: async (studentId, lessonId, teacherId, e = pool) => {
        const result = (await exec(e, `
            SELECT mr.student_grade
            FROM dbo.marking_results AS mr
            JOIN dbo.lessons AS l ON l.id = mr.lesson_id
            JOIN dbo.classes AS c ON c.id = l.class_id
            WHERE mr.lesson_id = @lessonId AND mr.student_id = @studentId AND c.teacher_id = @teacherId
        `, [
            intParam('lessonId', lessonId),
            intParam('studentId', studentId),
            intParam('teacherId', teacherId),
        ])).recordset[0]

        return result?.student_grade != null
    },

    // Fetch all marking results for a lesson, scoped to the teacher's own classes.
    getResults: async (lessonId, teacherId, e = pool) =>
        (await exec(e, `
            SELECT mr.student_id, mr.student_grade, mr.aggregation_result,
                   mr.final_result, mr.marked_at
            FROM dbo.marking_results AS mr
            JOIN dbo.lessons AS l ON l.id = mr.lesson_id
            JOIN dbo.classes AS c ON c.id = l.class_id
            WHERE mr.lesson_id = @lessonId AND c.teacher_id = @teacherId
        `, [
            intParam('lessonId', lessonId),
            intParam('teacherId', teacherId),
        ])).recordset,
}

// Durable lifecycle for asynchronous marking. The backend creates a queued
// job before publishing it, then exposes the worker-owned status through an
// ownership-scoped read route.
export const markingJobDb = {
    // One statement makes every selected student visible to batch planning at
    // the same time. Recovery can publish rows if the HTTP publisher stops.
    createQueuedBulk: async (teacherId, lessonId, studentIds, e = pool) =>
        (await exec(e, `
            INSERT INTO dbo.marking_jobs
                (teacher_id, lesson_id, student_id, status, recovery_due_at)
            OUTPUT CONVERT(NVARCHAR(36), INSERTED.job_id) AS job_id,
                   INSERTED.student_id
            SELECT @teacherId, @lessonId, ids.student_id, N'queued', SYSUTCDATETIME()
            FROM OPENJSON(@studentIds) WITH (student_id INT '$') AS ids
        `, [
            intParam('teacherId', teacherId),
            intParam('lessonId', lessonId),
            textParam('studentIds', 4000, JSON.stringify(studentIds)),
        ])).recordset,

    createQueued: async (teacherId, lessonId, studentId, e = pool) =>
        (await exec(e, `
            INSERT INTO dbo.marking_jobs
                (teacher_id, lesson_id, student_id, status, recovery_due_at)
            OUTPUT CONVERT(NVARCHAR(36), INSERTED.job_id) AS job_id
            VALUES (@teacherId, @lessonId, @studentId, N'queued',
                    DATEADD(SECOND, 60, SYSUTCDATETIME()))
        `, [
            intParam('teacherId', teacherId),
            intParam('lessonId', lessonId),
            intParam('studentId', studentId),
        ])).recordset[0],

    markPublished: async (jobId, attemptCount = 0) =>
        exec(pool, `
            UPDATE dbo.marking_jobs
            SET recovery_due_at = NULL, recovery_enqueued_at = NULL,
                updated_at = SYSUTCDATETIME()
            WHERE job_id = @jobId AND status = N'queued'
              AND attempt_count = @attemptCount
        `, [uuidParam('jobId', jobId), intParam('attemptCount', attemptCount)]),

    // If queue publication fails, remove the not-yet-published row so SQL
    // does not claim that work is queued when Service Bus never accepted it.
    deleteQueued: async (jobId, e = pool) =>
        exec(e, `
            DELETE FROM dbo.marking_jobs
            WHERE job_id = @jobId AND status = N'queued'
        `, [uuidParam('jobId', jobId)]),

    listLatestForLesson: async (lessonId, teacherId, e = pool) =>
        (await exec(e, `
            WITH latest_jobs AS (
                SELECT
                    mj.job_id,
                    mj.student_id,
                    mj.status,
                    mj.attempt_count,
                    mj.marking_attempt_count,
                    mj.error_message,
                    mj.queued_at,
                    mj.processing_at,
                    mj.marking_at,
                    mj.completed_at,
                    ROW_NUMBER() OVER (
                        PARTITION BY mj.student_id
                        ORDER BY mj.queued_at DESC, mj.job_id DESC
                    ) AS row_number
                FROM dbo.marking_jobs AS mj
                JOIN dbo.lessons AS l ON l.id = mj.lesson_id
                JOIN dbo.classes AS c ON c.id = l.class_id
                WHERE mj.lesson_id = @lessonId
                  AND mj.teacher_id = @teacherId
                  AND c.teacher_id = @teacherId
            )
            SELECT
                CONVERT(NVARCHAR(36), job_id) AS job_id,
                student_id,
                status,
                attempt_count,
                marking_attempt_count,
                error_message,
                queued_at,
                processing_at,
                marking_at,
                completed_at
            FROM latest_jobs
            WHERE row_number = 1
        `, [
            intParam('lessonId', lessonId),
            intParam('teacherId', teacherId),
        ])).recordset,

    recoverExpiredAttempts: async () =>
        exec(pool, `
            ${STUDENT_OCR_RETRY_ENABLED ? `
            UPDATE tries
            SET outcome = N'interrupted', finished_at = SYSUTCDATETIME()
            FROM dbo.marking_ocr_tries AS tries
            JOIN dbo.marking_jobs AS jobs ON jobs.try_id = tries.try_id
            WHERE jobs.status = N'processing'
              AND tries.outcome = N'processing'
              AND (jobs.lease_expires_at <= SYSUTCDATETIME()
                   OR jobs.attempt_deadline_at <= SYSUTCDATETIME());
            ` : ''}
            UPDATE dbo.marking_jobs
            SET status = CASE WHEN attempt_count >= @maxAttempts THEN N'failed' ELSE N'queued' END,
                owner_id = NULL, attempt_id = NULL, lease_expires_at = NULL,
                recovery_due_at = CASE WHEN attempt_count >= @maxAttempts
                    THEN NULL ELSE SYSUTCDATETIME() END,
                recovery_enqueued_at = NULL,
                error_message = N'Previous student marking attempt stopped responding',
                updated_at = SYSUTCDATETIME()
            WHERE (status = N'processing'
                   OR (status = N'marking' AND ocr_id IS NULL))
              AND (lease_expires_at <= SYSUTCDATETIME()
                   OR attempt_deadline_at <= SYSUTCDATETIME())
        `, [intParam('maxAttempts', STUDENT_MARKING_MAX_ATTEMPTS)]),

    failExhaustedQueued: async () =>
        exec(pool, `
            UPDATE dbo.marking_jobs
            SET status = N'failed', recovery_due_at = NULL,
                error_message = N'Student marking failed after maximum attempts',
                updated_at = SYSUTCDATETIME()
            WHERE status = N'queued' AND attempt_count >= @maxAttempts
        `, [intParam('maxAttempts', STUDENT_MARKING_MAX_ATTEMPTS)]),

    reserveRecoveryJobs: async () =>
        (await exec(pool, `
            UPDATE TOP (25) dbo.marking_jobs
            SET recovery_enqueued_at = SYSUTCDATETIME(),
                updated_at = SYSUTCDATETIME()
            OUTPUT CONVERT(NVARCHAR(36), INSERTED.job_id) AS job_id,
                   INSERTED.teacher_id, INSERTED.lesson_id, INSERTED.student_id,
                   INSERTED.attempt_count
                   ${STUDENT_OCR_RETRY_ENABLED ? ', INSERTED.ocr_retry_pending' : ''}
            WHERE status = N'queued' AND recovery_due_at <= SYSUTCDATETIME()
              AND attempt_count < @maxAttempts
              AND (recovery_enqueued_at IS NULL OR recovery_enqueued_at <=
                   DATEADD(SECOND, -@resendSeconds, SYSUTCDATETIME()))
        `, [intParam('maxAttempts', STUDENT_MARKING_MAX_ATTEMPTS),
            intParam('resendSeconds', STUDENT_MARKING_RECOVERY_RESEND_SECONDS)])).recordset,

    // True while any job is one this recovery scan looks after
    // (services/studentMarkingRecovery.js): queued, processing, or marking
    // without an OCR id. The worker's scan looks after the rest. The scan
    // stops when this is false, so an idle app sends SQL nothing.
    hasUnfinishedJobs: async () =>
        (await exec(pool, `
            SELECT CASE WHEN EXISTS (
                SELECT 1 FROM dbo.marking_jobs
                WHERE status IN (N'queued', N'processing')
                   OR (status = N'marking' AND ocr_id IS NULL)
            ) THEN 1 ELSE 0 END AS unfinished
        `)).recordset[0].unfinished === 1,
}

export const markSchemeJobDb = {
    createPending: async (teacherId, classId, fileName, mimeType) =>
        (await exec(pool, `
            INSERT INTO dbo.mark_scheme_jobs (teacher_id, class_id, file_name, mime_type)
            OUTPUT CONVERT(NVARCHAR(36), INSERTED.job_id) AS job_id
            SELECT @teacherId, c.id, @fileName, @mimeType
            FROM dbo.classes AS c
            WHERE c.id = @classId AND c.teacher_id = @teacherId
        `, [
            intParam('teacherId', teacherId),
            intParam('classId', classId),
            textParam('fileName', 255, fileName),
            textParam('mimeType', 100, mimeType),
        ])).recordset[0],

    setBlobName: async (jobId, teacherId, blobName) =>
        exec(pool, `
            UPDATE dbo.mark_scheme_jobs SET blob_name = @blobName, updated_at = SYSUTCDATETIME()
            WHERE job_id = @jobId AND teacher_id = @teacherId AND status = N'awaiting_upload'
        `, [
            uuidParam('jobId', jobId), intParam('teacherId', teacherId),
            textParam('blobName', 512, blobName),
        ]),

    findOwned: async (jobId, teacherId) =>
        (await exec(pool, `
            SELECT CONVERT(NVARCHAR(36), j.job_id) AS job_id, j.teacher_id, j.class_id,
                   j.blob_name, j.blob_etag, j.file_name, j.mime_type, j.status,
                   j.lesson_id, j.has_multiple_questions, j.error_message,
                   j.created_at, j.queued_at, j.processing_at, j.ocr_at, j.completed_at
            FROM dbo.mark_scheme_jobs AS j
            JOIN dbo.classes AS c ON c.id = j.class_id
            WHERE j.job_id = @jobId AND j.teacher_id = @teacherId
              AND c.teacher_id = @teacherId
        `, [uuidParam('jobId', jobId), intParam('teacherId', teacherId)])).recordset[0],

    // Queues an uploaded mark scheme, taking a slot from the teacher's mark
    // scheme limit (config/limits.js markSchemeQueue) in the same
    // transaction. With none left it throws a LimitError and the job stays
    // waiting to be queued. Later attempts by the consumer take no slot.
    // -> { queued: true, eventId } (the slot, refunded if the send fails) |
    //    { queued: false } when the job wasn't waiting to be queued
    markQueued: async (jobId, teacherId, etag) => inTransaction(async transaction => {
        const updated = (await exec(transaction, `
            UPDATE dbo.mark_scheme_jobs
            SET status = N'queued', blob_etag = @etag,
                queued_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME(),
                recovery_due_at = DATEADD(SECOND, @resendSeconds, SYSUTCDATETIME()),
                recovery_enqueued_at = NULL
            WHERE job_id = @jobId AND teacher_id = @teacherId
              AND status = N'awaiting_upload' AND blob_name IS NOT NULL
        `, [
            uuidParam('jobId', jobId), intParam('teacherId', teacherId),
            textParam('etag', 128, etag),
            intParam('resendSeconds', MARK_SCHEME_RECOVERY_RESEND_SECONDS),
        ])).rowsAffected[0] === 1
        if (!updated) return { queued: false }
        const slot = await takeLimitSlot(transaction, 'markSchemeQueue', teacherSubject(teacherId))
        if (!slot.allowed) throw new LimitError('markSchemeQueue', slot.retryAfterSeconds)
        return { queued: true, eventId: slot.eventId }
    }),

    restorePending: async (jobId, teacherId) =>
        exec(pool, `
            UPDATE dbo.mark_scheme_jobs
            SET status = N'awaiting_upload', blob_etag = NULL,
                queued_at = NULL, recovery_due_at = NULL,
                recovery_enqueued_at = NULL, updated_at = SYSUTCDATETIME()
            WHERE job_id = @jobId AND teacher_id = @teacherId AND status = N'queued'
        `, [uuidParam('jobId', jobId), intParam('teacherId', teacherId)]),

    claimProcessing: async (jobId, ownerId, attemptId) =>
        inTransaction(async (transaction) => {
            // Serialize slot allocation across all backend replicas. A SQL
            // transaction lock prevents two replicas from both claiming the
            // same remaining slot.
            const allocationLock = (await exec(transaction, `
                DECLARE @result INT;
                EXEC @result = sys.sp_getapplock
                    @Resource = N'mark-scheme-processing-slots',
                    @LockMode = N'Exclusive',
                    @LockOwner = N'Transaction',
                    @LockTimeout = 10000;
                SELECT @result AS result;
            `)).recordset[0]?.result
            if (typeof allocationLock !== 'number' || allocationLock < 0) {
                throw new Error('Could not reserve mark scheme processing slot')
            }

            const active = (await exec(transaction, `
                SELECT COUNT(*) AS total FROM dbo.mark_scheme_jobs
                WHERE status IN (N'processing', N'ocr')
                  AND lease_expires_at > SYSUTCDATETIME()
            `)).recordset[0].total
            if (active >= MARK_SCHEME_MAX_CONCURRENT) return undefined

            return (await exec(transaction, `
            UPDATE dbo.mark_scheme_jobs
            SET status = N'processing', owner_id = @ownerId, attempt_id = @attemptId,
                attempt_count = attempt_count + 1,
                processing_at = SYSUTCDATETIME(), ocr_at = NULL,
                heartbeat_at = SYSUTCDATETIME(),
                lease_expires_at = DATEADD(SECOND, @leaseSeconds, SYSUTCDATETIME()),
                attempt_deadline_at = DATEADD(SECOND, @leaseSeconds, SYSUTCDATETIME()),
                recovery_due_at = NULL, recovery_enqueued_at = NULL,
                error_message = NULL, updated_at = SYSUTCDATETIME()
            OUTPUT INSERTED.teacher_id, INSERTED.class_id, INSERTED.blob_name,
                   INSERTED.blob_etag, INSERTED.file_name, INSERTED.mime_type,
                   INSERTED.attempt_count, INSERTED.attempt_deadline_at
            WHERE job_id = @jobId AND status = N'queued'
              AND attempt_count < @maxAttempts
            `, [
                uuidParam('jobId', jobId),
                textParam('ownerId', 128, ownerId),
                uuidParam('attemptId', attemptId),
                intParam('leaseSeconds', MARK_SCHEME_LEASE_SECONDS),
                intParam('maxAttempts', MARK_SCHEME_MAX_ATTEMPTS),
            ])).recordset[0]
        }),

    getProcessingState: async (jobId) =>
        (await exec(pool, `
            SELECT status, attempt_count, lease_expires_at
            FROM dbo.mark_scheme_jobs WHERE job_id = @jobId
        `, [uuidParam('jobId', jobId)])).recordset[0],

    heartbeat: async (jobId, attemptId) =>
        (await exec(pool, `
            UPDATE dbo.mark_scheme_jobs
            SET heartbeat_at = SYSUTCDATETIME(),
                lease_expires_at = DATEADD(SECOND, @leaseSeconds, SYSUTCDATETIME()),
                updated_at = SYSUTCDATETIME()
            WHERE job_id = @jobId AND attempt_id = @attemptId
              AND status IN (N'processing', N'ocr')
              AND lease_expires_at > SYSUTCDATETIME()
              AND attempt_deadline_at > SYSUTCDATETIME()
        `, [
            uuidParam('jobId', jobId), uuidParam('attemptId', attemptId),
            intParam('leaseSeconds', MARK_SCHEME_LEASE_SECONDS),
        ])).rowsAffected[0] === 1,

    markOcr: async (jobId, attemptId) =>
        inTransaction(async (transaction) => {
            // Reserve the provider quota immediately before the OCR request,
            // after Blob download. This is a global rolling-minute gate.
            const allocationLock = (await exec(transaction, `
                DECLARE @result INT;
                EXEC @result = sys.sp_getapplock
                    @Resource = N'mark-scheme-processing-slots',
                    @LockMode = N'Exclusive',
                    @LockOwner = N'Transaction',
                    @LockTimeout = 10000;
                SELECT @result AS result;
            `)).recordset[0]?.result
            if (typeof allocationLock !== 'number' || allocationLock < 0) {
                throw new Error('Could not reserve mark scheme OCR allowance')
            }
            const owned = (await exec(transaction, `
                SELECT 1 AS owned FROM dbo.mark_scheme_jobs
                WHERE job_id = @jobId AND attempt_id = @attemptId
                  AND status = N'processing'
                  AND lease_expires_at > SYSUTCDATETIME()
                  AND attempt_deadline_at > SYSUTCDATETIME()
            `, [uuidParam('jobId', jobId), uuidParam('attemptId', attemptId)])).recordset[0]
            if (!owned) return false

            await exec(transaction, `
                DELETE FROM dbo.mark_scheme_ocr_admissions
                WHERE started_at <= DATEADD(DAY, -1, SYSUTCDATETIME())
            `)
            const recentStarts = (await exec(transaction, `
                SELECT COUNT(*) AS total FROM dbo.mark_scheme_ocr_admissions
                WHERE started_at > DATEADD(SECOND, -60, SYSUTCDATETIME())
            `)).recordset[0].total
            if (recentStarts >= MARK_SCHEME_OCR_STARTS_PER_MINUTE) return 'rate_limited'

            const admitted = (await exec(transaction, `
                UPDATE dbo.mark_scheme_jobs
                SET status = N'ocr', ocr_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME()
                WHERE job_id = @jobId AND attempt_id = @attemptId
                  AND status = N'processing'
                  AND lease_expires_at > SYSUTCDATETIME()
                  AND attempt_deadline_at > SYSUTCDATETIME()
            `, [uuidParam('jobId', jobId), uuidParam('attemptId', attemptId)])).rowsAffected[0] === 1
            if (!admitted) return false
            await exec(transaction, `
                INSERT INTO dbo.mark_scheme_ocr_admissions (attempt_id)
                VALUES (@attemptId)
            `, [uuidParam('attemptId', attemptId)])
            return true
        }),

    // final: fail the job now instead of re-queueing it while attempts
    // remain -- for a file the checks rejected, which no retry can fix.
    finishAttemptWithError: async (jobId, attemptId, message, { final = false } = {}) =>
        (await exec(pool, `
            UPDATE dbo.mark_scheme_jobs
            SET status = CASE WHEN attempt_count >= @maxAttempts OR @final = 1
                    THEN N'failed' ELSE N'queued' END,
                owner_id = NULL, attempt_id = NULL, lease_expires_at = NULL,
                recovery_due_at = CASE WHEN attempt_count >= @maxAttempts OR @final = 1
                    THEN NULL ELSE SYSUTCDATETIME() END,
                recovery_enqueued_at = NULL,
                error_message = @message, updated_at = SYSUTCDATETIME()
            OUTPUT INSERTED.status
            WHERE job_id = @jobId AND attempt_id = @attemptId
              AND status IN (N'processing', N'ocr')
        `, [
            uuidParam('jobId', jobId), uuidParam('attemptId', attemptId),
            textParam('message', 500, message),
            intParam('maxAttempts', MARK_SCHEME_MAX_ATTEMPTS),
            intParam('final', final ? 1 : 0),
        ])).recordset[0]?.status,

    recoverExpiredAttempts: async () =>
        exec(pool, `
            UPDATE dbo.mark_scheme_jobs
            SET status = CASE WHEN attempt_count >= @maxAttempts THEN N'failed' ELSE N'queued' END,
                owner_id = NULL, attempt_id = NULL, lease_expires_at = NULL,
                recovery_due_at = CASE WHEN attempt_count >= @maxAttempts
                    THEN NULL ELSE SYSUTCDATETIME() END,
                recovery_enqueued_at = NULL,
                error_message = N'Previous mark scheme attempt stopped responding',
                updated_at = SYSUTCDATETIME()
            WHERE status IN (N'processing', N'ocr')
              AND lease_expires_at <= SYSUTCDATETIME()
        `, [intParam('maxAttempts', MARK_SCHEME_MAX_ATTEMPTS)]),

    failExhaustedQueued: async () =>
        exec(pool, `
            UPDATE dbo.mark_scheme_jobs
            SET status = N'failed', recovery_due_at = NULL,
                error_message = N'Mark scheme processing failed after maximum attempts',
                updated_at = SYSUTCDATETIME()
            WHERE status = N'queued' AND attempt_count >= @maxAttempts
        `, [intParam('maxAttempts', MARK_SCHEME_MAX_ATTEMPTS)]),

    reserveRecoveryJobs: async () =>
        (await exec(pool, `
            UPDATE TOP (25) dbo.mark_scheme_jobs
            SET recovery_enqueued_at = SYSUTCDATETIME(),
                updated_at = SYSUTCDATETIME()
            OUTPUT CONVERT(NVARCHAR(36), INSERTED.job_id) AS job_id
            WHERE status = N'queued' AND recovery_due_at <= SYSUTCDATETIME()
              AND (recovery_enqueued_at IS NULL OR recovery_enqueued_at <=
                   DATEADD(SECOND, -@resendSeconds, SYSUTCDATETIME()))
        `, [
            intParam('resendSeconds', MARK_SCHEME_RECOVERY_RESEND_SECONDS),
        ])).recordset,

    // True while any job is one the recovery scan looks after
    // (services/markSchemeConsumer.js): queued, processing or in OCR. The
    // scan stops when this is false, so an idle app sends SQL nothing.
    hasUnfinishedJobs: async () =>
        (await exec(pool, `
            SELECT CASE WHEN EXISTS (
                SELECT 1 FROM dbo.mark_scheme_jobs WHERE status IN (N'queued', N'processing', N'ocr')
            ) THEN 1 ELSE 0 END AS unfinished
        `)).recordset[0].unfinished === 1,

    completeWithLesson: async (jobId, attemptId, job, file, ocrResult) =>
        inTransaction(async (transaction) => {
            const current = (await exec(transaction, `
                SELECT status, lesson_id, attempt_id,
                    CASE WHEN attempt_deadline_at > SYSUTCDATETIME()
                          AND lease_expires_at > SYSUTCDATETIME()
                        THEN CAST(1 AS BIT) ELSE CAST(0 AS BIT) END AS before_deadline
                FROM dbo.mark_scheme_jobs WITH (UPDLOCK, HOLDLOCK)
                WHERE job_id = @jobId AND teacher_id = @teacherId
            `, [uuidParam('jobId', jobId), intParam('teacherId', job.teacher_id)])).recordset[0]

            if (!current) throw new Error('Mark scheme job not found')
            if (current.status === 'complete') return current.lesson_id
            if (current.status !== 'ocr' ||
                String(current.attempt_id).toLowerCase() !== attemptId.toLowerCase() ||
                !current.before_deadline) {
                throw new Error('Mark scheme attempt no longer owns job')
            }

            const lessonId = await lessonDb.createLesson(
                file.originalname.replace(/\.[^.]+$/, ''),
                job.class_id,
                file.originalname,
                file.mimetype,
                ocrResult.text,
                ocrResult.structured_scheme,
                ocrResult.thread_scheme,
                transaction,
                { jobId, attemptId }
            )
            const hasMultiple = (() => {
                try {
                    const parsed = JSON.parse(ocrResult.structured_scheme || '{}')
                    return parsed.paper_type === 'multi'
                } catch { return false }
            })()

            const completion = await exec(transaction, `
                UPDATE dbo.mark_scheme_jobs
                SET status = N'complete', lesson_id = @lessonId,
                    has_multiple_questions = @hasMultiple, error_message = NULL,
                    completed_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME(),
                    lease_expires_at = NULL, recovery_due_at = NULL,
                    recovery_enqueued_at = NULL
                WHERE job_id = @jobId AND teacher_id = @teacherId
                  AND attempt_id = @attemptId AND status = N'ocr'
                  AND lease_expires_at > SYSUTCDATETIME()
                  AND attempt_deadline_at > SYSUTCDATETIME()
            `, [
                uuidParam('jobId', jobId), intParam('teacherId', job.teacher_id),
                uuidParam('attemptId', attemptId),
                intParam('lessonId', lessonId),
                { name: 'hasMultiple', type: sql.Bit, value: hasMultiple },
            ])
            if (completion.rowsAffected[0] !== 1) {
                throw new Error('Mark scheme attempt timed out before completion')
            }
            return lessonId
        }),
}

// Every class/student method keeps the same optional executor signature so the
// route layer can compose multiple accessors into one mssql transaction.
export const classDb = {
    listClasses: async (teacherId, e = pool) =>
        (await exec(e, `
            SELECT
                c.id,
                c.class_name,
                c.year_group_id,
                CAST(COUNT(s.id) AS INT) AS student_count
            FROM dbo.classes AS c
            LEFT JOIN dbo.students AS s ON s.class_id = c.id
            WHERE c.teacher_id = @teacherId
            GROUP BY c.id, c.class_name, c.year_group_id
            ORDER BY c.class_name
        `, [
            intParam('teacherId', teacherId),
        ])).recordset,

    findClassById: async (classId, teacherId, e = pool) =>
        (await exec(e, `
            SELECT id, class_name, year_group_id
            FROM dbo.classes
            WHERE id = @classId AND teacher_id = @teacherId
        `, [
            intParam('classId', classId),
            intParam('teacherId', teacherId),
        ])).recordset[0],

    findClassByName: async (className, teacherId, e = pool) =>
        (await exec(e, `
            SELECT id
            FROM dbo.classes
            WHERE class_name = @className AND teacher_id = @teacherId
        `, [
            textParam('className', 100, className),
            intParam('teacherId', teacherId),
        ])).recordset[0],

    findClassByNameExcluding: async (className, teacherId, classId, e = pool) =>
        (await exec(e, `
            SELECT id
            FROM dbo.classes
            WHERE class_name = @className
              AND teacher_id = @teacherId
              AND id <> @classId
        `, [
            textParam('className', 100, className),
            intParam('teacherId', teacherId),
            intParam('classId', classId),
        ])).recordset[0],

    // The caps (config/limits.js MAX_CLASSES_PER_TEACHER and
    // MAX_STUDENTS_PER_CLASS) count under an update lock held until the
    // transaction ends, so two requests can't both add the last one. Pass
    // the transaction that does the insert.
    countClassesForUpdate: async (teacherId, transaction) =>
        (await exec(transaction, `
            SELECT COUNT(*) AS total FROM dbo.classes WITH (UPDLOCK, HOLDLOCK)
            WHERE teacher_id = @teacherId
        `, [intParam('teacherId', teacherId)])).recordset[0].total,

    countStudentsForUpdate: async (classId, transaction) =>
        (await exec(transaction, `
            SELECT COUNT(*) AS total FROM dbo.students WITH (UPDLOCK, HOLDLOCK)
            WHERE class_id = @classId
        `, [intParam('classId', classId)])).recordset[0].total,

    validateYear: async (yearId, e = pool) =>
        (await exec(e, `
            SELECT id
            FROM dbo.year_groups
            WHERE id = @yearId
        `, [
            intParam('yearId', yearId),
        ])).recordset[0],

    insertClass: async (className, yearGroupId, teacherId, e = pool) =>
        (await exec(e, `
            INSERT INTO dbo.classes (class_name, year_group_id, teacher_id)
            OUTPUT INSERTED.id
            VALUES (@className, @yearGroupId, @teacherId)
        `, [
            textParam('className', 100, className),
            intParam('yearGroupId', yearGroupId),
            intParam('teacherId', teacherId),
        ])).recordset[0],

    updateClass: async (className, yearGroupId, classId, e = pool) =>
        exec(e, `
            UPDATE dbo.classes
            SET class_name = @className, year_group_id = @yearGroupId
            WHERE id = @classId
        `, [
            textParam('className', 100, className),
            intParam('yearGroupId', yearGroupId),
            intParam('classId', classId),
        ]),

    listStudents: async (classId, e = pool) =>
        (await exec(e, `
            SELECT id, student_name
            FROM dbo.students
            WHERE class_id = @classId
            ORDER BY student_name
        `, [
            intParam('classId', classId),
        ])).recordset,

    findStudentByName: async (studentName, classId, e = pool) =>
        (await exec(e, `
            SELECT id
            FROM dbo.students
            WHERE student_name = @studentName AND class_id = @classId
        `, [
            textParam('studentName', 100, studentName),
            intParam('classId', classId),
        ])).recordset[0],

    findStudentByNameExcluding: async (studentName, classId, studentId, e = pool) =>
        (await exec(e, `
            SELECT id
            FROM dbo.students
            WHERE student_name = @studentName
              AND class_id = @classId
              AND id <> @studentId
        `, [
            textParam('studentName', 100, studentName),
            intParam('classId', classId),
            intParam('studentId', studentId),
        ])).recordset[0],

    findStudentById: async (studentId, classId, e = pool) =>
        (await exec(e, `
            SELECT id
            FROM dbo.students
            WHERE id = @studentId AND class_id = @classId
        `, [
            intParam('studentId', studentId),
            intParam('classId', classId),
        ])).recordset[0],

    insertStudent: async (studentName, classId, e = pool) =>
        (await exec(e, `
            INSERT INTO dbo.students (student_name, class_id)
            OUTPUT INSERTED.id
            VALUES (@studentName, @classId)
        `, [
            textParam('studentName', 100, studentName),
            intParam('classId', classId),
        ])).recordset[0],

    updateStudent: async (studentName, studentId, e = pool) =>
        exec(e, `
            UPDATE dbo.students
            SET student_name = @studentName
            WHERE id = @studentId
        `, [
            textParam('studentName', 100, studentName),
            intParam('studentId', studentId),
        ]),

    // Delete the student and their derived data in foreign-key-safe order.
    deleteStudent: async (studentId) =>
        inTransaction(async (transaction) => {
            // Teacher reviews and blind-check picks reference the student.
            await exec(transaction, `
                DELETE FROM dbo.mark_reviews WHERE student_id = @studentId;
                DELETE FROM dbo.review_blind_picks WHERE student_id = @studentId;
            `, [intParam('studentId', studentId)])

            // Marking jobs reference the student without ON DELETE CASCADE, so
            // a student who had ever been queued for marking could not be
            // deleted. Their OCR try records (marking_ocr_tries) cascade from
            // the job. A job still in flight loses its row, so the worker's
            // attempt-fenced writes stop matching and nothing is saved.
            await exec(transaction, `
                DELETE FROM dbo.marking_jobs
                WHERE student_id = @studentId
            `, [intParam('studentId', studentId)])

            await exec(transaction, `
                DELETE FROM dbo.marking_results
                WHERE student_id = @studentId
            `, [intParam('studentId', studentId)])

            await exec(transaction, `
                DELETE FROM dbo.student_ocr
                WHERE file_id IN (
                    SELECT id
                    FROM dbo.student_files
                    WHERE student_id = @studentId
                )
            `, [intParam('studentId', studentId)])

            await exec(transaction, `
                DELETE FROM dbo.student_files
                WHERE student_id = @studentId
            `, [intParam('studentId', studentId)])

            await exec(transaction, `
                DELETE FROM dbo.students
                WHERE id = @studentId
            `, [intParam('studentId', studentId)])
        }),

    // Execute fn atomically. fn receives an mssql Transaction which can be
    // passed unchanged to any accessor's optional executor argument.
    transaction: (fn) => inTransaction(fn),
}

const nullableIntParam = (name, value) =>
    value === null || value === undefined ? { name, type: sql.Int, value: null } : intParam(name, value)

const nullableDecimalParam = (name, value) => {
    if (value !== null && value !== undefined && !Number.isFinite(value)) {
        throw new TypeError(`${name} must be a number or null`)
    }
    return { name, type: sql.Decimal(6, 3), value: value ?? null }
}

// Every query is scoped to the teacher's own classes, same join as getResults.
const SQL_REVIEW_RESULTS = `
    SELECT mr.id AS result_id, mr.student_id, s.student_name,
           mr.student_grade, mr.final_result, mr.marked_at,
           r.id AS review_id, r.review_mode, r.outcome, r.teacher_level,
           r.teacher_mark, r.reason_codes, r.reviewed_at,
           CASE WHEN p.id IS NULL THEN 0 ELSE 1 END AS blind_pick
    FROM dbo.marking_results AS mr
    JOIN dbo.lessons AS l ON l.id = mr.lesson_id
    JOIN dbo.classes AS c ON c.id = l.class_id
    JOIN dbo.students AS s ON s.id = mr.student_id
    LEFT JOIN dbo.mark_reviews AS r ON r.marking_result_id = mr.id
    LEFT JOIN dbo.review_blind_picks AS p
        ON p.lesson_id = mr.lesson_id AND p.student_id = mr.student_id
    WHERE mr.lesson_id = @lessonId AND c.teacher_id = @teacherId
`

// Teacher reviews of marked essays (see mark_reviews in db/schema.sql).
export const reviewDb = {
    listResults: async (lessonId, teacherId, e = pool) =>
        (await exec(e, SQL_REVIEW_RESULTS, [
            intParam('lessonId', lessonId),
            intParam('teacherId', teacherId),
        ])).recordset,

    getResult: async (lessonId, studentId, teacherId, e = pool) =>
        (await exec(e, `${SQL_REVIEW_RESULTS} AND mr.student_id = @studentId`, [
            intParam('lessonId', lessonId),
            intParam('teacherId', teacherId),
            intParam('studentId', studentId),
        ])).recordset[0],

    // Picks the lesson's blind-check essays once, the first time it is asked
    // with enough marked essays. chooseStudentIds(markedStudentIds) returns
    // the ones to pick (possibly none, e.g. too few essays yet). Locked so two
    // requests at once can't both pick.
    ensureBlindPicks: async (lessonId, teacherId, chooseStudentIds) =>
        inTransaction(async (transaction) => {
            const existing = (await exec(transaction, `
                SELECT p.student_id
                FROM dbo.review_blind_picks AS p WITH (UPDLOCK, HOLDLOCK)
                JOIN dbo.lessons AS l ON l.id = p.lesson_id
                JOIN dbo.classes AS c ON c.id = l.class_id
                WHERE p.lesson_id = @lessonId AND c.teacher_id = @teacherId
            `, [intParam('lessonId', lessonId), intParam('teacherId', teacherId)])).recordset
            if (existing.length > 0) return existing.map(row => row.student_id)

            const marked = (await exec(transaction, `
                SELECT mr.student_id
                FROM dbo.marking_results AS mr
                JOIN dbo.lessons AS l ON l.id = mr.lesson_id
                JOIN dbo.classes AS c ON c.id = l.class_id
                WHERE mr.lesson_id = @lessonId AND c.teacher_id = @teacherId
            `, [intParam('lessonId', lessonId), intParam('teacherId', teacherId)])).recordset
            const picked = chooseStudentIds(marked.map(row => row.student_id))
            for (const studentId of picked) {
                await exec(transaction, `
                    INSERT INTO dbo.review_blind_picks (lesson_id, student_id)
                    VALUES (@lessonId, @studentId)
                `, [intParam('lessonId', lessonId), intParam('studentId', studentId)])
            }
            return picked
        }),

    // Insert or update the review of one marking result. A blind review is
    // locked once saved: editing it after the suggestion was revealed would
    // make it no longer blind. Returns { locked: true } in that case.
    // Returns { busy: true } while the essay is being marked again: the
    // re-mark replaces the result and would detach this review. The lesson
    // row is locked first, as queueMarkingRetry locks it, so a retry can't
    // start between this check and the save.
    saveReview: async (review) =>
        inTransaction(async (transaction) => {
            await exec(transaction, `
                SELECT l.id FROM dbo.lessons AS l WITH (UPDLOCK, HOLDLOCK) WHERE l.id = @lessonId
            `, [intParam('lessonId', review.lessonId)])
            const latestJob = (await exec(transaction, `
                SELECT TOP (1) j.status FROM dbo.marking_jobs AS j
                WHERE j.lesson_id = @lessonId AND j.student_id = @studentId
                ORDER BY j.queued_at DESC, j.job_id DESC
            `, [intParam('lessonId', review.lessonId), intParam('studentId', review.studentId)])).recordset[0]
            if (['queued', 'processing', 'marking_queued', 'marking'].includes(latestJob?.status)) {
                return { busy: true }
            }

            const existing = (await exec(transaction, `
                SELECT id, review_mode
                FROM dbo.mark_reviews WITH (UPDLOCK, HOLDLOCK)
                WHERE marking_result_id = @resultId
            `, [intParam('resultId', review.resultId)])).recordset[0]
            if (existing?.review_mode === 'blind') return { locked: true }

            const params = [
                intParam('resultId', review.resultId),
                intParam('lessonId', review.lessonId),
                intParam('studentId', review.studentId),
                intParam('teacherId', review.teacherId),
                textParam('reviewMode', 10, review.reviewMode),
                textParam('outcome', 10, review.outcome),
                nullableTextParam('schemeKey', 32, review.engine.schemeKey),
                nullableTextParam('combineMode', 20, review.engine.combineMode),
                nullableIntParam('runsPerThread', review.engine.runsPerThread),
                nullableDecimalParam('fineScore', review.engine.fineScore),
                nullableIntParam('engineLevel', review.engine.level),
                intParam('engineMark', review.engine.mark),
                intParam('engineMaxMark', review.engine.maxMark),
                textParam('engineMarkedAt', 30, review.engine.markedAt),
                intParam('teacherLevel', review.teacherLevel),
                nullableIntParam('teacherMark', review.teacherMark),
                nullableTextParam('reasonCodes', 200, review.reasonCodes.length ? review.reasonCodes.join(',') : null),
                nullableIntParam('secondsSpent', review.secondsSpent),
            ]
            if (existing) {
                await exec(transaction, `
                    UPDATE dbo.mark_reviews SET
                        teacher_id = @teacherId, outcome = @outcome,
                        teacher_level = @teacherLevel, teacher_mark = @teacherMark,
                        reason_codes = @reasonCodes,
                        -- Time adds up across visits; a save without a time keeps the total.
                        seconds_spent = CASE WHEN @secondsSpent IS NULL THEN seconds_spent
                                             ELSE ISNULL(seconds_spent, 0) + @secondsSpent END,
                        reviewed_at = CONVERT(VARCHAR(19), SYSUTCDATETIME(), 120)
                    WHERE id = @reviewId
                `, [...params, intParam('reviewId', existing.id)])
            } else {
                await exec(transaction, `
                    INSERT INTO dbo.mark_reviews (
                        marking_result_id, lesson_id, student_id, teacher_id,
                        review_mode, outcome, scheme_key, engine_combine_mode,
                        engine_runs_per_thread, engine_fine_score, engine_level,
                        engine_mark, engine_max_mark, engine_marked_at,
                        teacher_level, teacher_mark, reason_codes, seconds_spent
                    ) VALUES (
                        @resultId, @lessonId, @studentId, @teacherId,
                        @reviewMode, @outcome, @schemeKey, @combineMode,
                        @runsPerThread, @fineScore, @engineLevel,
                        @engineMark, @engineMaxMark, @engineMarkedAt,
                        @teacherLevel, @teacherMark, @reasonCodes, @secondsSpent
                    )
                `, params)
            }
            return { locked: false, mode: existing ? 'updated' : 'created' }
        }),
}
