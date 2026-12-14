import test from 'node:test'
import assert from 'node:assert/strict'
import { resultsReview } from '../src/services/resultsReview.js'

const OCR_ROW = {
    structured_scheme: JSON.stringify({ questions: [{ question_number: '4' }] }),
    thread_extraction: JSON.stringify({ questions: { '4': { assessment_objectives: { AO4: { band_marks: [
        { band: 'Level 1', marks: '1-3' }, { band: 'Level 2', marks: '4-6' }, { band: 'Level 3', marks: '7-9' },
    ] } } } } }),
    selected_question_index: 0,
}
const FINAL = JSON.stringify({ status: 'complete', result: { score: 6, maxScore: 15,
    engine: { level: 2, mark: 6, maxMark: 15 }, breakdown: [{ awardedBand: 'Level 2' }] } })
const reviewed = { student_id: 3, review_id: 8, teacher_level: 3, teacher_mark: 7, blind_pick: 0,
    student_grade: '{}', final_result: FINAL, marked_at: '2026-12-11 10:00:00' }
const blind = { student_id: 4, review_id: null, blind_pick: 1, student_grade: '{}', final_result: FINAL,
    marked_at: '2026-12-11 10:00:00' }

function deps(enabled, rows) {
    const calls = []
    return {
        calls,
        deps: {
            lessonDb: { getOcrText: async () => OCR_ROW },
            reviewDb: {
                ensureBlindPicks: async () => { calls.push('blind picks') },
                listResults: async () => rows,
            },
            reviewEnabled: () => enabled,
        },
    }
}

test("with teacher review off, the teacher's own marks are still returned", async () => {
    const { deps: d, calls } = deps(false, [reviewed])
    const out = await resultsReview(d, 9, 1)
    assert.deepEqual(out.checked[3], { level: 3, mark: 7, markRange: { min: 7, max: 9 }, maxMark: 15,
        suggested: { level: 2, mark: 6 } })
    assert.equal(out.reviewAvailable, false)
    assert.deepEqual(out.blindPending, [])
    assert.equal(out.checks, null)
    assert.deepEqual(calls, [])
})

test('with teacher review on, blind picks and checks are added', async () => {
    const { deps: d, calls } = deps(true, [reviewed, blind])
    const out = await resultsReview(d, 9, 1)
    assert.equal(out.reviewAvailable, true)
    assert.deepEqual(out.blindPending, [4])
    assert.equal(typeof out.checks.count, 'number')
    assert.deepEqual(calls, ['blind picks'])
    assert.equal(out.checked[3].mark, 7)
})
