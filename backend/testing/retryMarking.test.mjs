import './placeholderEnv.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeRetryMarking, retryMarkingRoute, retryRefusal } from '../src/routes/retryMarking.js'
import { LimitError } from '../src/services/limits.js'

// The saved result of an "Earlier mark" essay: final marking failed, so only
// the holistic mark shows.
const EARLIER = {
    final_result: JSON.stringify({ status: 'failed', reason: 'TokenMismatchError' }),
    review_id: null, blob_name: 'lessons/9/students/3/upload.pdf', latest_status: 'complete',
}

// Teacher 1 owns lesson 9, where student 3 has a marked essay. The fake
// applies the route's refusal rule to the row, as the SQL transaction does.
function deps({ row = EARLIER, publish = async () => {}, limited = null } = {}) {
    const calls = { queued: [], published: [], markedPublished: [], woken: 0 }
    return {
        calls,
        wakeRecovery: () => { calls.woken += 1 },
        lessonDb: {
            queueMarkingRetry: async (lessonId, teacherId, studentId, refusalFor) => {
                if (lessonId !== 9 || teacherId !== 1 || studentId !== 3 || !row) return { notFound: true }
                const refusal = refusalFor(row)
                if (refusal) return { refusal }
                if (limited) throw limited
                calls.queued.push({ lessonId, teacherId, studentId })
                return { jobId: 'job-1' }
            },
        },
        markingJobDb: { markPublished: async jobId => { calls.markedPublished.push(jobId) } },
        sendStudentMarkingRequest: async message => { calls.published.push(message); await publish(message) },
    }
}

function fakeRes() {
    return {
        statusCode: 200, body: null, headers: {},
        set(name, value) { this.headers[name] = value; return this },
        status(code) { this.statusCode = code; return this },
        json(value) { this.body = value; return this },
    }
}

async function call({ teacherId = 1, lessonId = '9', studentId = '3', ...options } = {}) {
    // An explicit body: undefined must reach the route, not fall back to {}.
    const body = 'body' in options ? options.body : {}
    const d = deps(options)
    const res = fakeRes()
    let error = null
    await makeRetryMarking(d)({ params: { lessonId, studentId }, body, user: { id: teacherId } }, res,
        err => { error = err })
    if (error) throw error
    return { res, calls: d.calls }
}

test('an Earlier mark essay is queued again with its uploaded file and published', async () => {
    const { res, calls } = await call()
    assert.equal(res.statusCode, 202)
    assert.deepEqual(res.body, { jobId: 'job-1' })
    assert.deepEqual(calls.queued, [{ lessonId: 9, teacherId: 1, studentId: 3 }])
    assert.deepEqual(calls.published, [{ jobId: 'job-1', teacherId: 1, lessonId: 9, studentId: 3 }])
    assert.deepEqual(calls.markedPublished, ['job-1'])
})

test('a queued retry wakes the marking recovery scan; a refused one does not', async () => {
    assert.equal((await call()).calls.woken, 1)
    assert.equal((await call({ row: { ...EARLIER, latest_status: 'queued' } })).calls.woken, 0)
    assert.equal((await call({ limited: new LimitError('markingRetry', 60) })).calls.woken, 0)
})

test('with no retries left this hour: 429 with when to try again, and nothing queued or sent', async () => {
    const { res, calls } = await call({ limited: new LimitError('markingRetry', 200) })
    assert.equal(res.statusCode, 429)
    assert.equal(res.headers['Retry-After'], '200')
    assert.deepEqual(res.body, {
        error: 'You can retry marking 30 essays an hour. Try again in 4 minutes.', retryAfterSeconds: 200,
    })
    assert.deepEqual(calls.queued, [])
    assert.deepEqual(calls.published, [])
})

test('a skipped final marking also shows the earlier mark, so it can be retried', async () => {
    const row = { ...EARLIER, final_result: JSON.stringify({ status: 'skipped', reason: 'x' }) }
    assert.equal((await call({ row })).res.statusCode, 202)
})

