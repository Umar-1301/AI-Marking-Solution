import sql from 'mssql'
import { POOL_SETTINGS, connectWithRetry } from './connect.js'
import {
    MARKING_BATCH_TIMEOUT_MS,
    MARKING_LEASE_SECONDS,
    MARKING_MAX_ATTEMPTS,
    MARKING_MAX_CONCURRENT,
    MARKING_MODEL_CONCURRENCY,
    MARKING_OCR_BATCH_CONCURRENCY,
    MARKING_RECOVERY_RESEND_SECONDS,
    MODEL_MARKING_MAX_ATTEMPTS,
    MODEL_MARKING_LEASE_SECONDS,
    MODEL_MARKING_PUBLISHED_RECHECK_SECONDS,
    MODEL_MARKING_RECOVERY_RESEND_SECONDS,
    OCR_RETRY_ENABLED,
} from '../config/markingProcessing.js'

function requireEnvironmentVariable(name) {
    const value = process.env[name]?.trim()
    if (!value) {
        throw new Error(`${name} environment variable is not set`)
    }
    return value
}

const sqlServer = requireEnvironmentVariable('SQL_SERVER')
const sqlDatabase = requireEnvironmentVariable('SQL_DATABASE')
const sqlUser = process.env.SQL_USER?.trim() || null
const sqlPassword = process.env.SQL_PASSWORD || null
const ocrRetryEnabled = OCR_RETRY_ENABLED

// SQL username and password are a pair. Supplying only one would otherwise
// silently select the production managed-identity path and make the resulting
// authentication failure difficult to diagnose.
if (Boolean(sqlUser) !== Boolean(sqlPassword)) {
    throw new Error('SQL_USER and SQL_PASSWORD must either both be set or both be unset')
}

// Local development connects to the docker-compose SQL Server with SQL
// authentication. In Azure, SQL_USER and SQL_PASSWORD remain unset and the
// worker's own managed identity is used instead, so no database secret is
// stored by the service.
const dbConfig = sqlUser
    ? {
        server: sqlServer,
        database: sqlDatabase,
        user: sqlUser,
        password: sqlPassword,
        options: {
            encrypt: true,
            trustServerCertificate: true,
        },
        connectionTimeout: 30000,
        pool: POOL_SETTINGS,
    }
    : {
        server: sqlServer,
        database: sqlDatabase,
        authentication: { type: 'azure-active-directory-default' },
        options: {
            encrypt: true,
            trustServerCertificate: false,
        },
        connectionTimeout: 30000,
        pool: POOL_SETTINGS,
    }

export const pool = new sql.ConnectionPool(dbConfig)
// The first connection, retried while a paused Azure SQL serverless database
// resumes; later connections wait in the pool (SQL/connect.js).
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

const exec = async (executor, queryText, params = []) => {
    const request = new sql.Request(executor)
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
        try {
            await transaction.rollback()
        } catch (rollbackErr) {
            err.rollbackError = rollbackErr
        }
        throw err
    }
}

const SQL_LESSON_OCR_TEXT = `
    SELECT t.ocr_text, t.structured_scheme, t.thread_extraction,
           t.selected_question_index, t.confirmed_question_text
    FROM dbo.teacher_ocr AS t
    JOIN dbo.lessons AS l ON t.lesson_id = l.id
    JOIN dbo.classes AS c ON l.class_id = c.id
    WHERE l.id = @lessonId AND c.teacher_id = @teacherId
`

// The marking worker only needs the ownership-scoped mark-scheme read that
// the former mark-student route used; unrelated lesson operations stay in the
// backend.
export const lessonDb = {
    getOcrText: async (lessonId, teacherId, executor = pool) =>
        (await exec(executor, SQL_LESSON_OCR_TEXT, [
            intParam('lessonId', lessonId),
            intParam('teacherId', teacherId),
        ])).recordset[0],
}

export const lessonUploadDb = {
    findForStudent: async (lessonId, studentId, teacherId, e = pool) =>
        (await exec(e, `
            SELECT u.blob_name, u.file_name, u.mime_type, u.size_bytes
            FROM dbo.lesson_uploads AS u
            JOIN dbo.lessons AS l ON l.id = u.lesson_id
            JOIN dbo.classes AS c ON c.id = l.class_id
            JOIN dbo.students AS s ON s.id = u.student_id AND s.class_id = l.class_id
            WHERE u.lesson_id = @lessonId AND u.student_id = @studentId
              AND c.teacher_id = @teacherId
        `, [intParam('lessonId', lessonId), intParam('studentId', studentId),
            intParam('teacherId', teacherId)])).recordset[0],
}

