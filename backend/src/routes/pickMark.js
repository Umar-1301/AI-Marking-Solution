// PUT /lessons/:lessonId/results/:studentId/mark -- the teacher's mark picked
// from a Luna range on the Feedback page. Saved as a teacher review
// (mark_reviews), the same record the review screen's "Adjust mark" writes,
// so there is one record of the teacher's mark. Works with teacher review on
// or off. The browser sends only the mark; the range, level and engine values
// are read from the database here. Database access is passed in so the
// handler can be tested without SQL (backend/testing/pickMark.test.mjs).
import { inputSecurity } from '../middleware/inputSecurity.js'
import {
    ReviewInputError,
    engineSnapshot,
    levelsFor,
    lunaRangeOf,
    outcomeFor,
    parsePick,
    selectedQuestionExtraction,
} from '../services/reviewService.js'

const validId = id => Number.isSafeInteger(id) && id > 0

export function makePickMark({ lessonDb, reviewDb, reviewEnabled }) {
    return async function pickMark(req, res, next) {
        try {
            const lessonId = Number.parseInt(req.params.lessonId, 10)
            const studentId = Number.parseInt(req.params.studentId, 10)
            if (!validId(lessonId) || !validId(studentId)) {
                return res.status(400).json({ error: 'Invalid essay' })
            }
            const ocrRow = await lessonDb.getOcrText(lessonId, req.user.id)
            const row = ocrRow ? await reviewDb.getResult(lessonId, studentId, req.user.id) : null
            // Missing, another teacher's, or a blind check still hidden from
            // the Feedback page: all answer the same way.
            if (!row || (reviewEnabled() && row.blind_pick && !row.review_id)) {
                return res.status(404).json({ error: 'No marked essay for this student' })
            }
            const range = lunaRangeOf(row)
            const levels = levelsFor(selectedQuestionExtraction(ocrRow))
            if (!range || !levels) {
                return res.status(409).json({ error: 'This essay has no mark range to pick from' })
            }
            const input = parsePick(req.body, range, levels)
            const engine = engineSnapshot(row)
            // As the review route does: without a whole-number mark there is
            // nothing to compare the pick with, and saving would fail.
            if (!Number.isInteger(engine.mark) || !Number.isInteger(engine.maxMark)) {
                return res.status(409).json({ error: 'This essay has no mark to pick from' })
            }
            const saved = await reviewDb.saveReview({
                resultId: row.result_id,
                lessonId,
                studentId,
                teacherId: req.user.id,
                reviewMode: row.review_mode ?? 'normal',
                outcome: outcomeFor(engine, input),
                engine,
                ...input,
            })
            if (saved.busy) {
                return res.status(409).json({ error: 'This essay is being marked again. Try again when it has finished.' })
            }
            if (saved.locked) return res.status(409).json({ error: 'A blind check cannot be changed once saved' })
            res.json({ level: input.teacherLevel, mark: input.teacherMark })
        } catch (err) {
            if (err instanceof ReviewInputError) return res.status(400).json({ error: err.message })
            next(err)
        }
    }
}

// The route as mounted: inputSecurity first (payload shape, size and string
// cleaning), as the review routes have it (routes/review.js), then the handler.
export function pickMarkRoute(deps) {
    return [inputSecurity, makePickMark(deps)]
}
