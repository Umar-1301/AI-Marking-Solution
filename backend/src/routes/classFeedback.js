// POST /lessons/:lessonId/class-feedback -- up to three cached, class-wide
// points of improvement, built on the server from the improvements stored
// for each Luna-marked essay, and a sentence on each skill of the mark
// scheme, strongest for the class first (services/classFeedback.js).
//
// The route never waits for the model. It answers at once with one of:
//   waiting      marking or blind checks are still running
//   insufficient fewer than two essays have improvements to compare
//   complete     the cached points and skills for the current marks, with analyzedCount
//   preparing    a generation for the current marks is running; ask again
//   failed       the generation for the current marks failed
//   limited      the teacher has no class feedback generations left this
//                hour (config/limits.js classFeedback); with message and
//                retryAfterSeconds
// A generation starts only when this request wins lessonDb.claimClassFeedback
// (one conditional UPDATE, so two tabs or two backend replicas never both
// call the model), which also takes a slot from the teacher's limit; checks
// that can't start one never use a slot. It then runs in the background (runClassFeedback) and
// saves the points, or records the failure, for those marks. A failure is
// not retried by checks, only by the panel's Try again ({ retry: true }).
//
// The browser sends only the lesson id and that flag, in a JSON body, as the
// pick and retry routes require. Database and AI access are passed in so the
// handler can be tested without SQL or the AI service
// (backend/testing/classFeedback.test.mjs).
import { inputSecurity } from '../middleware/inputSecurity.js'
import {
    classFeedbackHash, classFeedbackSource, requestClassFeedback, runClassFeedback, storedFeedback,
} from '../services/classFeedback.js'

// {} or { retry: true }; nothing else.
function validBody(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false
    const keys = Object.keys(body)
    return keys.every(key => key === 'retry') && (!('retry' in body) || typeof body.retry === 'boolean')
}

// The points and skills in `state` if they were written for these marks,
// checked and cleaned again on the way out; no points if none are usable.
function cachedFor(state, hash) {
    return state?.class_feedback_hash === hash
        ? storedFeedback(state.class_feedback_text) : { points: [], skills: [] }
}

export function makeClassFeedbackRoute({ lessonDb, markingDb, blindPending = async () => [],
                                        generate = requestClassFeedback }) {
    return async (req, res, next) => {
        try {
            const lessonId = Number(req.params.lessonId)
            if (!Number.isSafeInteger(lessonId) || lessonId <= 0) {
                return res.status(400).json({ error: 'Invalid lesson' })
            }
            // A JSON body, as every other write route needs: express.json()
            // parses only application/json, which a cross-site form can't
            // send without a CORS preflight.
            if (!validBody(req.body)) return res.status(400).json({ error: 'Invalid request' })
            const teacherId = req.user.id
            const lesson = await lessonDb.findLesson(lessonId, teacherId)
            if (!lesson) return res.status(404).json({ error: 'Lesson not found' })
            if (lesson.active_count > 0 || lesson.session_status === 'processing'
                || lesson.session_status === 'upload_needed') {
                return res.json({ status: 'waiting' })
            }

            const [ocrRow, rows, blindIds] = await Promise.all([
                lessonDb.getOcrText(lessonId, teacherId),
                markingDb.getResults(lessonId, teacherId),
                blindPending(lessonId, teacherId),
            ])
            if (blindIds.length > 0) return res.json({ status: 'waiting' })
            const source = classFeedbackSource(ocrRow, rows)
            if (!source || source.essays.length < 2) return res.json({ status: 'insufficient' })
            const hash = classFeedbackHash(source)
            const complete = ({ points, skills }) => res.json({ status: 'complete', points, skills,
                                                                analyzedCount: source.essays.length })

            const cached = cachedFor(await lessonDb.getClassFeedback(lessonId, teacherId), hash)
            if (cached.points.length > 0) return complete(cached)

            const claim = await lessonDb.claimClassFeedback(lessonId, teacherId, hash, req.body.retry === true)
            if (claim.claimed) {
                // Not awaited: runClassFeedback never rejects, and the
                // outcome is read back from the lesson by later checks.
                runClassFeedback({ lessonDb, generate }, lessonId, teacherId, hash, source)
                return res.json({ status: 'preparing' })
            }
            if (claim.limited) {
                return res.json({ status: 'limited', message: claim.limited.message,
                                  retryAfterSeconds: claim.limited.retryAfterSeconds })
            }

            // Not ours to start: read where it stands now.
            const state = await lessonDb.getClassFeedback(lessonId, teacherId)
            const ready = cachedFor(state, hash)
            if (ready.points.length > 0) return complete(ready)
            if (state?.class_feedback_status === 'generating' && state.class_feedback_pending_hash === hash) {
                return res.json({ status: 'preparing' })
            }
            // Failed for these marks, or cached points with nothing usable left.
            res.json({ status: 'failed' })
        } catch (err) {
            next(err)
        }
    }
}

// The route as mounted: inputSecurity first, as the pick and retry routes
// have it, then the handler.
export function classFeedbackRoute(deps) {
    return [inputSecurity, makeClassFeedbackRoute(deps)]
}