// OCR results are durable per original student page. Every mutation is fenced
// by the currently owned marking attempt; a delayed response cannot overwrite
// a page saved by a later worker attempt.
export const markingOcrPageDb = {
    ensure: async (job, attemptId, blobName, pageCount) => inTransaction(async transaction => {
        const owned = (await exec(transaction, `
            SELECT 1 AS owned FROM dbo.marking_jobs WITH (UPDLOCK, HOLDLOCK)
            WHERE job_id = @jobId AND attempt_id = @attemptId
              AND teacher_id = @teacherId AND lesson_id = @lessonId
              AND student_id = @studentId AND status = N'processing'
              AND lease_expires_at > SYSUTCDATETIME()
              AND attempt_deadline_at > SYSUTCDATETIME()
        `, [uuidParam('jobId', job.jobId), uuidParam('attemptId', attemptId),
            intParam('teacherId', job.teacherId), intParam('lessonId', job.lessonId),
            intParam('studentId', job.studentId)])).recordset[0]
        if (!owned) throw new Error('OCR page initialization lost job ownership')
        const existing = (await exec(transaction, `
            SELECT page_index, source_blob_name FROM dbo.marking_ocr_pages WITH (UPDLOCK, HOLDLOCK)
            WHERE job_id = @jobId ORDER BY page_index
        `, [uuidParam('jobId', job.jobId)])).recordset
        if (existing.length) {
            if (existing.length !== pageCount || existing.some((row, index) =>
                row.page_index !== index || row.source_blob_name !== blobName)) {
                throw new Error('Saved OCR pages do not match the student upload')
            }
            return
        }
        for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) {
            await exec(transaction, `
                INSERT INTO dbo.marking_ocr_pages (job_id, page_index, source_blob_name)
                VALUES (@jobId, @pageIndex, @blobName)
            `, [uuidParam('jobId', job.jobId), intParam('pageIndex', pageIndex),
                textParam('blobName', 300, blobName)])
        }
    }),

    list: async (jobId, attemptId) => {
        const rows = (await exec(pool, `
            SELECT p.page_index, p.status, p.attempt_count, p.ocr_text
            FROM dbo.marking_ocr_pages AS p
            JOIN dbo.marking_jobs AS j ON j.job_id = p.job_id
            WHERE p.job_id = @jobId AND j.attempt_id = @attemptId
              AND j.status = N'processing' AND j.lease_expires_at > SYSUTCDATETIME()
              AND j.attempt_deadline_at > SYSUTCDATETIME()
            ORDER BY p.page_index
        `, [uuidParam('jobId', jobId), uuidParam('attemptId', attemptId)])).recordset
        if (!rows.length) throw new Error('OCR page read lost job ownership')
        return rows
    },

    beginChunk: async (pages, attemptId) => inTransaction(async transaction => {
        for (const page of pages) {
            const result = await exec(transaction, `
                UPDATE p SET attempt_count = p.attempt_count + 1,
                    status = N'processing', updated_at = SYSUTCDATETIME()
                FROM dbo.marking_ocr_pages AS p
                JOIN dbo.marking_jobs AS j ON j.job_id = p.job_id
                WHERE p.job_id = @jobId AND p.page_index = @pageIndex
                  AND p.status <> N'complete' AND p.attempt_count < 3
                  AND j.attempt_id = @attemptId AND j.status = N'processing'
                  AND j.lease_expires_at > SYSUTCDATETIME()
                  AND j.attempt_deadline_at > SYSUTCDATETIME()
            `, [uuidParam('jobId', page.jobId), intParam('pageIndex', page.pageIndex),
                uuidParam('attemptId', attemptId)])
            if (result.rowsAffected[0] !== 1) throw new Error('OCR page attempt is no longer available')
        }
    }),

    finishChunk: async (results, attemptId) => inTransaction(async transaction => {
        for (const page of results) {
            const text = page.text?.trim() || null
            const result = await exec(transaction, `
                UPDATE p SET status = @status, ocr_text = @ocrText,
                    error_message = @error, updated_at = SYSUTCDATETIME()
                FROM dbo.marking_ocr_pages AS p
                JOIN dbo.marking_jobs AS j ON j.job_id = p.job_id
                WHERE p.job_id = @jobId AND p.page_index = @pageIndex
                  AND p.status = N'processing' AND p.attempt_count > 0
                  AND j.attempt_id = @attemptId AND j.status = N'processing'
                  AND j.lease_expires_at > SYSUTCDATETIME()
                  AND j.attempt_deadline_at > SYSUTCDATETIME()
            `, [uuidParam('jobId', page.jobId), intParam('pageIndex', page.pageIndex),
                uuidParam('attemptId', attemptId),
                textParam('status', 20, text ? 'complete' : 'retry_needed'),
                { name: 'ocrText', type: sql.NVarChar(sql.MAX), value: text },
                { name: 'error', type: sql.NVarChar(500), value: text ? null : String(page.error || 'Empty OCR text').slice(0, 500) }])
            if (result.rowsAffected[0] !== 1) throw new Error('OCR page result lost job ownership')
        }
    }),
}

