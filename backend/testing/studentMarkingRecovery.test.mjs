// services/studentMarkingRecovery.js: one recovery pass does what it always
// did, then says whether unfinished marking work remains, so the scan stops
// when there is none (services/workScanner.js).
import './placeholderEnv.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'

// db/index.js starts connecting its pool on import; nothing here queries it.
const { pool, poolConnect } = await import('../src/db/index.js')
poolConnect.catch(() => {})
test.after(() => pool.close().catch(() => {}))

const { makeStudentMarkingScan } = await import('../src/services/studentMarkingRecovery.js')

function deps({ unfinished = true, jobs = [], failSend = false } = {}) {
    const calls = []
    return {
        calls,
        markingJobDb: {
            recoverExpiredAttempts: async () => { calls.push('recoverExpired') },
            failExhaustedQueued: async () => { calls.push('failExhausted') },
            reserveRecoveryJobs: async () => { calls.push('reserve'); return jobs },
            markPublished: async jobId => { calls.push(`published ${jobId}`) },
            hasUnfinishedJobs: async () => { calls.push('unfinished?'); return unfinished },
        },
        sendStudentMarkingRequest: async ({ jobId }) => {
            if (failSend) throw new Error('Service Bus down')
            calls.push(`sent ${jobId}`)
        },
        sendStudentOcrRetryRequest: async ({ jobId }) => { calls.push(`ocr retry ${jobId}`) },
    }
}

const job = (id, extra = {}) => ({ job_id: id, teacher_id: 1, lesson_id: 2, student_id: 3, attempt_count: 1, ...extra })

test('a pass recovers, resends, then reports that work remains', async () => {
    const d = deps({ jobs: [job('a'), job('b', { ocr_retry_pending: true })] })
    assert.equal(await makeStudentMarkingScan(d)(), true)
    assert.deepEqual(d.calls, [
        'recoverExpired', 'failExhausted', 'reserve',
        'sent a', 'published a', 'ocr retry b', 'published b',
        'unfinished?',
    ])
})

test('with no unfinished marking work it reports none, so scanning stops', async () => {
    const d = deps({ unfinished: false })
    assert.equal(await makeStudentMarkingScan(d)(), false)
})

test('a failed resend does not stop the pass; the reservation lets a later scan resend', async () => {
    const original = console.error
    console.error = () => {}
    try {
        const d = deps({ jobs: [job('a')], failSend: true })
        assert.equal(await makeStudentMarkingScan(d)(), true)
        assert.ok(!d.calls.includes('published a'))
        assert.equal(d.calls.at(-1), 'unfinished?')
    } finally {
        console.error = original
    }
})
