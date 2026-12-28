// routes/queueMarkScheme.js: sending an uploaded mark scheme for OCR, with its
// database, Blob check, queue and limit store passed in.
import './placeholderEnv.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeQueueMarkScheme } from '../src/routes/queueMarkScheme.js'
import { LimitError } from '../src/services/limits.js'

const JOB_ID = '8f2c1d4e-5b6a-4c3d-9e8f-1a2b3c4d5e6f'
const JOB = { job_id: JOB_ID, status: 'awaiting_upload', blob_name: 'schemes/1/job.pdf',
              file_name: 'scheme.pdf', mime_type: 'application/pdf' }

function deps({ job = JOB, markQueued, send } = {}) {
    const calls = { queued: [], sent: [], restored: [], refunded: [], woken: 0 }
    return {
        calls,
        wakeRecovery: () => { calls.woken += 1 },
        markSchemeJobDb: {
            findOwned: async (jobId, teacherId) => (jobId === JOB_ID && teacherId === 1 ? job : undefined),
            markQueued: async (jobId, teacherId, etag) => {
                calls.queued.push([jobId, teacherId, etag])
                return markQueued ? markQueued() : { queued: true, eventId: '77' }
            },
            restorePending: async (jobId, teacherId) => { calls.restored.push([jobId, teacherId]) },
        },
        getMarkSchemeProperties: async () => ({ etag: 'etag-1', contentLength: 1000 }),
        sendMarkSchemeRequest: async jobId => { calls.sent.push(jobId); if (send) await send() },
        limitDb: { refund: async (...args) => { calls.refunded.push(args) } },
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

async function queue(d, jobId = JOB_ID) {
    const res = fakeRes()
    let nextArg = 'not called'
    const req = { params: { jobId }, user: { id: 1 }, get: () => undefined }
    await makeQueueMarkScheme(d)(req, res, arg => { nextArg = arg })
    return { res, nextArg }
}

test('an uploaded mark scheme is queued and sent once', async () => {
    const d = deps()
    const { res } = await queue(d)
    assert.equal(res.statusCode, 202)
    assert.deepEqual(res.body, { jobId: JOB_ID, status: 'queued' })
    assert.deepEqual(d.calls.queued, [[JOB_ID, 1, 'etag-1']])
    assert.deepEqual(d.calls.sent, [JOB_ID])
    assert.deepEqual(d.calls.refunded, [])
})

test('a queued mark scheme wakes the mark scheme recovery scan; one already on its way does not', async () => {
    const queued = deps()
    await queue(queued)
    assert.equal(queued.calls.woken, 1)
    const onItsWay = deps({ job: { ...JOB, status: 'processing' } })
    await queue(onItsWay)
    assert.equal(onItsWay.calls.woken, 0)
})

test('with no mark schemes left this hour: 429 with when to try again, and nothing sent', async () => {
    const d = deps({ markQueued: () => { throw new LimitError('markSchemeQueue', 900) } })
    const { res } = await queue(d)
    assert.equal(res.statusCode, 429)
    assert.equal(res.headers['Retry-After'], '900')
    assert.deepEqual(res.body, {
        error: 'You can upload 10 mark schemes an hour. Try again in 15 minutes.', retryAfterSeconds: 900,
    })
    assert.deepEqual(d.calls.sent, [])
})

test('if the send fails, the job goes back to waiting and the teacher gets the slot back', async () => {
    const failure = new Error('Service Bus down')
    const d = deps({ send: async () => { throw failure } })
    const { nextArg } = await queue(d)
    assert.equal(nextArg, failure)
    assert.deepEqual(d.calls.restored, [[JOB_ID, 1]])
    assert.deepEqual(d.calls.refunded, [['markSchemeQueue', 't:1', '77']])
})

test('a job already on its way is answered without queueing it again or taking a slot', async () => {
    for (const status of ['queued', 'processing', 'ocr', 'complete']) {
        const d = deps({ job: { ...JOB, status } })
        const { res } = await queue(d)
        assert.equal(res.statusCode, 202)
        assert.deepEqual(res.body, { jobId: JOB_ID, status })
        assert.deepEqual(d.calls.queued, [])
    }
})

test('a job that stopped waiting meanwhile is a conflict', async () => {
    const d = deps({ markQueued: () => ({ queued: false }) })
    const { res } = await queue(d)
    assert.equal(res.statusCode, 409)
    assert.deepEqual(d.calls.sent, [])
})

test('the existing checks stay: a valid id, an owned job, a finished upload', async () => {
    assert.equal((await queue(deps(), 'not-a-uuid')).res.statusCode, 400)
    assert.equal((await queue(deps(), '8f2c1d4e-5b6a-4c3d-9e8f-000000000000')).res.statusCode, 404)
    const notUploaded = deps()
    notUploaded.getMarkSchemeProperties = async () => null
    assert.equal((await queue(notUploaded)).res.statusCode, 400)
    const failed = deps({ job: { ...JOB, status: 'failed' } })
    assert.equal((await queue(failed)).res.statusCode, 409)
})
