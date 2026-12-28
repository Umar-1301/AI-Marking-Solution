// Run against the local SQL Server only:
//   node --env-file=.env testing/entraIdentity.integration.mjs
// Creates and removes an isolated database; it never touches SQL_DATABASE.
//
// The teacher for an Entra External ID account (db/index.js
// teacherDb.resolveEntraTeacher): the one with its Entra id, else a new
// teacher, in one transaction. Never an existing teacher found by email: the
// old password sign-up never checked who owned an email, so a matching row
// could have been made by someone else to catch the real teacher.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import sql from 'mssql'

if (!process.env.SQL_USER || !process.env.SQL_PASSWORD ||
    !['localhost', '127.0.0.1'].includes(process.env.SQL_SERVER)) {
    throw new Error('This test requires local SQL credentials and SQL_SERVER=localhost')
}

const database = `EntraIdentityTest_${randomBytes(4).toString('hex')}`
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

    process.env.SQL_DATABASE = database
    const { teacherDb, pool, poolConnect } = await import('../src/db/index.js')
    backendPool = pool
    await poolConnect

    const row = async id => (await appPool.request().input('id', id)
        .query('SELECT id, name, email_hash, entra_oid, password_hash FROM dbo.teachers WHERE id = @id')).recordset[0]
    const hash = text => text.repeat(64).slice(0, 64)

    // ── A new teacher ───────────────────────────────────────────────────────
    const oidA = randomUUID()
    const created = await teacherDb.resolveEntraTeacher({ oid: oidA, emailHash: hash('a'), name: 'Teacher A' })
    assert.equal(created.outcome, 'created')
    const createdRow = await row(created.teacher.id)
    assert.equal(createdRow.entra_oid, oidA)
    assert.equal(createdRow.password_hash, null, 'an Entra teacher has no password here')
    assert.equal(createdRow.name, 'Teacher A')

    // ── The same account again: the same teacher, even if the email changed ─
    const again = await teacherDb.resolveEntraTeacher({ oid: oidA, emailHash: hash('z'), name: 'Renamed' })
    assert.deepEqual([again.outcome, again.teacher.id], ['existing', created.teacher.id])
    assert.equal((await row(created.teacher.id)).name, 'Teacher A', 'the name is not overwritten')

    // ── A password account with the same email is never taken over ──────────
    // Someone could have signed up with the teacher's email and a password of
    // their own; linking would let them in to everything the teacher adds.
    const planted = (await appPool.request().query(`
        INSERT dbo.teachers (name, email_hash, password_hash)
        OUTPUT INSERTED.id VALUES (N'Planted', REPLICATE(N'b', 64), N'bcrypt-hash')`)).recordset[0].id
    const refused = await teacherDb.resolveEntraTeacher({ oid: randomUUID(), emailHash: hash('b'), name: 'Real teacher' })
    assert.deepEqual(refused, { conflict: true })
    const plantedRow = await row(planted)
    assert.equal(plantedRow.entra_oid, null, 'the password account is not linked')
    assert.equal(plantedRow.password_hash, 'bcrypt-hash')
    const teachersWithB = (await appPool.request()
        .query(`SELECT COUNT(*) AS n FROM dbo.teachers WHERE email_hash = REPLICATE(N'b', 64)`)).recordset[0].n
    assert.equal(teachersWithB, 1, 'and no second teacher is made with that email')

    // ── An email in use by another Entra account is refused too ─────────────
    const conflict = await teacherDb.resolveEntraTeacher({ oid: randomUUID(), emailHash: hash('a'), name: 'Someone' })
    assert.deepEqual(conflict, { conflict: true })
    assert.equal((await row(created.teacher.id)).entra_oid, oidA, 'the existing teacher is unchanged')

    // ── Two first sign-ins at once make one teacher ─────────────────────────
    const oidC = randomUUID()
    const both = await Promise.all([1, 2].map(() =>
        teacherDb.resolveEntraTeacher({ oid: oidC, emailHash: hash('c'), name: 'Teacher C' })))
    assert.equal(both[0].teacher.id, both[1].teacher.id)
    assert.deepEqual(both.map(result => result.outcome).sort(), ['created', 'existing'])
    const count = (await appPool.request().input('oid', oidC)
        .query('SELECT COUNT(*) AS n FROM dbo.teachers WHERE entra_oid = @oid')).recordset[0].n
    assert.equal(count, 1)

    console.log('Entra identity checks passed: create, same account, no takeover by email, conflict, parallel first sign-in.')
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
