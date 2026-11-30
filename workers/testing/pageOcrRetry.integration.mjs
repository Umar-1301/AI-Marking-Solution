// Run with backend/.env. Uses an isolated local SQL database.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import sql from 'mssql'

process.env.STUDENT_OCR_RETRY_ENABLED = 'false'
process.env.MARKING_OCR_BATCH_SIZE = '1'
if (!process.env.SQL_USER || !process.env.SQL_PASSWORD ||
    !['localhost', '127.0.0.1'].includes(process.env.SQL_SERVER)) {
    throw new Error('This test requires the local SQL Server credentials')
}

const database = `PageOcrRetryTest_${randomBytes(4).toString('hex')}`
const connection = {
    server: process.env.SQL_SERVER,
    user: process.env.SQL_USER,
    password: process.env.SQL_PASSWORD,
    options: { encrypt: true, trustServerCertificate: true },
}
const master = await new sql.ConnectionPool({ ...connection, database: 'master' }).connect()
let appPool
let workerDb
try {
    await master.request().batch(`CREATE DATABASE [${database}]`)
    appPool = await new sql.ConnectionPool({ ...connection, database }).connect()
    const schema = await readFile(new URL('../../backend/db/schema.sql', import.meta.url), 'utf8')
    for (const batch of schema.split(/^\s*GO\s*$/im).map(value => value.trim()).filter(Boolean)) {
        await appPool.request().batch(batch)
    }

    process.env.SQL_DATABASE = database
    workerDb = await import('../SQL/index.js')
    await workerDb.poolConnect
    const fixture = (await appPool.request().query(`
        INSERT dbo.teachers (name, email_hash, password_hash)
        VALUES (N'Page OCR Test', REPLICATE(N'd', 64), N'dummy');
        DECLARE @teacher INT = SCOPE_IDENTITY();
        INSERT dbo.classes (class_name, year_group_id, teacher_id)
        VALUES (N'Page OCR Test', 7, @teacher);
        DECLARE @class INT = SCOPE_IDENTITY();
        INSERT dbo.lessons (lesson_title, class_id, mark_scheme_file_name, mark_scheme_mime_type)
        VALUES (N'Page OCR Test', @class, N'scheme.pdf', N'application/pdf');
        DECLARE @lesson INT = SCOPE_IDENTITY();
        INSERT dbo.students (student_name, class_id) VALUES (N'Page OCR Student', @class);
        DECLARE @student INT = SCOPE_IDENTITY();
        INSERT dbo.marking_jobs (teacher_id, lesson_id, student_id, status)
        OUTPUT INSERTED.job_id, @teacher AS teacher_id, @lesson AS lesson_id, @student AS student_id
        VALUES (@teacher, @lesson, @student, N'queued');
    `)).recordset[0]
    const job = {
        jobId: String(fixture.job_id), teacherId: fixture.teacher_id,
        lessonId: fixture.lesson_id, studentId: fixture.student_id,
    }
    const firstAttempt = randomUUID()
    assert.equal((await workerDb.markingJobDb.claimBatch(
        job, 'page-test-worker', firstAttempt, 1, true)).length, 1)
    await workerDb.markingOcrPageDb.ensure(job, firstAttempt, 'teacher/lesson/student/work.pdf', 3)
    const pages = [0, 1, 2].map(pageIndex => ({ jobId: job.jobId, pageIndex }))
    await workerDb.markingOcrPageDb.beginChunk(pages, firstAttempt)
    await workerDb.markingOcrPageDb.finishChunk([
        { ...pages[0], text: 'Page one' },
        { ...pages[1], text: 'Page two' },
        { ...pages[2], error: 'Empty OCR text' },
    ], firstAttempt)
    let rows = await workerDb.markingOcrPageDb.list(job.jobId, firstAttempt)
    assert.deepEqual(rows.map(row => row.attempt_count), [1, 1, 1])
    assert.deepEqual(rows.map(row => row.status), ['complete', 'complete', 'retry_needed'])

    await workerDb.markingOcrPageDb.beginChunk([pages[2]], firstAttempt)
    await workerDb.markingOcrPageDb.finishChunk([{ ...pages[2], error: 'Empty OCR text' }], firstAttempt)
    assert.equal(await workerDb.markingJobDb.finishAttemptWithError(job.jobId, firstAttempt), 'queued')

    const secondAttempt = randomUUID()
    assert.equal((await workerDb.markingJobDb.claimBatch(
        job, 'page-test-worker', secondAttempt, 1, true)).length, 1)
    await workerDb.markingOcrPageDb.ensure(job, secondAttempt, 'teacher/lesson/student/work.pdf', 3)
    await assert.rejects(workerDb.markingOcrPageDb.beginChunk([pages[2]], firstAttempt),
        /no longer available/)
    await assert.rejects(workerDb.markingOcrPageDb.finishChunk([
        { ...pages[2], text: 'Stale result' },
    ], firstAttempt), /lost job ownership/)
    await workerDb.markingOcrPageDb.beginChunk([pages[2]], secondAttempt)
    await workerDb.markingOcrPageDb.finishChunk([{ ...pages[2], text: 'Page three' }], secondAttempt)
    rows = await workerDb.markingOcrPageDb.list(job.jobId, secondAttempt)
    assert.deepEqual(rows.map(row => row.attempt_count), [1, 1, 3])
    assert.equal(rows.map(row => row.ocr_text).join('\n\n'), 'Page one\n\nPage two\n\nPage three')
    await assert.rejects(workerDb.markingOcrPageDb.beginChunk([pages[2]], secondAttempt),
        /no longer available/)
    const file = { originalname: 'work.pdf', mimetype: 'application/pdf', pageCount: 3 }
    await assert.rejects(workerDb.modelMarkingJobDb.handoffOcr(
        job, secondAttempt, file, 'Page three\n\nPage two\n\nPage one', true
    ), /page order changed/)
    const ocrId = await workerDb.modelMarkingJobDb.handoffOcr(
        job, secondAttempt, file, 'Page one\n\nPage two\n\nPage three', true
    )
    const storedOcr = (await appPool.request().input('ocrId', sql.Int, ocrId)
        .query('SELECT ocr_text FROM dbo.student_ocr WHERE id = @ocrId')).recordset[0]
    assert.equal(storedOcr.ocr_text, 'Page one\n\nPage two\n\nPage three')

    const exhaustedJobId = String((await appPool.request()
        .input('teacher', sql.Int, job.teacherId)
        .input('lesson', sql.Int, job.lessonId)
        .input('student', sql.Int, job.studentId)
        .query(`INSERT dbo.marking_jobs (teacher_id, lesson_id, student_id, status)
                OUTPUT INSERTED.job_id
                VALUES (@teacher, @lesson, @student, N'queued')`)).recordset[0].job_id)
    const exhaustedJob = { ...job, jobId: exhaustedJobId }
    const exhaustedAttempt = randomUUID()
    await workerDb.markingJobDb.claimBatch(exhaustedJob, 'page-test-worker', exhaustedAttempt, 1, true)
    await workerDb.markingOcrPageDb.ensure(exhaustedJob, exhaustedAttempt,
        'teacher/lesson/student/blank.pdf', 1)
    for (let count = 0; count < 3; count++) {
        await workerDb.markingOcrPageDb.beginChunk([{ jobId: exhaustedJobId, pageIndex: 0 }], exhaustedAttempt)
        await workerDb.markingOcrPageDb.finishChunk([{
            jobId: exhaustedJobId, pageIndex: 0, error: 'Empty OCR text',
        }], exhaustedAttempt)
    }
    await assert.rejects(workerDb.markingOcrPageDb.beginChunk([
        { jobId: exhaustedJobId, pageIndex: 0 },
    ], exhaustedAttempt), /no longer available/)
    await assert.rejects(workerDb.modelMarkingJobDb.handoffOcr(
        exhaustedJob, exhaustedAttempt,
        { originalname: 'blank.pdf', mimetype: 'application/pdf', pageCount: 1 }, '', true
    ), /incomplete page/)
    await workerDb.markingJobDb.failOcrPages(exhaustedJobId, exhaustedAttempt, [0])
    const failed = (await appPool.request().input('jobId', sql.UniqueIdentifier, exhaustedJobId)
        .query('SELECT status, error_message, ocr_id FROM dbo.marking_jobs WHERE job_id = @jobId')).recordset[0]
    assert.equal(failed.status, 'failed')
    assert.match(failed.error_message, /page 1 after 3 tries/)
    assert.equal(failed.ocr_id, null)

    console.log('Page OCR retry SQL integration passed.')
} finally {
    if (workerDb?.pool) await workerDb.pool.close()
    if (appPool) await appPool.close()
    await master.request().batch(`
        IF DB_ID(N'${database}') IS NOT NULL
        BEGIN
            ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
            DROP DATABASE [${database}];
        END
    `)
    await master.close()
}
