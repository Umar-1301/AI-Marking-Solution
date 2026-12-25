// Isolated local SQL test for the OCR handoff, separate marking retries, and
// result reuse. Run with: node --env-file=backend/.env workers/testing/postOcrMarking.integration.mjs
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import sql from 'mssql'

if (!process.env.SQL_USER || !process.env.SQL_PASSWORD ||
    !['localhost', '127.0.0.1'].includes(process.env.SQL_SERVER)) {
    throw new Error('This test requires local SQL credentials and SQL_SERVER=localhost')
}

const database = `PostOcrQueueTest_${randomBytes(4).toString('hex')}`
const connection = {
    server: process.env.SQL_SERVER,
    user: process.env.SQL_USER,
    password: process.env.SQL_PASSWORD,
    options: { encrypt: true, trustServerCertificate: true },
}
const master = await new sql.ConnectionPool({ ...connection, database: 'master' }).connect()
let appPool
let workerPool
let backendPool

async function applySql(path) {
    const text = await readFile(new URL(path, import.meta.url), 'utf8')
    for (const batch of text.split(/^\s*GO\s*$/im).map(x => x.trim()).filter(Boolean)) {
        await appPool.request().batch(batch)
    }
}

try {
    await master.request().batch(`CREATE DATABASE [${database}]`)
    appPool = await new sql.ConnectionPool({ ...connection, database }).connect()
    await applySql('../../backend/db/schema.sql')
    await applySql('../../backend/db/migrations/20261110-post-ocr-marking-queue.sql')
    await applySql('../../backend/db/migrations/20261110-post-ocr-marking-queue.sql')

    process.env.SQL_DATABASE = database
    const workerDb = await import('../SQL/index.js')
    const { MARKING_MODEL_CONCURRENCY } = await import('../config/markingProcessing.js')
    const backendDb = await import('../../backend/src/db/index.js')
    workerPool = workerDb.pool
    backendPool = backendDb.pool
    await Promise.all([workerDb.poolConnect, backendDb.poolConnect])

    const fixture = await appPool.request().query(`
        INSERT dbo.teachers (name, email_hash, password_hash)
        VALUES (N'Post OCR Test', REPLICATE(N'c', 64), N'dummy');
        DECLARE @teacher INT = SCOPE_IDENTITY();
        INSERT dbo.classes (class_name, year_group_id, teacher_id)
        VALUES (N'Post OCR Test', 7, @teacher);
        DECLARE @class INT = SCOPE_IDENTITY();
        INSERT dbo.lessons (lesson_title, class_id, mark_scheme_file_name,
                            mark_scheme_mime_type)
        VALUES (N'Post OCR Test', @class, N'scheme.pdf', N'application/pdf');
        DECLARE @lesson INT = SCOPE_IDENTITY();
        INSERT dbo.students (student_name, class_id) VALUES (N'Student One', @class);
        DECLARE @student1 INT = SCOPE_IDENTITY();
        INSERT dbo.students (student_name, class_id) VALUES (N'Student Two', @class);
        DECLARE @student2 INT = SCOPE_IDENTITY();
        INSERT dbo.students (student_name, class_id) VALUES (N'Student Three', @class);
        SELECT @teacher AS teacher_id, @lesson AS lesson_id,
               @student1 AS student1, @student2 AS student2,
               CAST(SCOPE_IDENTITY() AS INT) AS student3;
    `)
    const { teacher_id: teacherId, lesson_id: lessonId,
        student1, student2, student3 } = fixture.recordset[0]

    async function handoff(studentId, ownerTeacherId = teacherId, ownerLessonId = lessonId) {
        const jobId = (await backendDb.markingJobDb.createQueued(
            ownerTeacherId, ownerLessonId, studentId
        )).job_id
        await backendDb.markingJobDb.markPublished(jobId)
        const ocrAttemptId = randomUUID()
        const batch = await workerDb.markingJobDb.claimBatch({
            jobId, teacherId: ownerTeacherId, lessonId: ownerLessonId, studentId,
        }, 'ocr-test-worker', ocrAttemptId, 1)
        assert.equal(batch.length, 1)
        const ocrId = await workerDb.modelMarkingJobDb.handoffOcr(
            { jobId, teacherId: ownerTeacherId, lessonId: ownerLessonId, studentId }, ocrAttemptId,
            { originalname: 'student.pdf', mimetype: 'application/pdf' },
            'Already cleaned OCR'
        )
        const state = await workerDb.modelMarkingJobDb.getState(jobId)
        assert.equal(state.status, 'marking_queued')
        assert.equal(state.marking_attempt_count, 0)
        return { jobId, ocrId, studentId }
    }

    // The after-OCR recovery scan runs only while this is true
    // (utils/workScanner.js), so an idle worker sends SQL nothing.
    assert.equal(await workerDb.modelMarkingJobDb.hasUnfinishedJobs(), false, 'no after-OCR work yet')
    const success = await handoff(student1)
    assert.equal(await workerDb.modelMarkingJobDb.hasUnfinishedJobs(), true, 'marking queued after OCR')
    await workerDb.modelMarkingJobDb.markPublished(success.jobId)
    assert.deepEqual(await workerDb.modelMarkingJobDb.reserveRecovery(), [])
    await backendDb.markingJobDb.recoverExpiredAttempts()
    assert.equal((await workerDb.modelMarkingJobDb.getState(success.jobId)).status,
        'marking_queued')

    const first = randomUUID()
    const firstClaim = await workerDb.modelMarkingJobDb.claim(success.jobId, 'model-a', first)
    assert.equal(firstClaim.marking_attempt_count, 1)
    assert.equal(firstClaim.ocr_id, success.ocrId)
    assert.equal((await workerDb.modelMarkingJobDb.getInput(success.jobId, first)).ocr_text,
        'Already cleaned OCR')

    const otherFixture = await appPool.request().batch(`
        INSERT dbo.teachers (name, email_hash, password_hash)
        VALUES (N'Other Teacher', REPLICATE(N'd', 64), N'dummy');
        DECLARE @teacher INT = SCOPE_IDENTITY();
        INSERT dbo.classes (class_name, year_group_id, teacher_id)
        VALUES (N'Other Teacher Class', 7, @teacher);
        DECLARE @class INT = SCOPE_IDENTITY();
        INSERT dbo.lessons (lesson_title, class_id, mark_scheme_file_name,
                            mark_scheme_mime_type)
        VALUES (N'Other Teacher Lesson', @class, N'scheme.pdf', N'application/pdf');
        DECLARE @lesson INT = SCOPE_IDENTITY();
        INSERT dbo.students (student_name, class_id) VALUES (N'Other Student', @class);
        SELECT @teacher AS teacher_id, @lesson AS lesson_id,
               CAST(SCOPE_IDENTITY() AS INT) AS student_id;
    `)
    const otherIds = otherFixture.recordset[0]
    const ownWaiting = await handoff(student3)
    const otherWaiting = await handoff(
        otherIds.student_id, otherIds.teacher_id, otherIds.lesson_id
    )
    await appPool.request()
        .input('teacherId', sql.Int, teacherId)
        .input('lessonId', sql.Int, lessonId)
        .input('studentId', sql.Int, student1)
        .input('additionalActiveSlots', sql.Int, MARKING_MODEL_CONCURRENCY - 1)
        .query(`
            INSERT dbo.marking_jobs (teacher_id, lesson_id, student_id, status,
                owner_id, attempt_id, lease_expires_at, attempt_deadline_at)
            SELECT TOP (@additionalActiveSlots) @teacherId, @lessonId, @studentId, N'marking',
                N'capacity-fixture', NEWID(), DATEADD(MINUTE, 5, SYSUTCDATETIME()),
                DATEADD(MINUTE, 5, SYSUTCDATETIME())
            FROM sys.all_objects
        `)
    assert.equal((await workerDb.modelMarkingJobDb.claim(
        ownWaiting.jobId, 'own-worker', randomUUID()
    )).capacityBusy, true)
    assert.equal((await workerDb.modelMarkingJobDb.getState(
        ownWaiting.jobId
    )).marking_attempt_count, 0)
    const otherAttempt = randomUUID()
    assert.equal((await workerDb.modelMarkingJobDb.claim(
        otherWaiting.jobId, 'other-worker', otherAttempt
    )).marking_attempt_count, 1)
    await workerDb.modelMarkingJobDb.failAttempt(
        otherWaiting.jobId, otherAttempt, 'capacity test complete'
    )
    await appPool.request().query(`
        DELETE FROM dbo.marking_jobs WHERE owner_id = N'capacity-fixture'
    `)

    assert.equal((await workerDb.modelMarkingJobDb.failAttempt(success.jobId, first,
        'test model error')).marking_attempt_count, 1)
    assert.equal(await workerDb.modelMarkingJobDb.heartbeat(success.jobId, first), false)

    const second = randomUUID()
    assert.equal((await workerDb.modelMarkingJobDb.claim(success.jobId, 'model-b', second))
        .marking_attempt_count, 2)
    await workerDb.markingDb.markStudent(success.jobId, second,
        teacherId, student1, lessonId, 'student.pdf', 'application/pdf',
        'Already cleaned OCR', '{}', null, null, success.ocrId)
    assert.equal((await workerDb.modelMarkingJobDb.getState(success.jobId)).status,
        'complete')
    const saved = await appPool.request().input('ocrId', sql.Int, success.ocrId)
        .query(`SELECT mr.ocr_id, so.ocr_text FROM dbo.marking_results AS mr
                JOIN dbo.student_ocr AS so ON so.id = mr.ocr_id
                WHERE mr.ocr_id = @ocrId`)
    assert.equal(saved.recordset[0].ocr_text, 'Already cleaned OCR')
    assert.equal(saved.recordset[0].ocr_id, success.ocrId)
    assert.equal((await backendDb.markingDb.getResults(lessonId, teacherId)).length, 1)
    const visibleStatus = (await backendDb.markingJobDb.listLatestForLesson(
        lessonId, teacherId
    )).find(row => row.student_id === student1)
    assert.equal(visibleStatus.status, 'complete')
    assert.equal(visibleStatus.marking_attempt_count, 2)

    const exhausted = await handoff(student2)
    for (let tryNumber = 1; tryNumber <= 3; tryNumber++) {
        const attemptId = randomUUID()
        assert.equal((await workerDb.modelMarkingJobDb.claim(
            exhausted.jobId, 'model-test', attemptId
        )).marking_attempt_count, tryNumber)
        if (tryNumber === 2) {
            await appPool.request().input('jobId', sql.UniqueIdentifier, exhausted.jobId)
                .query(`UPDATE dbo.marking_jobs
                        SET lease_expires_at = DATEADD(SECOND, -1, SYSUTCDATETIME())
                        WHERE job_id = @jobId`)
            await workerDb.modelMarkingJobDb.recoverExpired()
            assert.equal(await workerDb.modelMarkingJobDb.heartbeat(exhausted.jobId, attemptId), false)
            assert.equal((await workerDb.modelMarkingJobDb.getState(exhausted.jobId)).status,
                'marking_queued')
        } else {
            assert.equal((await workerDb.modelMarkingJobDb.failAttempt(
                exhausted.jobId, attemptId, 'test model failure'
            )).marking_attempt_count, tryNumber)
        }
    }
    assert.equal(await workerDb.modelMarkingJobDb.claim(
        exhausted.jobId, 'model-test', randomUUID()
    ), null)
    assert.equal(await workerDb.modelMarkingJobDb.markExhausted(exhausted.jobId), true)
    assert.equal((await workerDb.modelMarkingJobDb.getState(exhausted.jobId))
        .marking_dlq_pending, true)
    await appPool.request().input('jobId', sql.UniqueIdentifier, exhausted.jobId).query(`
        UPDATE dbo.marking_jobs SET status = N'complete' WHERE job_id <> @jobId`)
    assert.equal(await workerDb.modelMarkingJobDb.hasUnfinishedJobs(), true,
        'a failed job with its dead-letter still to send is unfinished')
    await workerDb.modelMarkingJobDb.acknowledgeDeadLetter(exhausted.jobId)
    assert.equal((await workerDb.modelMarkingJobDb.getState(exhausted.jobId))
        .marking_dlq_pending, false)
    assert.equal(await workerDb.modelMarkingJobDb.hasUnfinishedJobs(), false,
        'everything finished: the scan stops')
    console.log('Post-OCR marking SQL integration passed.')
} finally {
    await Promise.allSettled([workerPool?.close(), backendPool?.close(), appPool?.close()])
    await master.request().batch(`
        IF DB_ID(N'${database}') IS NOT NULL
        BEGIN
            ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
            DROP DATABASE [${database}];
        END
    `)
    await master.close()
}
