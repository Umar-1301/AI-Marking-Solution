// Recovery for student marking jobs: puts back attempts whose lease expired
// (a worker stopped mid-job, e.g. on a restart or deploy), fails jobs that
// used all their attempts, and resends queue messages that were lost after a
// job was saved.
//
// It runs only while there is unfinished work (services/workScanner.js): it
// starts when the backend starts and when marking or a retry is queued
// (wakeStudentMarkingRecovery), scans every 15 seconds while any job it looks
// after is unfinished, and stops when none are, so an idle app sends SQL
// nothing and the database can pause.
import { markingJobDb } from '../db/index.js'
import {
    sendStudentMarkingRequest,
    sendStudentOcrRetryRequest,
} from './queueService.js'
import { STUDENT_MARKING_RECOVERY_SCAN_MS } from '../config/studentMarkingProcessing.js'
import { makeWorkScanner } from './workScanner.js'

// One recovery pass. -> true while unfinished marking work remains.
// Database and queue access are passed in so it can be tested without SQL or
// Service Bus (backend/testing/studentMarkingRecovery.test.mjs).
export function makeStudentMarkingScan({ markingJobDb, sendStudentMarkingRequest, sendStudentOcrRetryRequest }) {
    return async function scan() {
        await markingJobDb.recoverExpiredAttempts()
        await markingJobDb.failExhaustedQueued()
        const jobs = await markingJobDb.reserveRecoveryJobs()
        for (const job of jobs) {
            try {
                const send = job.ocr_retry_pending
                    ? sendStudentOcrRetryRequest : sendStudentMarkingRequest
                await send({
                    jobId: job.job_id,
                    teacherId: job.teacher_id,
                    lessonId: job.lesson_id,
                    studentId: job.student_id,
                    attemptCount: job.attempt_count,
                })
                await markingJobDb.markPublished(job.job_id, job.attempt_count)
            } catch (err) {
                // The SQL reservation expires, so a later scan can resend.
                console.error(`Could not republish student marking job ${job.job_id}:`, err)
            }
        }
        return markingJobDb.hasUnfinishedJobs()
    }
}

const recovery = makeWorkScanner({
    scan: makeStudentMarkingScan({ markingJobDb, sendStudentMarkingRequest, sendStudentOcrRetryRequest }),
    intervalMs: STUDENT_MARKING_RECOVERY_SCAN_MS,
    onError: err => console.error('Student marking recovery scan failed:', err),
})

// Called when marking jobs are queued (routes/markStudents.js, retryMarking.js).
export const wakeStudentMarkingRecovery = () => recovery.wake()

// At startup: recovers anything left by a previous run, then keeps scanning
// only while work remains.
export function startStudentMarkingRecovery() {
    recovery.wake()
}