// Service Bus carries the job id created by the backend. The worker owns the
// lifecycle transitions after queueing; SQL remains the durable source of
// truth read by the backend's status endpoint.
export const markingJobDb = {
    // Count OCR-stage attempts, not student rows: one attempt can own several
    // rows, and marking-stage rows no longer occupy an OCR slot.
    claimBatch: async (leader, ownerId, attemptId, batchSize, dynamic = false) =>
        inTransaction(async transaction => {
            const lock = (await exec(transaction, `
                DECLARE @result INT;
                EXEC @result = sys.sp_getapplock
                    @Resource = N'student-marking-processing-slots',
                    @LockMode = N'Exclusive', @LockOwner = N'Transaction',
                    @LockTimeout = 10000;
                SELECT @result AS result;
            `)).recordset[0]?.result
            if (typeof lock !== 'number' || lock < 0) {
                throw new Error('Could not reserve student marking batch')
            }
            const active = (await exec(transaction, `
                SELECT COUNT(DISTINCT attempt_id) AS total FROM dbo.marking_jobs
                WHERE status = N'processing'
                  AND lease_expires_at > SYSUTCDATETIME()
                  AND attempt_deadline_at > SYSUTCDATETIME()
            `)).recordset[0].total
            if (active >= MARKING_OCR_BATCH_CONCURRENCY) return { capacityBusy: true }
            const freeSlots = MARKING_OCR_BATCH_CONCURRENCY - active

            const leaderRow = (await exec(transaction, `
                SELECT job_id, teacher_id, lesson_id, student_id
                FROM dbo.marking_jobs WITH (UPDLOCK, HOLDLOCK)
                WHERE job_id = @jobId AND teacher_id = @teacherId
                  AND lesson_id = @lessonId AND student_id = @studentId
                  AND status = N'queued' AND attempt_count < @maxAttempts
                  ${ocrRetryEnabled ? 'AND ocr_retry_pending = @retryLeader' : ''}
                  ${ocrRetryEnabled
        ? 'AND (recovery_due_at IS NULL OR recovery_due_at <= SYSUTCDATETIME())' : ''}
            `, [uuidParam('jobId', leader.jobId),
                intParam('teacherId', leader.teacherId),
                intParam('lessonId', leader.lessonId),
                intParam('studentId', leader.studentId),
                intParam('maxAttempts', MARKING_MAX_ATTEMPTS),
                ...(ocrRetryEnabled
                    ? [intParam('retryLeader', leader.retry ? 1 : 0)] : [])])).recordset[0]
            if (!leaderRow) return null

            const eligible = dynamic ? (await exec(transaction, `
                SELECT COUNT(*) AS total FROM dbo.marking_jobs
                WHERE teacher_id = @teacherId AND lesson_id = @lessonId
                  AND status = N'queued' AND attempt_count < @maxAttempts
                  ${ocrRetryEnabled
        ? 'AND (recovery_due_at IS NULL OR recovery_due_at <= SYSUTCDATETIME())' : ''}
            `, [intParam('teacherId', leader.teacherId),
                intParam('lessonId', leader.lessonId),
                intParam('maxAttempts', MARKING_MAX_ATTEMPTS)])).recordset[0].total : batchSize
            // Recalculate after every claim: 9 jobs and 5 free slots become
            // 2,2,2,2,1; one job starts as a one-page OCR request.
            const targetSize = dynamic
                ? Math.min(batchSize, Math.ceil(eligible / freeSlots)) : batchSize

            const companions = targetSize === 1 ? [] : (await exec(transaction, `
                SELECT TOP (@companionCount) job_id, teacher_id, lesson_id, student_id
                FROM dbo.marking_jobs WITH (UPDLOCK, HOLDLOCK)
                WHERE teacher_id = @teacherId AND lesson_id = @lessonId
                  AND job_id <> @jobId AND status = N'queued'
                  AND attempt_count < @maxAttempts
                  ${ocrRetryEnabled
        ? 'AND (recovery_due_at IS NULL OR recovery_due_at <= SYSUTCDATETIME())' : ''}
                ORDER BY ${ocrRetryEnabled ? 'ocr_retry_pending DESC,' : ''}
                         queued_at, job_id
            `, [intParam('companionCount', targetSize - 1),
                intParam('teacherId', leader.teacherId),
                intParam('lessonId', leader.lessonId),
                uuidParam('jobId', leader.jobId),
                intParam('maxAttempts', MARKING_MAX_ATTEMPTS)])).recordset
            if (companions.length !== targetSize - 1 &&
                !(leader.retry && companions.length === 0)) return null

            const rows = [leaderRow, ...companions]
            const ids = rows.map((row, index) => uuidParam(`batchJob${index}`, String(row.job_id)))
            const placeholders = ids.map(({ name }) => `@${name}`).join(', ')
            const claimed = (await exec(transaction, `
                UPDATE dbo.marking_jobs
                SET status = N'processing', owner_id = @ownerId,
                    attempt_id = @attemptId, attempt_count = attempt_count + 1,
                    ${ocrRetryEnabled
        ? 'try_id = NEWID(), ocr_try_count = ocr_try_count + 1,' : ''}
                    processing_at = SYSUTCDATETIME(), marking_at = NULL,
                    heartbeat_at = SYSUTCDATETIME(),
                    lease_expires_at = DATEADD(SECOND, @leaseSeconds, SYSUTCDATETIME()),
                    attempt_deadline_at = DATEADD(SECOND, @deadlineSeconds, SYSUTCDATETIME()),
                    recovery_due_at = NULL, recovery_enqueued_at = NULL,
                    error_message = NULL, updated_at = SYSUTCDATETIME()
                OUTPUT INSERTED.job_id, INSERTED.attempt_count,
                       INSERTED.attempt_deadline_at
                       ${ocrRetryEnabled ? ', INSERTED.try_id, INSERTED.ocr_try_count' : ''}
                WHERE job_id IN (${placeholders}) AND status = N'queued'
            `, [...ids, textParam('ownerId', 128, ownerId),
                uuidParam('attemptId', attemptId),
                intParam('leaseSeconds', MARKING_LEASE_SECONDS),
                intParam('deadlineSeconds', Math.ceil(MARKING_BATCH_TIMEOUT_MS / 1000))])).recordset
            if (claimed.length !== rows.length) throw new Error('Could not claim marking batch')

            if (ocrRetryEnabled) {
                await exec(transaction, `
                    INSERT INTO dbo.marking_ocr_tries (try_id, job_id, attempt_id, try_number)
                    SELECT try_id, job_id, attempt_id, ocr_try_count
                    FROM dbo.marking_jobs
                    WHERE job_id IN (${placeholders}) AND attempt_id = @attemptId
                `, [...ids, uuidParam('attemptId', attemptId)])
            }

            const byId = new Map(claimed.map(row => [String(row.job_id).toLowerCase(), row]))
            return rows.map(row => {
                const claimedRow = byId.get(String(row.job_id).toLowerCase())
                return {
                    jobId: String(row.job_id),
                    teacherId: row.teacher_id,
                    lessonId: row.lesson_id,
                    studentId: row.student_id,
                    attemptCount: claimedRow.attempt_count,
                    tryId: claimedRow.try_id ? String(claimedRow.try_id) : null,
                    ocrTryCount: claimedRow.ocr_try_count,
                    deadlineAt: claimedRow.attempt_deadline_at,
                }
            })
        }),

    claimProcessing: async (jobId, ownerId, attemptId, teacherId, lessonId, studentId) =>
        inTransaction(async transaction => {
            const lock = (await exec(transaction, `
                DECLARE @result INT;
                EXEC @result = sys.sp_getapplock
                    @Resource = N'student-marking-processing-slots',
                    @LockMode = N'Exclusive', @LockOwner = N'Transaction',
                    @LockTimeout = 10000;
                SELECT @result AS result;
            `)).recordset[0]?.result
            if (typeof lock !== 'number' || lock < 0) {
                throw new Error('Could not reserve student marking slot')
            }
            const active = (await exec(transaction, `
                SELECT COUNT(*) AS total FROM dbo.marking_jobs
                WHERE status IN (N'processing', N'marking')
                  AND lease_expires_at > SYSUTCDATETIME()
                  AND attempt_deadline_at > SYSUTCDATETIME()
            `)).recordset[0].total
            if (active >= MARKING_MAX_CONCURRENT) return null

            return (await exec(transaction, `
                UPDATE dbo.marking_jobs
                SET status = N'processing', owner_id = @ownerId,
                    attempt_id = @attemptId, attempt_count = attempt_count + 1,
                    processing_at = SYSUTCDATETIME(), marking_at = NULL,
                    heartbeat_at = SYSUTCDATETIME(),
                    lease_expires_at = DATEADD(SECOND, @leaseSeconds, SYSUTCDATETIME()),
                    attempt_deadline_at = DATEADD(SECOND, @leaseSeconds, SYSUTCDATETIME()),
                    recovery_due_at = NULL, recovery_enqueued_at = NULL,
                    error_message = NULL, updated_at = SYSUTCDATETIME()
                OUTPUT INSERTED.attempt_count, INSERTED.attempt_deadline_at
                WHERE job_id = @jobId AND teacher_id = @teacherId
                  AND lesson_id = @lessonId AND student_id = @studentId
                  AND status = N'queued' AND attempt_count < @maxAttempts
            `, [
                uuidParam('jobId', jobId), textParam('ownerId', 128, ownerId),
                uuidParam('attemptId', attemptId), intParam('teacherId', teacherId),
                intParam('lessonId', lessonId), intParam('studentId', studentId),
                intParam('leaseSeconds', MARKING_LEASE_SECONDS),
                intParam('maxAttempts', MARKING_MAX_ATTEMPTS),
            ])).recordset[0] ?? null
        }),

    getProcessingState: async jobId =>
        (await exec(pool, `
            SELECT status, attempt_count
                   ${ocrRetryEnabled ? ', ocr_retry_pending' : ''}
            FROM dbo.marking_jobs WHERE job_id = @jobId
        `, [uuidParam('jobId', jobId)])).recordset[0],

    scheduleRecovery: async jobId =>
        exec(pool, `
            UPDATE dbo.marking_jobs
            SET recovery_due_at = SYSUTCDATETIME(),
                recovery_enqueued_at = NULL, updated_at = SYSUTCDATETIME()
            WHERE job_id = @jobId AND status = N'queued'
        `, [uuidParam('jobId', jobId)]),

    heartbeat: async (jobId, attemptId) =>
        (await exec(pool, `
            UPDATE dbo.marking_jobs
            SET heartbeat_at = SYSUTCDATETIME(),
                lease_expires_at = DATEADD(SECOND, @leaseSeconds, SYSUTCDATETIME()),
                updated_at = SYSUTCDATETIME()
            WHERE job_id = @jobId AND attempt_id = @attemptId
              AND status IN (N'processing', N'marking')
              AND lease_expires_at > SYSUTCDATETIME()
              AND attempt_deadline_at > SYSUTCDATETIME()
        `, [uuidParam('jobId', jobId), uuidParam('attemptId', attemptId),
            intParam('leaseSeconds', MARKING_LEASE_SECONDS)])).rowsAffected[0] === 1,

    markMarking: async (jobId, attemptId, teacherId, lessonId, studentId, executor = pool) => {
        const result = await exec(executor, `
            UPDATE dbo.marking_jobs
            SET status = N'marking',
                ${ocrRetryEnabled ? 'ocr_retry_pending = 0,' : ''}
                marking_at = SYSUTCDATETIME(),
                updated_at = SYSUTCDATETIME()
            WHERE job_id = @jobId
              AND attempt_id = @attemptId
              AND teacher_id = @teacherId
              AND lesson_id = @lessonId
              AND student_id = @studentId
              AND status = N'processing'
              AND lease_expires_at > SYSUTCDATETIME()
              AND attempt_deadline_at > SYSUTCDATETIME()
        `, [
            uuidParam('jobId', jobId),
            uuidParam('attemptId', attemptId),
            intParam('teacherId', teacherId),
            intParam('lessonId', lessonId),
            intParam('studentId', studentId),
        ])

        if (result.rowsAffected[0] !== 1) {
            throw new Error('Student marking attempt lost ownership before AI call')
        }
        if (ocrRetryEnabled) {
            await exec(executor, `
                UPDATE dbo.marking_ocr_tries
                SET outcome = N'succeeded', finished_at = SYSUTCDATETIME()
                WHERE try_id = (SELECT try_id FROM dbo.marking_jobs WHERE job_id = @jobId)
                  AND outcome = N'processing'
            `, [uuidParam('jobId', jobId)])
        }
    },

    markOcrEmpty: async (jobId, attemptId) =>
        inTransaction(async transaction => {
            const row = (await exec(transaction, `
                UPDATE dbo.marking_jobs
                SET status = CASE WHEN attempt_count >= @maxAttempts
                        THEN N'failed' ELSE N'queued' END,
                    ocr_retry_pending = CASE WHEN attempt_count >= @maxAttempts
                        THEN 0 ELSE 1 END,
                    owner_id = NULL, attempt_id = NULL, lease_expires_at = NULL,
                    recovery_due_at = CASE WHEN attempt_count >= @maxAttempts
                        THEN NULL ELSE SYSUTCDATETIME() END,
                    recovery_enqueued_at = NULL,
                    error_message = N'Empty student OCR text',
                    updated_at = SYSUTCDATETIME()
                OUTPUT INSERTED.status, INSERTED.try_id
                WHERE job_id = @jobId AND attempt_id = @attemptId
                  AND status = N'processing'
            `, [uuidParam('jobId', jobId), uuidParam('attemptId', attemptId),
                intParam('maxAttempts', MARKING_MAX_ATTEMPTS)])).recordset[0]
            if (!row) throw new Error('Student OCR try no longer owns job')
            await exec(transaction, `
                UPDATE dbo.marking_ocr_tries
                SET outcome = N'empty', finished_at = SYSUTCDATETIME()
                WHERE try_id = @tryId
            `, [uuidParam('tryId', String(row.try_id))])
            return row.status
        }),

    failOcrPages: async (jobId, attemptId, pageIndexes) => inTransaction(async transaction => {
        const pageNumbers = pageIndexes.map(index => index + 1).join(', ')
        const reason = `OCR could not read page${pageIndexes.length === 1 ? '' : 's'} ${pageNumbers} after 3 tries`
        const row = (await exec(transaction, `
            UPDATE dbo.marking_jobs
            SET status = N'failed', owner_id = NULL, attempt_id = NULL,
                lease_expires_at = NULL, recovery_due_at = NULL,
                recovery_enqueued_at = NULL,
                ${ocrRetryEnabled ? 'ocr_retry_pending = 0,' : ''}
                error_message = @reason, updated_at = SYSUTCDATETIME()
            OUTPUT INSERTED.job_id ${ocrRetryEnabled ? ', INSERTED.try_id' : ''}
            WHERE job_id = @jobId AND attempt_id = @attemptId
              AND status = N'processing'
        `, [uuidParam('jobId', jobId), uuidParam('attemptId', attemptId),
            textParam('reason', 500, reason.slice(0, 500))])).recordset[0]
        if (!row) throw new Error('OCR page failure lost job ownership')
        if (ocrRetryEnabled && row.try_id) {
            await exec(transaction, `
                UPDATE dbo.marking_ocr_tries
                SET outcome = N'page_exhausted', finished_at = SYSUTCDATETIME()
                WHERE try_id = @tryId AND outcome = N'processing'
            `, [uuidParam('tryId', String(row.try_id))])
        }
    }),

    rejectInvalidFile: async (jobId, attemptId, reason) =>
        inTransaction(async transaction => {
            const row = (await exec(transaction, `
                UPDATE dbo.marking_jobs
                SET status = N'failed', owner_id = NULL, attempt_id = NULL,
                    lease_expires_at = NULL, recovery_due_at = NULL,
                    recovery_enqueued_at = NULL,
                    ${ocrRetryEnabled ? 'ocr_retry_pending = 0,' : ''}
                    error_message = @reason, updated_at = SYSUTCDATETIME()
                OUTPUT INSERTED.job_id ${ocrRetryEnabled ? ', INSERTED.try_id' : ''}
                WHERE job_id = @jobId AND attempt_id = @attemptId
                  AND status = N'processing'
            `, [uuidParam('jobId', jobId), uuidParam('attemptId', attemptId),
                textParam('reason', 500, reason.slice(0, 500))])).recordset[0]
            if (!row) throw new Error('Student file validation lost job ownership')
            if (ocrRetryEnabled && row.try_id) {
                await exec(transaction, `
                    UPDATE dbo.marking_ocr_tries
                    SET outcome = N'invalid_file', finished_at = SYSUTCDATETIME()
                    WHERE try_id = @tryId AND outcome = N'processing'
                `, [uuidParam('tryId', String(row.try_id))])
            }
        }),

    finishAttemptWithError: async (jobId, attemptId) =>
        inTransaction(async transaction => {
            const row = (await exec(transaction, `
            UPDATE dbo.marking_jobs
            SET status = CASE WHEN attempt_count >= @maxAttempts THEN N'failed' ELSE N'queued' END,
                owner_id = NULL, attempt_id = NULL, lease_expires_at = NULL,
                recovery_due_at = CASE WHEN attempt_count >= @maxAttempts
                    THEN NULL ELSE DATEADD(SECOND, @resendSeconds, SYSUTCDATETIME()) END,
                recovery_enqueued_at = NULL,
                error_message = N'Student marking failed or timed out',
                updated_at = SYSUTCDATETIME()
            OUTPUT INSERTED.status, DELETED.status AS previous_status
                   ${ocrRetryEnabled ? ', INSERTED.try_id' : ''}
            WHERE job_id = @jobId AND attempt_id = @attemptId
              AND status IN (N'processing', N'marking')
            `, [uuidParam('jobId', jobId), uuidParam('attemptId', attemptId),
            intParam('maxAttempts', MARKING_MAX_ATTEMPTS),
            intParam('resendSeconds', MARKING_RECOVERY_RESEND_SECONDS)])).recordset[0]
            if (ocrRetryEnabled && row?.previous_status === 'processing' && row.try_id) {
                await exec(transaction, `
                    UPDATE dbo.marking_ocr_tries
                    SET outcome = N'error', finished_at = SYSUTCDATETIME()
                    WHERE try_id = @tryId AND outcome = N'processing'
                `, [uuidParam('tryId', String(row.try_id))])
            }
            return row?.status
        }),
}

