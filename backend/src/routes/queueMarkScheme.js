// POST /lessons/mark-scheme-jobs/:jobId/queue -- sends an uploaded mark scheme
// to the consumer for OCR and extraction (services/markSchemeConsumer.js).
//
// Queueing takes a slot from the teacher's mark scheme limit
// (config/limits.js markSchemeQueue, 10 an hour) inside
// markSchemeJobDb.markQueued's transaction; with none left the job stays
// waiting and the answer is 429 with when to try again. If the queue send
// fails, the job goes back to waiting and the slot is given back. A job
// already on its way is answered without a slot.
//
// A queued job wakes the mark scheme recovery scan (wakeRecovery), which runs
// only while there is unfinished work (services/workScanner.js).
//
// Database, Blob and queue access are passed in so the handler can be tested
// without SQL, Blob storage or Service Bus (backend/testing/queueMarkScheme.test.mjs).
import { FileRejectedError, checkDeclaredFile } from '../services/fileChecks.js'
import { LimitError, teacherSubject } from '../services/limits.js'
import { sendLimit } from '../middleware/rateLimit.js'
import { testFlowId, traceMarkScheme } from '../logging/markSchemeTrace.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ON_ITS_WAY = new Set(['queued', 'processing', 'ocr', 'complete'])

export function makeQueueMarkScheme({ markSchemeJobDb, getMarkSchemeProperties, sendMarkSchemeRequest, limitDb,
                                     wakeRecovery = () => {} }) {
    return async function queueMarkScheme(req, res, next) {
        const { jobId } = req.params
        if (!UUID.test(jobId)) return res.status(400).json({ error: 'Invalid job ID' })

        try {
            const teacherId = req.user.id
            const job = await markSchemeJobDb.findOwned(jobId, teacherId)
            if (!job) return res.status(404).json({ error: 'Job not found' })
            if (ON_ITS_WAY.has(job.status)) return res.status(202).json({ jobId, status: job.status })
            if (job.status !== 'awaiting_upload' || !job.blob_name) {
                return res.status(409).json({ error: 'Job cannot be queued' })
            }

            const properties = await getMarkSchemeProperties(job.blob_name)
            if (!properties) {
                return res.status(400).json({ error: 'Mark scheme upload has not completed' })
            }
            // Size from the stored Blob, so an oversized upload is refused here
            // rather than downloaded by the consumer.
            try {
                checkDeclaredFile({
                    fileName: job.file_name, mimeType: job.mime_type, size: properties.contentLength,
                })
            } catch (err) {
                if (err instanceof FileRejectedError) return res.status(400).json({ error: err.message })
                throw err
            }

            const queued = await markSchemeJobDb.markQueued(jobId, teacherId, properties.etag)
            if (!queued.queued) return res.status(409).json({ error: 'Job was already queued' })
            wakeRecovery()
            try {
                await sendMarkSchemeRequest(jobId)
                traceMarkScheme('queued', { flow_id: testFlowId(req), job_id: jobId })
            } catch (err) {
                await markSchemeJobDb.restorePending(jobId, teacherId)
                await limitDb.refund('markSchemeQueue', teacherSubject(teacherId), queued.eventId)
                throw err
            }
            res.status(202).json({ jobId, status: 'queued' })
        } catch (err) {
            if (err instanceof LimitError) return sendLimit(res, err)
            next(err)
        }
    }
}