test('a retry after a failed retry is allowed', async () => {
    assert.equal((await call({ row: { ...EARLIER, latest_status: 'failed' } })).res.statusCode, 202)
})

test('a complete result, including an off-task one, or no final result is refused', async () => {
    for (const final of [
        { status: 'complete', markingRoute: 'luna' },
        { status: 'complete', markingRoute: 'holistic_off_task' },
        null,
    ]) {
        const { res, calls } = await call({ row: { ...EARLIER, final_result: final && JSON.stringify(final) } })
        assert.equal(res.statusCode, 409)
        assert.deepEqual(res.body, { error: 'Only an essay showing its earlier mark can be retried' })
        assert.deepEqual(calls.queued, [])
    }
})

test('an essay the teacher has checked is refused', async () => {
    const { res, calls } = await call({ row: { ...EARLIER, review_id: 4 } })
    assert.equal(res.statusCode, 409)
    assert.deepEqual(res.body, { error: 'You have already checked this mark' })
    assert.deepEqual(calls.queued, [])
})

test('an essay already being marked is not queued twice', async () => {
    for (const latest_status of ['queued', 'processing', 'marking_queued', 'marking']) {
        const { res, calls } = await call({ row: { ...EARLIER, latest_status } })
        assert.equal(res.statusCode, 409, latest_status)
        assert.deepEqual(res.body, { error: 'This essay is already being marked' })
        assert.deepEqual(calls.queued, [])
    }
})

test('an essay with no saved upload is refused', async () => {
    const { res } = await call({ row: { ...EARLIER, blob_name: null } })
    assert.equal(res.statusCode, 409)
    assert.deepEqual(res.body, { error: 'The uploaded work for this essay is no longer available' })
})

test("another teacher's essay, or one with no result, answers like a missing one", async () => {
    for (const options of [{ teacherId: 2 }, { studentId: '4' }, { row: null }]) {
        const { res, calls } = await call(options)
        assert.equal(res.statusCode, 404)
        assert.deepEqual(res.body, { error: 'No marked essay for this student' })
        assert.deepEqual(calls.queued, [])
    }
})

test('invalid ids are refused before anything is read', async () => {
    for (const ids of [{ lessonId: 'x' }, { studentId: '0' }, { studentId: '-3' }]) {
        const { res, calls } = await call(ids)
        assert.equal(res.statusCode, 400)
        assert.deepEqual(calls.queued, [])
    }
})

test('a failed publish still answers 202: the queued job is published by recovery', async () => {
    const { res, calls } = await call({ publish: async () => { throw new Error('Service Bus down') } })
    assert.equal(res.statusCode, 202)
    assert.deepEqual(calls.markedPublished, [])
})

test('the refusal rule on its own', () => {
    assert.equal(retryRefusal(EARLIER), null)
    assert.equal(retryRefusal({ ...EARLIER, final_result: 'not json' }),
        'Only an essay showing its earlier mark can be retried')
})

test('the mounted route checks the payload before anything is read', async () => {
    const d = deps()
    const res = fakeRes()
    const req = { params: { lessonId: '9', studentId: '3' }, body: JSON.parse('{"__proto__": {"x": 1}}'),
        user: { id: 1 } }
    for (const handler of retryMarkingRoute(d)) {
        let next = false
        await handler(req, res, err => { if (err) throw err; next = true })
        if (!next) break
    }
    assert.equal(res.statusCode, 400)
    assert.deepEqual(d.calls.queued, [])
})

test('a request without a JSON body is refused: a cross-site form cannot send one', async () => {
    // express.json() leaves req.body undefined for a form or text/plain post.
    for (const body of [undefined, null, 'mark=1', []]) {
        const { res, calls } = await call({ body })
        assert.equal(res.statusCode, 400, JSON.stringify(body))
        assert.deepEqual(res.body, { error: 'Invalid request' })
        assert.deepEqual(calls.queued, [])
    }
})
