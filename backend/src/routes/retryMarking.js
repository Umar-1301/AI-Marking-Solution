// POST /lessons/:lessonId/results/:studentId/retry -- marks an essay again
// when its final marking was unavailable ("Earlier mark" on the Feedback
// page: only the holistic mark was saved, e.g. the Luna range failed). One
// normal marking job is queued for the same uploaded file; when the worker
// finishes, its save replaces the result. Nothing new is uploaded, so the
// submitted session's upload lock is unchanged.
// The browser sends only the ids, with an empty JSON body. Ownership and
// eligibility are checked in one SQL transaction (lessonDb.queueMarkingRetry),
// which locks the lesson so two clicks can't queue two jobs, and takes a slot
// from the teacher's retry limit (config/limits.js markingRetry, 30 an hour);
// with none left nothing is queued and the answer is 429 with when to try
// again. Database and queue access
// are passed in so the handler can be tested without SQL or Service Bus
// (backend/testing/retryMarking.test.mjs).
import { inputSecurity } from '../middleware/inputSecurity.js'
import { sendLimit } from '../middleware/rateLimit.js'
import { LimitError } from '../services/limits.js'

const validId = id => Number.isSafeInteger(id) && id > 0
const ACTIVE_JOB_STATUSES = new Set(['queued', 'processing', 'marking_queued', 'marking'])

function parseJson(value) {
    try { return value ? JSON.parse(value) : null } catch { return null }
}

// Why this saved result can't be retried, or null when it can. row: the
// essay's final_result, its teacher review id, its upload's blob name and
// its latest marking job's status.
export function retryRefusal(row) {
    const final = parseJson(row.final_result)
    if (!final || final.status === 'complete') return 'Only an essay showing its earlier mark can be retried'
    // Re-marking would replace the result the teacher's mark is attached to.
    if (row.review_id) return 'You have already checked this mark'
    if (ACTIVE_JOB_STATUSES.has(row.latest_status)) return 'This essay is already being marked'
    if (!row.blob_name) return 'The uploaded work for this essay is no longer available'
    return null
}

export function makeRetryMarking({ lessonDb, markingJobDb, sendStudentMarkingRequest, wakeRecovery = () => {} }) {
    return async function retryMarking(req, res, next) {
        try {
            const lessonId = Number.parseInt(req.params.lessonId, 10)
            const studentId = Number.parseInt(req.params.studentId, 10)
            if (!validId(lessonId) || !validId(studentId)) {
                return res.status(400).json({ error: 'Invalid essay' })
            }
            // A JSON body, as every other write route needs: express.json()
            // parses only application/json, which a cross-site form can't
            // send without a CORS preflight. The client sends {}.
            if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
                return res.status(400).json({ error: 'Invalid request' })
            }
            const teacherId = req.user.id
            const queued = await lessonDb.queueMarkingRetry(lessonId, teacherId, studentId, retryRefusal)
            if (queued.notFound) return res.status(404).json({ error: 'No marked essay for this student' })
            if (queued.refusal) return res.status(409).json({ error: queued.refusal })
            // The marking recovery scan runs only while there is unfinished work.
            wakeRecovery()

            // The job row is already durable and due for recovery, as bulk
            // marking's are: if this send fails, the recovery scan publishes it.
            try {
                await sendStudentMarkingRequest({ jobId: queued.jobId, teacherId, lessonId, studentId })
                await markingJobDb.markPublished(queued.jobId)
            } catch (err) {
                console.error(`Could not publish marking retry job ${queued.jobId}:`, err)
            }
            res.status(202).json({ jobId: queued.jobId })
        } catch (err) {
            if (err instanceof LimitError) return sendLimit(res, err)
            next(err)
        }
    }
}

// The route as mounted: inputSecurity first, as the review and pick routes
// have it, then the handler.
export function retryMarkingRoute(deps) {
    return [inputSecurity, makeRetryMarking(deps)]
}
