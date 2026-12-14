// The review parts of GET /lessons/:lessonId/results. The teacher's own marks
// (checked) are read for every lesson -- a mark picked from a Luna range is
// one -- while blind picks, checks and the review entry stay behind teacher
// review (TEACHER_REVIEW_ENABLED). Database access is passed in, so this can
// be tested without SQL (backend/testing/resultsReview.test.mjs).
import {
    checkSummary,
    checkedMarks,
    chooseBlind,
    levelsFor,
    selectedQuestionExtraction,
    wrongQuestionNotes,
} from './reviewService.js'

export async function resultsReview({ lessonDb, reviewDb, reviewEnabled }, lessonId, teacherId) {
    const ocrRow = await lessonDb.getOcrText(lessonId, teacherId)
    const levels = ocrRow ? levelsFor(selectedQuestionExtraction(ocrRow)) : null
    const enabled = reviewEnabled()
    const reviewAvailable = enabled && Boolean(levels)
    // The blind checks are picked before any mark is shown.
    if (reviewAvailable) await reviewDb.ensureBlindPicks(lessonId, teacherId, chooseBlind)
    const reviewRows = await reviewDb.listResults(lessonId, teacherId)
    return {
        reviewAvailable,
        blindPending: enabled
            ? reviewRows.filter(row => row.blind_pick && !row.review_id).map(row => row.student_id)
            : [],
        checks: enabled ? { ...checkSummary(reviewRows), wrongQuestion: wrongQuestionNotes(reviewRows) } : null,
        checked: checkedMarks(reviewRows, levels),
    }
}
