// Run against the local SQL Server only:
//   node --env-file=.env testing/idleRecovery.integration.mjs
// Creates and removes an isolated database; it never touches SQL_DATABASE.
//
// The recovery scans stop when no work is unfinished (services/workScanner.js),
// so an idle app sends SQL nothing. This checks the two "unfinished?" queries
// against SQL Server: false with nothing to do, true while a job is queued or
// in progress, false again once it has finished.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import sql from 'mssql'

if (!process.env.SQL_USER || !process.env.SQL_PASSWORD ||
    !['localhost', '127.0.0.1'].includes(process.env.SQL_SERVER)) {
    throw new Error('This test requires local SQL credentials and SQL_SERVER=localhost')
}

const database = `IdleRecoveryTest_${randomBytes(4).toString('hex')}`
const connection = {
    server: process.env.SQL_SERVER,
    user: process.env.SQL_USER,
    password: process.env.SQL_PASSWORD,
    options: { encrypt: true, trustServerCertificate: true },
}
const master = await new sql.ConnectionPool({ ...connection, database: 'master' }).connect()
let appPool
let backendPool

try {
    await master.request().batch(`CREATE DATABASE [${database}]`)
    appPool = await new sql.ConnectionPool({ ...connection, database }).connect()
    const schema = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8')
    for (const batch of schema.split(/^\s*GO\s*$/im).map(x => x.trim()).filter(Boolean)) {
        await appPool.request().batch(batch)
    }

    // config/index.js reads SQL_DATABASE on import.
    process.env.SQL_DATABASE = database
    const { markingJobDb, markSchemeJobDb, pool, poolConnect } = await import('../src/db/index.js')
    backendPool = pool
    await poolConnect

    const fixture = (await appPool.request().query(`
        INSERT dbo.teachers (name, email_hash, password_hash) VALUES (N'Idle Test', REPLICATE(N'd', 64), N'dummy');
        DECLARE @teacher INT = SCOPE_IDENTITY();
        INSERT dbo.classes (class_name, year_group_id, teacher_id) VALUES (N'Year 7 Idle', 7, @teacher);
        DECLARE @class INT = SCOPE_IDENTITY();
        INSERT dbo.lessons (lesson_title, class_id, mark_scheme_file_name, mark_scheme_mime_type)
        VALUES (N'Idle', @class, N'scheme.pdf', N'application/pdf');
        DECLARE @lesson INT = SCOPE_IDENTITY();
        INSERT dbo.students (student_name, class_id) VALUES (N'Pupil A', @class);
        SELECT @teacher AS teacher_id, @class AS class_id, @lesson AS lesson_id, CAST(SCOPE_IDENTITY() AS INT) AS student_id;
    `)).recordset[0]
    const setStatus = (table, status, extra = '') => appPool.request()
        .input('status', status).query(`UPDATE dbo.${table} SET status = @status ${extra}`)

    // ── Marking jobs (services/studentMarkingRecovery.js) ──────────────────
    assert.equal(await markingJobDb.hasUnfinishedJobs(), false, 'no jobs: nothing to recover')
    await markingJobDb.createQueued(fixture.teacher_id, fixture.lesson_id, fixture.student_id)
    assert.equal(await markingJobDb.hasUnfinishedJobs(), true, 'queued')
    await setStatus('marking_jobs', 'processing')
    assert.equal(await markingJobDb.hasUnfinishedJobs(), true, 'processing')
    await setStatus('marking_jobs', 'marking')
    assert.equal(await markingJobDb.hasUnfinishedJobs(), true, 'marking without an OCR id (this scan\'s)')
    await setStatus('marking_jobs', 'complete')
    assert.equal(await markingJobDb.hasUnfinishedJobs(), false, 'complete')
    await setStatus('marking_jobs', 'failed')
    assert.equal(await markingJobDb.hasUnfinishedJobs(), false, 'failed')

    // ── Mark scheme jobs (services/markSchemeConsumer.js) ──────────────────
    assert.equal(await markSchemeJobDb.hasUnfinishedJobs(), false, 'no jobs')
    const pending = await markSchemeJobDb.createPending(fixture.teacher_id, fixture.class_id, 'scheme.pdf', 'application/pdf')
    assert.equal(await markSchemeJobDb.hasUnfinishedJobs(), false, 'awaiting upload is not work to recover')
    await markSchemeJobDb.setBlobName(pending.job_id, fixture.teacher_id, 'scheme.pdf')
    await markSchemeJobDb.markQueued(pending.job_id, fixture.teacher_id, 'etag')
    assert.equal(await markSchemeJobDb.hasUnfinishedJobs(), true, 'queued')
    for (const status of ['processing', 'ocr']) {
        await setStatus('mark_scheme_jobs', status)
        assert.equal(await markSchemeJobDb.hasUnfinishedJobs(), true, status)
    }
    for (const status of ['complete', 'failed']) {
        await setStatus('mark_scheme_jobs', status)
        assert.equal(await markSchemeJobDb.hasUnfinishedJobs(), false, status)
    }

    console.log('Recovery "unfinished work" checks passed for marking and mark scheme jobs.')
} finally {
    if (backendPool) await backendPool.close()
    if (appPool) await appPool.close()
    await master.request().batch(`
        IF DB_ID(N'${database}') IS NOT NULL
        BEGIN
            ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
            DROP DATABASE [${database}];
        END`)
    await master.close()
}
