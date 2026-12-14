import test from 'node:test'
import assert from 'node:assert/strict'
import { makePickMark, pickMarkRoute } from '../src/routes/pickMark.js'

const OCR_ROW = {
    structured_scheme: JSON.stringify({ questions: [{ question_number: '4' }] }),
    thread_extraction: JSON.stringify({ questions: { '4': { assessment_objectives: { AO4: { band_marks: [
        { band: 'Level 1', marks: '1-3' }, { band: 'Level 2', marks: '4-6' }, { band: 'Level 3', marks: '7-9' },
    ] } } } } }),
    selected_question_index: 0,
}
const LUNA_FINAL = { status: 'complete', markingRoute: 'luna',
    luna: { lowMark: 5, midMark: 6, highMark: 7, maxMark: 15 },
    result: { score: 6, maxScore: 15, engine: { level: 2, mark: 6, maxMark: 15 },
        breakdown: [{ awardedBand: 'Level 2' }] } }
const ROW = { result_id: 11, student_id: 3, student_grade: JSON.stringify({ score: 5, maxScore: 15 }),
    final_result: JSON.stringify(LUNA_FINAL), marked_at: '2026-12-11 10:00:00',
    review_id: null, review_mode: null, blind_pick: 0 }

// Teacher 1 owns lesson 9 and student 3; nobody else can see either.
async function call({ teacherId = 1, studentId = '3', body = { mark: 7 }, row = ROW,
                      reviewEnabled = false, saveResult = {} } = {}) {
    const saved = []
    const handler = makePickMark({
        lessonDb: { getOcrText: async (lessonId, teacher) => (lessonId === 9 && teacher === 1 ? OCR_ROW : null) },
        reviewDb: {
            getResult: async (lessonId, student, teacher) =>
                (lessonId === 9 && student === 3 && teacher === 1 ? row : undefined),
            saveReview: async review => { saved.push(review); return saveResult },
        },
        reviewEnabled: () => reviewEnabled,
    })
    const res = {
        statusCode: 200, body: null,
        status(code) { this.statusCode = code; return this },
        json(value) { this.body = value; return this },
    }
    let error = null
    await handler({ params: { lessonId: '9', studentId }, body, user: { id: teacherId } }, res,
        err => { error = err })
    if (error) throw error
    return { res, saved }
}

test("a mark picked from the range is saved as the teacher's review", async () => {
    const { res, saved } = await call()
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.body, { level: 3, mark: 7 })
    assert.equal(saved.length, 1)
    assert.equal(saved[0].resultId, 11)
    assert.equal(saved[0].teacherId, 1)
    assert.equal(saved[0].reviewMode, 'normal')
    assert.equal(saved[0].outcome, 'changed')
    assert.equal(saved[0].teacherLevel, 3)
    assert.equal(saved[0].teacherMark, 7)
    assert.equal(saved[0].engine.mark, 6)
})

test("keeping Luna's middle mark is saved as confirmed", async () => {
    const { saved } = await call({ body: { mark: 6 } })
    assert.equal(saved[0].outcome, 'confirmed')
    assert.equal(saved[0].teacherLevel, 2)
})

test('a mark outside the range, or not a whole number, is refused', async () => {
    for (const body of [{ mark: 8 }, { mark: 4 }, { mark: '7' }, { mark: 6.5 }, {}]) {
        const { res, saved } = await call({ body })
        assert.equal(res.statusCode, 400, JSON.stringify(body))
        assert.deepEqual(saved, [])
    }
})

test("another teacher's essay and a missing one look the same", async () => {
    const other = await call({ teacherId: 2 })
    const missing = await call({ studentId: '4' })
    assert.equal(other.res.statusCode, 404)
    assert.deepEqual(other.res.body, missing.res.body)
    assert.equal(missing.res.statusCode, 404)
    assert.deepEqual(other.saved, [])
})

test('a blind check not yet reviewed stays hidden while teacher review is on', async () => {
    const row = { ...ROW, blind_pick: 1 }
    assert.equal((await call({ row, reviewEnabled: true })).res.statusCode, 404)
    assert.equal((await call({ row, reviewEnabled: false })).res.statusCode, 200)
})

test('an essay that was not marked by Luna has no range to pick from', async () => {
    const row = { ...ROW, final_result: JSON.stringify({ ...LUNA_FINAL, markingRoute: undefined, luna: undefined }) }
    assert.equal((await call({ row })).res.statusCode, 409)
})

test('invalid ids are refused before any lookup', async () => {
    assert.equal((await call({ studentId: 'abc' })).res.statusCode, 400)
})

test('a saved blind check cannot be changed', async () => {
    assert.equal((await call({ saveResult: { locked: true } })).res.statusCode, 409)
})

test('an essay with no whole-number mark to start from is refused, not a server error', async () => {
    const noMark = { ...LUNA_FINAL, result: { maxScore: 15, engine: { level: 2, maxMark: 15 },
        breakdown: [{ awardedBand: 'Level 2' }] } }
    const { res, saved } = await call({
        row: { ...ROW, student_grade: JSON.stringify({}), final_result: JSON.stringify(noMark) },
    })
    assert.equal(res.statusCode, 409)
    assert.deepEqual(res.body, { error: 'This essay has no mark to pick from' })
    assert.deepEqual(saved, [])
})

// The route as mounted in routes/lessons.js: inputSecurity, then the handler,
// as the review routes have it (routes/review.js).
async function callRoute(body) {
    const reads = []
    const handlers = pickMarkRoute({
        lessonDb: { getOcrText: async (...args) => { reads.push(args); return OCR_ROW } },
        reviewDb: {
            getResult: async () => ROW,
            saveReview: async () => ({}),
        },
        reviewEnabled: () => false,
    })
    const res = {
        statusCode: 200, body: null,
        status(code) { this.statusCode = code; return this },
        json(value) { this.body = value; return this },
    }
    const req = { params: { lessonId: '9', studentId: '3' }, body, user: { id: 1 } }
    for (const handler of handlers) {
        let next = false
        await handler(req, res, err => { if (err) throw err; next = true })
        if (!next) break
    }
    return { res, reads }
}

test('the mounted route checks the payload before anything is read', async () => {
    for (const body of [
        JSON.parse('{"mark": 7, "__proto__": {"admin": true}}'),
        { mark: 7, a: { b: { c: { d: { e: { f: 1 } } } } } },
        { mark: 7, note: 'x'.repeat(501) },
    ]) {
        const { res, reads } = await callRoute(body)
        assert.equal(res.statusCode, 400, JSON.stringify(Object.keys(body)))
        assert.deepEqual(reads, [])
    }
})

test('the mounted route still saves a valid pick', async () => {
    const { res } = await callRoute({ mark: 7 })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.body, { level: 3, mark: 7 })
})

test('a mark cannot be saved while the essay is being marked again', async () => {
    const { res } = await call({ saveResult: { busy: true } })
    assert.equal(res.statusCode, 409)
    assert.deepEqual(res.body, { error: 'This essay is being marked again. Try again when it has finished.' })
})
