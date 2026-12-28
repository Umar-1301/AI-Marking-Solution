// routes/markStudents.js: the marking page's "Submit N students", with its
// database and queue passed in (no SQL or Service Bus).
import './placeholderEnv.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeMarkStudents } from '../src/routes/markStudents.js'
import { LimitError } from '../src/services/limits.js'

// Teacher 1 owns lesson 9 with its question confirmed. submitUploads is
// whatever the test needs it to be.
function deps({ submitUploads } = {}) {
    const calls = { submitted: [], published: [], woken: 0 }
    return {
        calls,
        wakeRecovery: () => { calls.woken += 1 },
        lessonDb: {
            getOcrText: async (lessonId, teacherId) =>
                lessonId === 9 && teacherId === 1 ? { confirmed_question_text: 'Question' } : undefined,
            submitUploads: async (lessonId, teacherId, studentIds) => {
                calls.submitted.push(studentIds)
                if (submitUploads) return submitUploads(studentIds)
                return { created: true, jobs: studentIds.map(id => ({ job_id: `job-${id}`, student_id: id })) }
            },
        },
        markingJobDb: { markPublished: async () => {} },
        sendStudentMarkingRequest: async message => { calls.published.push(message) },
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

async function submit(d, studentIds, lessonId = '9') {
    const res = fakeRes()
    let nextArg = 'not called'
    await makeMarkStudents(d)({ params: { lessonId }, body: { studentIds }, user: { id: 1 } }, res,
        arg => { nextArg = arg })
    return { res, nextArg }
}

const ids = n => Array.from({ length: n }, (_, index) => index + 1)

test('a class of up to 100 is queued and every job is sent', async () => {
    const d = deps()
    const { res } = await submit(d, ids(100))
    assert.equal(res.statusCode, 202)
    assert.equal(res.body.jobs.length, 100)
    assert.equal(d.calls.published.length, 100)
})

test('queueing work wakes the marking recovery scan; a repeat or a refusal does not', async () => {
    const queued = deps()
    await submit(queued, [1, 2])
    assert.equal(queued.calls.woken, 1)

    const repeat = deps({ submitUploads: studentIds => ({
        created: false, jobs: studentIds.map(id => ({ job_id: `job-${id}`, student_id: id })),
    }) })
    await submit(repeat, [1, 2])
    assert.equal(repeat.calls.woken, 0)

    const limited = deps({ submitUploads: () => { throw new LimitError('markingSubmit', 60) } })
    await submit(limited, [1])
    assert.equal(limited.calls.woken, 0)
})

test('more than 100 students in one submission is refused before anything is queued', async () => {
    const d = deps()
    const { res } = await submit(d, ids(101))
    assert.equal(res.statusCode, 400)
    assert.deepEqual(res.body, { error: 'Provide 1 to 100 unique student IDs' })
    assert.equal(d.calls.submitted.length, 0)
})

test('with no marking submissions left this hour: 429, the message, and nothing sent', async () => {
    const d = deps({ submitUploads: () => { throw new LimitError('markingSubmit', 1500) } })
    const { res, nextArg } = await submit(d, [1, 2, 3])
    assert.equal(nextArg, 'not called')
    assert.equal(res.statusCode, 429)
    assert.equal(res.headers['Retry-After'], '1500')
    assert.deepEqual(res.body, {
        error: 'You can submit work for marking 10 times an hour. Try again in 25 minutes.',
        retryAfterSeconds: 1500,
    })
    assert.equal(d.calls.published.length, 0)
})

test('a repeated submission returns its jobs without sending them again', async () => {
    const d = deps({ submitUploads: studentIds => ({
        created: false, jobs: studentIds.map(id => ({ job_id: `job-${id}`, student_id: id })),
    }) })
    const { res } = await submit(d, [1, 2])
    assert.equal(res.statusCode, 202)
    assert.equal(d.calls.published.length, 0)
})

test('the existing checks stay: ids, an owned lesson, a confirmed question, a missing upload', async () => {
    assert.equal((await submit(deps(), [1, 1])).res.statusCode, 400)
    assert.equal((await submit(deps(), [0])).res.statusCode, 400)
    assert.equal((await submit(deps(), [1], '8')).res.statusCode, 404)

    const unconfirmed = deps()
    unconfirmed.lessonDb.getOcrText = async () => ({ confirmed_question_text: ' ' })
    assert.equal((await submit(unconfirmed, [1])).res.statusCode, 409)

    const missing = deps({ submitUploads: () => {
        throw Object.assign(new Error('Student 2 has no saved upload'), { status: 400, studentId: 2 })
    } })
    const { res } = await submit(missing, [1, 2])
    assert.equal(res.statusCode, 400)
    assert.deepEqual(res.body, { error: 'Student 2 has no saved upload', studentId: 2 })
})

test('any other failure goes to the error handler', async () => {
    const failure = new Error('SQL down')
    const { nextArg } = await submit(deps({ submitUploads: () => { throw failure } }), [1])
    assert.equal(nextArg, failure)
})