// The post-OCR queue has independent ownership and attempt accounting. SQL is
// the durable handoff: a broker send can always be retried from marking_queued.
export const modelMarkingJobDb = {
    handoffOcr: async (job, attemptId, file, ocrText, requireCompletePages = false) =>
        inTransaction(async transaction => {
            const owned = (await exec(transaction, `
                SELECT 1 AS owned FROM dbo.marking_jobs WITH (UPDLOCK, HOLDLOCK)
                WHERE job_id = @jobId AND attempt_id = @attemptId
                  AND teacher_id = @teacherId AND lesson_id = @lessonId
                  AND student_id = @studentId AND status = N'processing'
                  AND ocr_id IS NULL
                  AND lease_expires_at > SYSUTCDATETIME()
                  AND attempt_deadline_at > SYSUTCDATETIME()
            `, [uuidParam('jobId', job.jobId), uuidParam('attemptId', attemptId),
                intParam('teacherId', job.teacherId), intParam('lessonId', job.lessonId),
                intParam('studentId', job.studentId)])).recordset[0]
            if (!owned) throw new Error('OCR attempt no longer owns student job')

            if (requireCompletePages) {
                const pages = (await exec(transaction, `
                    SELECT page_index, status, ocr_text
                    FROM dbo.marking_ocr_pages WITH (UPDLOCK, HOLDLOCK)
                    WHERE job_id = @jobId ORDER BY page_index
                `, [uuidParam('jobId', job.jobId)])).recordset
                if (pages.length !== file.pageCount || pages.some((page, index) =>
                    page.page_index !== index || page.status !== 'complete' || !page.ocr_text)) {
                    throw new Error('Student OCR has an incomplete page')
                }
                const persistedText = pages.map(page => page.ocr_text).join('\n\n')
                if (persistedText !== ocrText) throw new Error('Student OCR page order changed')
            }

            const storedFile = (await exec(transaction, `
                INSERT INTO dbo.student_files (student_id, lesson_id, file_name, mime_type)
                OUTPUT INSERTED.id
                VALUES (@studentId, @lessonId, @fileName, @mimeType)
            `, [intParam('studentId', job.studentId), intParam('lessonId', job.lessonId),
                textParam('fileName', 255, file.sourceName ?? file.originalname),
                textParam('mimeType', 100, file.mimetype)])).recordset[0]

            const ocr = (await exec(transaction, `
                INSERT INTO dbo.student_ocr (file_id, ocr_text)
                OUTPUT INSERTED.id
                VALUES (@fileId, @ocrText)
            `, [intParam('fileId', storedFile.id),
                textParam('ocrText', sql.MAX, ocrText)])).recordset[0]

            const handedOff = await exec(transaction, `
                UPDATE dbo.marking_jobs
                SET ocr_id = @ocrId, status = N'marking_queued',
                    owner_id = NULL, attempt_id = NULL, heartbeat_at = NULL,
                    lease_expires_at = NULL, attempt_deadline_at = NULL,
                    recovery_due_at = DATEADD(SECOND, @resendSeconds, SYSUTCDATETIME()),
                    recovery_enqueued_at = NULL, error_message = NULL,
                    updated_at = SYSUTCDATETIME()
                WHERE job_id = @jobId AND attempt_id = @attemptId
                  AND status = N'processing'
            `, [intParam('ocrId', ocr.id), uuidParam('jobId', job.jobId),
                uuidParam('attemptId', attemptId),
                intParam('resendSeconds', MODEL_MARKING_RECOVERY_RESEND_SECONDS)])
            if (handedOff.rowsAffected[0] !== 1) throw new Error('OCR handoff lost job ownership')

            if (ocrRetryEnabled) {
                await exec(transaction, `
                    UPDATE dbo.marking_ocr_tries
                    SET outcome = N'succeeded', finished_at = SYSUTCDATETIME()
                    WHERE try_id = (SELECT try_id FROM dbo.marking_jobs WHERE job_id = @jobId)
                      AND outcome = N'processing'
                `, [uuidParam('jobId', job.jobId)])
            }
            return ocr.id
        }),

    claim: async (jobId, ownerId, attemptId) =>
        inTransaction(async transaction => {
            const lock = (await exec(transaction, `
                DECLARE @result INT;
                EXEC @result = sys.sp_getapplock
                    @Resource = N'student-model-marking-slots',
                    @LockMode = N'Exclusive', @LockOwner = N'Transaction',
                    @LockTimeout = 10000;
                SELECT @result AS result;
            `)).recordset[0]?.result
            if (typeof lock !== 'number' || lock < 0) {
                throw new Error('Could not reserve a model marking slot')
            }
            const target = (await exec(transaction, `
                SELECT teacher_id FROM dbo.marking_jobs WITH (UPDLOCK, HOLDLOCK)
                WHERE job_id = @jobId AND status = N'marking_queued'
                  AND ocr_id IS NOT NULL
                  AND marking_attempt_count < @maxAttempts
            `, [uuidParam('jobId', jobId),
                intParam('maxAttempts', MODEL_MARKING_MAX_ATTEMPTS)])).recordset[0]
            if (!target) return null
            const active = (await exec(transaction, `
                SELECT COUNT(*) AS total FROM dbo.marking_jobs
                WHERE teacher_id = @teacherId AND status = N'marking'
                  AND lease_expires_at > SYSUTCDATETIME()
                  AND attempt_deadline_at > SYSUTCDATETIME()
            `, [intParam('teacherId', target.teacher_id)])).recordset[0].total
            if (active >= MARKING_MODEL_CONCURRENCY) {
                return { capacityBusy: true, teacherId: target.teacher_id }
            }

            return (await exec(transaction, `
                UPDATE dbo.marking_jobs
                SET status = N'marking', owner_id = @ownerId,
                    attempt_id = @attemptId,
                    marking_attempt_count = marking_attempt_count + 1,
                    marking_at = SYSUTCDATETIME(),
                    heartbeat_at = SYSUTCDATETIME(),
                    lease_expires_at = DATEADD(SECOND, @leaseSeconds, SYSUTCDATETIME()),
                    attempt_deadline_at = DATEADD(SECOND, @leaseSeconds, SYSUTCDATETIME()),
                    recovery_due_at = NULL, recovery_enqueued_at = NULL,
                    updated_at = SYSUTCDATETIME()
                OUTPUT INSERTED.teacher_id, INSERTED.lesson_id,
                       INSERTED.student_id, INSERTED.ocr_id,
                       INSERTED.marking_attempt_count, INSERTED.attempt_deadline_at
                WHERE job_id = @jobId AND status = N'marking_queued'
                  AND ocr_id IS NOT NULL
                  AND marking_attempt_count < @maxAttempts
            `, [uuidParam('jobId', jobId), textParam('ownerId', 128, ownerId),
                uuidParam('attemptId', attemptId),
                intParam('leaseSeconds', MODEL_MARKING_LEASE_SECONDS),
                intParam('maxAttempts', MODEL_MARKING_MAX_ATTEMPTS)])).recordset[0] ?? null
        }),

    getState: async jobId =>
        (await exec(pool, `
            SELECT status, marking_attempt_count, marking_dlq_pending
            FROM dbo.marking_jobs WHERE job_id = @jobId
        `, [uuidParam('jobId', jobId)])).recordset[0],

    getInput: async (jobId, attemptId) =>
        (await exec(pool, `
            SELECT so.ocr_text, sf.file_name, sf.mime_type
            FROM dbo.marking_jobs AS j
            JOIN dbo.student_ocr AS so ON so.id = j.ocr_id
            JOIN dbo.student_files AS sf ON sf.id = so.file_id
            WHERE j.job_id = @jobId AND j.attempt_id = @attemptId
              AND j.status = N'marking'
              AND sf.student_id = j.student_id AND sf.lesson_id = j.lesson_id
              AND j.lease_expires_at > SYSUTCDATETIME()
              AND j.attempt_deadline_at > SYSUTCDATETIME()
        `, [uuidParam('jobId', jobId),
            uuidParam('attemptId', attemptId)])).recordset[0],

    heartbeat: async (jobId, attemptId) =>
        (await exec(pool, `
            UPDATE dbo.marking_jobs
            SET heartbeat_at = SYSUTCDATETIME(),
                lease_expires_at = DATEADD(SECOND, @leaseSeconds, SYSUTCDATETIME()),
                updated_at = SYSUTCDATETIME()
            WHERE job_id = @jobId AND attempt_id = @attemptId
              AND status = N'marking' AND ocr_id IS NOT NULL
              AND lease_expires_at > SYSUTCDATETIME()
              AND attempt_deadline_at > SYSUTCDATETIME()
        `, [uuidParam('jobId', jobId), uuidParam('attemptId', attemptId),
            intParam('leaseSeconds', MODEL_MARKING_LEASE_SECONDS)])).rowsAffected[0] === 1,

    failAttempt: async (jobId, attemptId, reason) =>
        (await exec(pool, `
            UPDATE dbo.marking_jobs
            SET status = N'marking_queued', owner_id = NULL, attempt_id = NULL,
                heartbeat_at = NULL, lease_expires_at = NULL,
                attempt_deadline_at = NULL,
                recovery_due_at = DATEADD(SECOND, @resendSeconds, SYSUTCDATETIME()),
                recovery_enqueued_at = NULL,
                error_message = @reason, updated_at = SYSUTCDATETIME()
            OUTPUT INSERTED.marking_attempt_count
            WHERE job_id = @jobId AND attempt_id = @attemptId
              AND status = N'marking' AND ocr_id IS NOT NULL
        `, [uuidParam('jobId', jobId), uuidParam('attemptId', attemptId),
            textParam('reason', 500, String(reason).slice(0, 500)),
            intParam('resendSeconds', MODEL_MARKING_RECOVERY_RESEND_SECONDS)])).recordset[0] ?? null,

    scheduleRecovery: async jobId =>
        exec(pool, `
            UPDATE dbo.marking_jobs
            SET recovery_due_at = SYSUTCDATETIME(), recovery_enqueued_at = NULL,
                updated_at = SYSUTCDATETIME()
            WHERE job_id = @jobId AND status = N'marking_queued'
              AND ocr_id IS NOT NULL
        `, [uuidParam('jobId', jobId)]),

    markExhausted: async jobId =>
        (await exec(pool, `
            UPDATE dbo.marking_jobs
            SET status = N'failed', marking_dlq_pending = 1,
                recovery_due_at = SYSUTCDATETIME(), recovery_enqueued_at = NULL,
                updated_at = SYSUTCDATETIME()
            WHERE job_id = @jobId AND status = N'marking_queued'
              AND ocr_id IS NOT NULL AND marking_attempt_count >= @maxAttempts
        `, [uuidParam('jobId', jobId),
            intParam('maxAttempts', MODEL_MARKING_MAX_ATTEMPTS)])).rowsAffected[0] === 1,

    acknowledgeDeadLetter: async jobId =>
        exec(pool, `
            UPDATE dbo.marking_jobs
            SET marking_dlq_pending = 0, recovery_due_at = NULL,
                recovery_enqueued_at = NULL, updated_at = SYSUTCDATETIME()
            WHERE job_id = @jobId AND status = N'failed'
              AND marking_dlq_pending = 1
        `, [uuidParam('jobId', jobId)]),

    recoverExpired: async () =>
        exec(pool, `
            UPDATE dbo.marking_jobs
            SET status = N'marking_queued', owner_id = NULL, attempt_id = NULL,
                heartbeat_at = NULL, lease_expires_at = NULL,
                attempt_deadline_at = NULL,
                recovery_due_at = SYSUTCDATETIME(), recovery_enqueued_at = NULL,
                error_message = N'Previous model marking attempt stopped responding',
                updated_at = SYSUTCDATETIME()
            WHERE status = N'marking' AND ocr_id IS NOT NULL
              AND (lease_expires_at <= SYSUTCDATETIME()
                   OR attempt_deadline_at <= SYSUTCDATETIME())
        `),

    reserveRecovery: async () =>
        (await exec(pool, `
            UPDATE TOP (25) dbo.marking_jobs
            SET recovery_enqueued_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME()
            OUTPUT CONVERT(NVARCHAR(36), INSERTED.job_id) AS job_id,
                   INSERTED.status, INSERTED.marking_attempt_count
            WHERE ocr_id IS NOT NULL AND recovery_due_at <= SYSUTCDATETIME()
              AND (status = N'marking_queued'
                   OR (status = N'failed' AND marking_dlq_pending = 1))
              AND (recovery_enqueued_at IS NULL OR recovery_enqueued_at <=
                   DATEADD(SECOND, -@resendSeconds, SYSUTCDATETIME()))
        `, [intParam('resendSeconds', MODEL_MARKING_RECOVERY_RESEND_SECONDS)])).recordset,

    // True while any job is one the after-OCR recovery scan looks after
    // (postOcrMarking.js): marking queued or in progress after OCR, or failed
    // with its dead-letter still to send. The scan stops when this is false,
    // so an idle app sends SQL nothing.
    hasUnfinishedJobs: async () =>
        (await exec(pool, `
            SELECT CASE WHEN EXISTS (
                SELECT 1 FROM dbo.marking_jobs
                WHERE ocr_id IS NOT NULL
                  AND (status IN (N'marking_queued', N'marking')
                       OR (status = N'failed' AND marking_dlq_pending = 1))
            ) THEN 1 ELSE 0 END AS unfinished
        `)).recordset[0].unfinished === 1,

    markPublished: async jobId =>
        exec(pool, `
            UPDATE dbo.marking_jobs
            SET recovery_due_at = DATEADD(SECOND, @recheckSeconds, SYSUTCDATETIME()),
                recovery_enqueued_at = NULL, updated_at = SYSUTCDATETIME()
            WHERE job_id = @jobId AND ocr_id IS NOT NULL
              AND (status = N'marking_queued'
                   OR (status = N'failed' AND marking_dlq_pending = 1))
        `, [uuidParam('jobId', jobId),
            intParam('recheckSeconds', MODEL_MARKING_PUBLISHED_RECHECK_SECONDS)]),
}

