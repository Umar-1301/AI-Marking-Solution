import assert from 'node:assert/strict'
import test from 'node:test'
import sql from 'mssql'
import { pool, poolConnect, lessonUploadDb } from '../SQL/index.js'

test('saved upload lookup only returns the owning teacher and class student', async t => {
    await poolConnect
    const candidate = (await pool.request().query(`
        SELECT TOP (1) l.id AS lesson_id, s.id AS student_id,
               c.teacher_id,
               (SELECT TOP (1) id FROM dbo.teachers WHERE id <> c.teacher_id) AS other_teacher_id
        FROM dbo.lessons AS l
        JOIN dbo.classes AS c ON c.id = l.class_id
        JOIN dbo.students AS s ON s.class_id = c.id
        LEFT JOIN dbo.lesson_uploads AS u ON u.lesson_id = l.id AND u.student_id = s.id
        WHERE u.lesson_id IS NULL
    `)).recordset[0]

    if (!candidate?.other_teacher_id) {
        t.skip('Need two teachers and a session/student without a saved upload')
        await pool.close()
        return
    }

    const transaction = new sql.Transaction(pool)
    await transaction.begin()
    try {
        await new sql.Request(transaction)
            .input('lessonId', sql.Int, candidate.lesson_id)
            .input('studentId', sql.Int, candidate.student_id)
            .query(`
                INSERT INTO dbo.lesson_uploads
                    (lesson_id, student_id, blob_name, file_name, mime_type, size_bytes, page_count)
                VALUES (@lessonId, @studentId, N'ownership-test.pdf', N'ownership-test.pdf',
                        N'application/pdf', 100, 1)
            `)
        const owner = await lessonUploadDb.findForStudent(
            candidate.lesson_id, candidate.student_id, candidate.teacher_id, transaction)
        const other = await lessonUploadDb.findForStudent(
            candidate.lesson_id, candidate.student_id, candidate.other_teacher_id, transaction)
        assert.equal(owner?.file_name, 'ownership-test.pdf')
        assert.equal(other, undefined)
    } finally {
        await transaction.rollback()
        await pool.close()
    }
})
