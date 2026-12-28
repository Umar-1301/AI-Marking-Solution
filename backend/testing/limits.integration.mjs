// Run against the local SQL Server only:
//   node --env-file=.env testing/limits.integration.mjs
// Creates and removes an isolated database; it never touches SQL_DATABASE.
//
// The request limits in SQL (db/index.js limitDb and takeLimitSlot): the
// rolling window, parallel requests for the last slot, refunds, clearing and
// pruning, and each limit taken inside the transaction that queues AI work
// (marking submissions, retries, mark schemes, class feedback), plus the
// class and student caps.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import sql from 'mssql'

if (!process.env.SQL_USER || !process.env.SQL_PASSWORD ||
    !['localhost', '127.0.0.1'].includes(process.env.SQL_SERVER)) {
    throw new Error('This test requires local SQL credentials and SQL_SERVER=localhost')
}

const database = `LimitsTest_${randomBytes(4).toString('hex')}`
const connection = {
    server: process.env.SQL_SERVER,
    user: process.env.SQL_USER,
    password: process.env.SQL_PASSWORD,
    options: { encrypt: true, trustServerCertificate: true },
}
const master = await new sql.ConnectionPool({ ...connection, database: 'master' }).connect()
let appPool
let limitPool

try {
    await master.request().batch(`CREATE DATABASE [${database}]`)
    appPool = await new sql.ConnectionPool({ ...connection, database }).connect()
    const schema = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8')
    for (const batch of schema.split(/^\s*GO\s*$/im).map(x => x.trim()).filter(Boolean)) {
        await appPool.request().batch(batch)
    }

    // config/index.js reads SQL_DATABASE on import, so every app module is
    // imported after it is pointed at the test database.
    process.env.SQL_DATABASE = database
    const { limitDb, lessonDb, markSchemeJobDb, classDb, pool, poolConnect } = await import('../src/db/index.js')
    const { LimitError } = await import('../src/services/limits.js')
    limitPool = pool
    await poolConnect

    const count = async (where, params = {}) => {
        const request = appPool.request()
        for (const [name, value] of Object.entries(params)) request.input(name, value)
        return (await request.query(`SELECT COUNT(*) AS n FROM dbo.request_limit_events WHERE ${where}`)).recordset[0].n
    }
    const fill = (name, subject, n) => appPool.request()
        .input('name', name).input('subject', subject).input('n', n)
        .query(`INSERT dbo.request_limit_events (limit_name, subject)
                SELECT TOP (@n) @name, @subject FROM sys.all_objects`)
    const empty = subject => appPool.request().input('subject', subject)
        .query('DELETE dbo.request_limit_events WHERE subject = @subject')

    // ── The rolling window ──────────────────────────────────────────────────
    for (let i = 0; i < 10; i++) {
        const slot = await limitDb.consume('markingSubmit', 't:900001')
        assert.equal(slot.allowed, true)
        assert.match(slot.eventId, /^\d+$/)
    }
    const refused = await limitDb.consume('markingSubmit', 't:900001')
    assert.equal(refused.allowed, false)
    assert.ok(refused.retryAfterSeconds > 3500 && refused.retryAfterSeconds <= 3600, `${refused.retryAfterSeconds}`)
    assert.equal(await count(`subject = 't:900001'`), 10, 'a refused request is not counted')
    assert.equal((await limitDb.consume('markingRetry', 't:900001')).allowed, true, 'limits are counted separately')
    assert.equal((await limitDb.consume('markingSubmit', 't:900002')).allowed, true, 'teachers are counted separately')

    // Slots older than the window are free again, and are deleted.
    await appPool.request().query(`
        UPDATE dbo.request_limit_events SET created_at = DATEADD(SECOND, -3601, created_at)
        WHERE subject = 't:900001' AND limit_name = N'markingSubmit'`)
    assert.equal((await limitDb.consume('markingSubmit', 't:900001')).allowed, true)
    assert.equal(await count(`subject = 't:900001' AND limit_name = N'markingSubmit'`), 1)

    // ── Parallel requests for the last slots ────────────────────────────────
    // Fifteen at once against a limit of ten: exactly ten get through.
    const parallel = await Promise.all(Array.from({ length: 15 },
        () => limitDb.consume('markingSubmit', 't:900003')))
    assert.equal(parallel.filter(slot => slot.allowed).length, 10)
    assert.equal(await count(`subject = 't:900003'`), 10)

    // ── Refund, clear, prune ────────────────────────────────────────────────
    const taken = await limitDb.consume('classCreate', 't:900004')
    await limitDb.refund('classCreate', 't:900005', taken.eventId)
    assert.equal(await count(`subject = 't:900004'`), 1, 'a refund only removes its own subject\'s event')
    await limitDb.refund('classCreate', 't:900004', taken.eventId)
    assert.equal(await count(`subject = 't:900004'`), 0)

    await limitDb.consume('loginEmail', 'email:abc')
    await limitDb.consume('loginEmail', 'email:abc')
    await limitDb.clear('loginEmail', 'email:abc')
    assert.equal(await count(`subject = 'email:abc'`), 0)

    await appPool.request().query(`
        INSERT dbo.request_limit_events (limit_name, subject, created_at)
        VALUES (N'signup', N'ip:old', DATEADD(DAY, -2, SYSUTCDATETIME())),
               (N'signup', N'ip:recent', SYSUTCDATETIME())`)
    await limitDb.pruneExpired()
    assert.equal(await count(`subject = 'ip:old'`), 0)
    assert.equal(await count(`subject = 'ip:recent'`), 1)

    // ── AI work: fixtures ───────────────────────────────────────────────────
    const fixture = (await appPool.request().query(`
        INSERT dbo.teachers (name, email_hash, password_hash) VALUES (N'Limits Test', REPLICATE(N'c', 64), N'dummy');
        DECLARE @teacher INT = SCOPE_IDENTITY();
        INSERT dbo.classes (class_name, year_group_id, teacher_id) VALUES (N'Year 7 Limits', 7, @teacher);
        DECLARE @class INT = SCOPE_IDENTITY();
        INSERT dbo.lessons (lesson_title, class_id, mark_scheme_file_name, mark_scheme_mime_type)
        VALUES (N'Limits', @class, N'scheme.pdf', N'application/pdf');
        DECLARE @lesson INT = SCOPE_IDENTITY();
        INSERT dbo.students (student_name, class_id) VALUES (N'Pupil A', @class);
        DECLARE @a INT = SCOPE_IDENTITY();
        INSERT dbo.students (student_name, class_id) VALUES (N'Pupil B', @class);
        DECLARE @b INT = SCOPE_IDENTITY();
        INSERT dbo.lesson_uploads (lesson_id, student_id, blob_name, file_name, mime_type, size_bytes, page_count)
        VALUES (@lesson, @a, N'a.pdf', N'a.pdf', N'application/pdf', 10, 1),
               (@lesson, @b, N'b.pdf', N'b.pdf', N'application/pdf', 10, 1);
        INSERT dbo.student_files (student_id, lesson_id, file_name, mime_type, uploaded_at)
        VALUES (@a, @lesson, N'a.pdf', N'application/pdf', N'2026-12-22 10:00:00');
        INSERT dbo.student_ocr (file_id, ocr_text, ocr_at) VALUES (SCOPE_IDENTITY(), N'text', N'2026-12-22 10:00:00');
        INSERT dbo.marking_results (lesson_id, student_id, ocr_id, student_grade, marked_at, final_result)
        VALUES (@lesson, @a, SCOPE_IDENTITY(), N'{}', N'2026-12-22 10:00:00', N'{"status":"failed"}');
        SELECT @teacher AS teacher_id, @class AS class_id, @lesson AS lesson_id, @a AS a, @b AS b;
    `)).recordset[0]
    const { teacher_id: teacherId, class_id: classId, lesson_id: lessonId, a, b } = fixture
    const teacher = `t:${teacherId}`
    const jobs = async () => (await appPool.request().input('lesson', lessonId)
        .query('SELECT COUNT(*) AS n FROM dbo.marking_jobs WHERE lesson_id = @lesson')).recordset[0].n

    // ── Marking submissions ─────────────────────────────────────────────────
    await fill('markingSubmit', teacher, 10)
    await assert.rejects(lessonDb.submitUploads(lessonId, teacherId, [a, b]),
        err => err instanceof LimitError && err.limit === 'markingSubmit')
    assert.equal(await jobs(), 0, 'a refused submission queues nothing')
    const session = (await appPool.request().input('lesson', lessonId)
        .query('SELECT session_submitted_at FROM dbo.lessons WHERE id = @lesson')).recordset[0]
    assert.equal(session.session_submitted_at, null, 'and leaves the session open')

    await empty(teacher)
    const submitted = await lessonDb.submitUploads(lessonId, teacherId, [a, b])
    assert.equal(submitted.created, true)
    assert.equal(await jobs(), 2)
    assert.equal(await count(`subject = @s AND limit_name = N'markingSubmit'`, { s: teacher }), 1,
        'one submission is one slot, however many essays')
    const replay = await lessonDb.submitUploads(lessonId, teacherId, [a, b])
    assert.equal(replay.created, false)
    assert.equal(await count(`subject = @s AND limit_name = N'markingSubmit'`, { s: teacher }), 1,
        'a repeated submission that queues nothing is not counted')

    // ── Retries ─────────────────────────────────────────────────────────────
    const anyEssay = () => null
    await fill('markingRetry', teacher, 30)
    await assert.rejects(lessonDb.queueMarkingRetry(lessonId, teacherId, a, anyEssay),
        err => err instanceof LimitError && err.limit === 'markingRetry')
    assert.equal(await jobs(), 2, 'a refused retry queues nothing')
    await empty(teacher)
    const retried = await lessonDb.queueMarkingRetry(lessonId, teacherId, a, anyEssay)
    assert.match(retried.jobId, /^[0-9A-F-]{36}$/i)
    assert.equal(await jobs(), 3)
    assert.equal(await count(`subject = @s AND limit_name = N'markingRetry'`, { s: teacher }), 1)
    const refusedRetry = await lessonDb.queueMarkingRetry(lessonId, teacherId, a, () => 'Not this one')
    assert.deepEqual(refusedRetry, { refusal: 'Not this one' })
    assert.equal(await count(`subject = @s AND limit_name = N'markingRetry'`, { s: teacher }), 1,
        'a refused essay is not counted')

    // ── Mark schemes ────────────────────────────────────────────────────────
    const pending = await markSchemeJobDb.createPending(teacherId, classId, 'scheme.pdf', 'application/pdf')
    await markSchemeJobDb.setBlobName(pending.job_id, teacherId, 'scheme.pdf')
    await fill('markSchemeQueue', teacher, 10)
    await assert.rejects(markSchemeJobDb.markQueued(pending.job_id, teacherId, 'etag'),
        err => err instanceof LimitError && err.limit === 'markSchemeQueue')
    assert.equal((await markSchemeJobDb.getProcessingState(pending.job_id)).status, 'awaiting_upload',
        'a refused mark scheme stays waiting to be queued')
    await empty(teacher)
    const queued = await markSchemeJobDb.markQueued(pending.job_id, teacherId, 'etag')
    assert.equal(queued.queued, true)
    assert.match(queued.eventId, /^\d+$/)
    assert.deepEqual(await markSchemeJobDb.markQueued(pending.job_id, teacherId, 'etag'), { queued: false })
    assert.equal(await count(`subject = @s AND limit_name = N'markSchemeQueue'`, { s: teacher }), 1,
        'queueing a job that is already queued is not counted')

    // ── Class feedback ──────────────────────────────────────────────────────
    const hash = 'f'.repeat(64)
    await fill('classFeedback', teacher, 20)
    const limited = await lessonDb.claimClassFeedback(lessonId, teacherId, hash, false)
    assert.equal(limited.claimed, false)
    assert.ok(limited.limited instanceof LimitError)
    assert.equal((await lessonDb.getClassFeedback(lessonId, teacherId)).class_feedback_status, null,
        'a refused generation is never started')
    await empty(teacher)
    assert.deepEqual(await lessonDb.claimClassFeedback(lessonId, teacherId, hash, false), { claimed: true })
    assert.deepEqual(await lessonDb.claimClassFeedback(lessonId, teacherId, hash, false), { claimed: false },
        'a poll while it is generating is answered without a slot')
    assert.equal(await count(`subject = @s AND limit_name = N'classFeedback'`, { s: teacher }), 1)

    // ── Class and student caps ──────────────────────────────────────────────
    assert.equal(await classDb.transaction(t => classDb.countClassesForUpdate(teacherId, t)), 1)
    assert.equal(await classDb.transaction(t => classDb.countStudentsForUpdate(classId, t)), 2)

    console.log('Request limit window, parallel, refund, clear, prune, AI-work and cap checks passed.')
} finally {
    if (limitPool) await limitPool.close()
    if (appPool) await appPool.close()
    await master.request().batch(`
        IF DB_ID(N'${database}') IS NOT NULL
        BEGIN
            ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
            DROP DATABASE [${database}];
        END`)
    await master.close()
}