// The only write operation the marking worker needs: transactionally replace
// or create the already-authorised student's persisted marking result, then
// mark that same job complete in the same transaction.
export const markingDb = {
    markStudent: async (
        jobId,
        attemptId,
        teacherId,
        studentId,
        lessonId,
        fileName,
        mimeType,
        ocrText,
        gradeJson,
        aggregationResultJson,
        finalResultJson = null,
        storedOcrId = null
    ) =>
        inTransaction(async (transaction) => {
            const owned = (await exec(transaction, `
                SELECT ocr_id FROM dbo.marking_jobs WITH (UPDLOCK, HOLDLOCK)
                WHERE job_id = @jobId AND attempt_id = @attemptId
                  AND teacher_id = @teacherId AND lesson_id = @lessonId
                  AND student_id = @studentId AND status = N'marking'
                  AND lease_expires_at > SYSUTCDATETIME()
                  AND attempt_deadline_at > SYSUTCDATETIME()
            `, [uuidParam('jobId', jobId), uuidParam('attemptId', attemptId),
                intParam('teacherId', teacherId), intParam('lessonId', lessonId),
                intParam('studentId', studentId)])).recordset[0]
            if (!owned) throw new Error('Student marking attempt no longer owns job')
            if ((owned.ocr_id ?? null) !== storedOcrId) {
                throw new Error('Student marking OCR link changed during attempt')
            }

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
                if (ocr_id !== storedOcrId) {
                    await exec(transaction, `
                        DELETE FROM dbo.student_ocr WHERE id = @ocrId
                    `, [intParam('ocrId', ocr_id)])
                    await exec(transaction, `
                        DELETE FROM dbo.student_files WHERE id = @fileId
                    `, [intParam('fileId', file_id)])
                }
            }

            let ocrId = storedOcrId
            if (storedOcrId !== null) {
                const matching = (await exec(transaction, `
                    SELECT so.id FROM dbo.student_ocr AS so
                    JOIN dbo.student_files AS sf ON sf.id = so.file_id
                    WHERE so.id = @ocrId AND sf.student_id = @studentId
                      AND sf.lesson_id = @lessonId
                `, [intParam('ocrId', storedOcrId), intParam('studentId', studentId),
                    intParam('lessonId', lessonId)])).recordset[0]
                if (!matching) throw new Error('Stored student OCR was not found for marking job')
            } else {
                const file = (await exec(transaction, `
                    INSERT INTO dbo.student_files (student_id, lesson_id, file_name, mime_type)
                    OUTPUT INSERTED.id
                    VALUES (@studentId, @lessonId, @fileName, @mimeType)
                `, [intParam('studentId', studentId), intParam('lessonId', lessonId),
                    textParam('fileName', 255, fileName),
                    textParam('mimeType', 100, mimeType)])).recordset[0]

                const ocr = (await exec(transaction, `
                    INSERT INTO dbo.student_ocr (file_id, ocr_text)
                    OUTPUT INSERTED.id
                    VALUES (@fileId, @ocrText)
                `, [intParam('fileId', file.id),
                    textParam('ocrText', sql.MAX, ocrText)])).recordset[0]
                ocrId = ocr.id
            }

            await exec(transaction, `
                INSERT INTO dbo.marking_results (
                    lesson_id,
                    student_id,
                    ocr_id,
                    student_grade,
                    aggregation_result,
                    final_result
                )
                VALUES (
                    @lessonId,
                    @studentId,
                    @ocrId,
                    @grade,
                    @aggregationResult,
                    @finalResult
                )
            `, [
                intParam('lessonId', lessonId),
                intParam('studentId', studentId),
                intParam('ocrId', ocrId),
                textParam('grade', sql.MAX, gradeJson),
                nullableTextParam('aggregationResult', sql.MAX, aggregationResultJson),
                nullableTextParam('finalResult', sql.MAX, finalResultJson),
            ])

            const completed = await exec(transaction, `
                UPDATE dbo.marking_jobs
                SET status = N'complete',
                    completed_at = SYSUTCDATETIME(),
                    lease_expires_at = NULL, recovery_due_at = NULL,
                    recovery_enqueued_at = NULL, error_message = NULL,
                    updated_at = SYSUTCDATETIME()
                WHERE job_id = @jobId
                  AND attempt_id = @attemptId
                  AND teacher_id = @teacherId
                  AND lesson_id = @lessonId
                  AND student_id = @studentId
                  AND status = N'marking'
                  AND lease_expires_at > SYSUTCDATETIME()
                  AND attempt_deadline_at > SYSUTCDATETIME()
            `, [
                uuidParam('jobId', jobId),
                uuidParam('attemptId', attemptId),
                intParam('teacherId', teacherId),
                intParam('lessonId', lessonId),
                intParam('studentId', studentId),
            ])

            if (completed.rowsAffected[0] !== 1) {
                throw new Error('Student marking attempt timed out before result commit')
            }
        }),
}
