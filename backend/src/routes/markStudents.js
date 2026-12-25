// POST /lessons/:lessonId/mark-students -- the marking page's "Submit N
// students": every uploaded student in the class, submitted together, so the
// worker sees the complete queued set when it chooses OCR batch sizes.
//
// At most 100 students (a class's most, config/limits.js). Each submission
// that queues work takes one slot from the teacher's marking limit
// (markingSubmit, 10 an hour) inside lessonDb.submitUploads' transaction; a
// refused one queues nothing and is answered 429 with when to try again. A
// repeated submission returns its existing jobs without a slot.
//
// Queued work wakes the marking recovery scan (wakeRecovery), which runs only
// while there is unfinished work (services/workScanner.js).
//
// Database and queue access are passed in so the handler can be tested
// without SQL or Service Bus (backend/testing/markStudents.test.mjs).
import { MAX_STUDENTS_PER_SUBMISSION } from '../config/limits.js'
import { LimitError } from '../services/limits.js'
import { sendLimit } from '../middleware/rateLimit.js'

export function makeMarkStudents({ lessonDb, markingJobDb, sendStudentMarkingRequest, wakeRecovery = () => {} }) {
    return async function markStudents(req, res, next) {
        const lessonId = Number(req.params.lessonId)
        const teacherId = req.user.id
        const studentIds = req.body?.studentIds
        if (!Number.isSafeInteger(lessonId) || lessonId <= 0 ||
            !Array.isArray(studentIds) || studentIds.length < 1 ||
            studentIds.length > MAX_STUDENTS_PER_SUBMISSION ||
            studentIds.some(id => !Number.isSafeInteger(id) || id <= 0) ||
            new Set(studentIds).size !== studentIds.length) {
            return res.status(400).json({ error: `Provide 1 to ${MAX_STUDENTS_PER_SUBMISSION} unique student IDs` })
        }

        try {
            const scheme = await lessonDb.getOcrText(lessonId, teacherId)
            if (!scheme) return res.status(404).json({ error: 'Lesson not found' })
            if (!scheme.confirmed_question_text?.trim()) {
                return res.status(409).json({ error: 'Confirm the question before submitting student work' })
            }

            const { jobs: rows, created } = await lessonDb.submitUploads(lessonId, teacherId, studentIds)
            if (rows.length !== studentIds.length) {
                throw new Error('Not all student marking jobs were created')
            }
            if (created) wakeRecovery()

            // Rows are already durable and recovery-eligible. If a send fails,
            // the recovery scanner publishes it; the client must not resubmit.
            for (const row of created ? rows : []) {
                try {
                    await sendStudentMarkingRequest({
                        jobId: row.job_id, teacherId, lessonId,
                        studentId: row.student_id,
                    })
                    await markingJobDb.markPublished(row.job_id)
                } catch (err) {
                    console.error(`Could not publish student marking job ${row.job_id}:`, err)
                }
            }

            res.status(202).json({
                ok: true,
                jobs: rows.map(row => ({ jobId: row.job_id, studentId: row.student_id })),
            })
        } catch (err) {
            if (err instanceof LimitError) return sendLimit(res, err)
            if (err.status) return res.status(err.status).json({ error: err.message, studentId: err.studentId })
            next(err)
        }
    }
}
