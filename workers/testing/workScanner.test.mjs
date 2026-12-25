// utils/workScanner.js (the same as the backend's services/workScanner.js): a recovery scan that runs on a timer only while
// there is unfinished work, so the database can pause when the app is idle.
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeWorkScanner } from '../utils/workScanner.js'

// Timers the test fires by hand: pending() lists the delays waiting to run.
function fakeTimers() {
    const queue = []
    return {
        timers: {
            setTimeout: (fn, delay) => { const entry = { fn, delay }; queue.push(entry); return { unref() {} } },
        },
        pending: () => queue.map(entry => entry.delay),
        async fire() {
            const entry = queue.shift()
            assert.ok(entry, 'a scan was scheduled')
            await entry.fn()
        },
    }
}

// A scan that reports whatever is next in `answers` (true: work remains).
function scanner(answers, options = {}) {
    const clock = fakeTimers()
    const calls = { scans: 0, errors: [] }
    const next = [...answers]
    const work = makeWorkScanner({
        intervalMs: 15000,
        timers: clock.timers,
        onError: err => calls.errors.push(err.message),
        scan: async () => {
            calls.scans += 1
            if (options.during) await options.during(calls.scans)
            const answer = next.shift()
            if (answer instanceof Error) throw answer
            return answer
        },
    })
    return { work, clock, calls }
}

test('nothing is scanned until it is woken', () => {
    const { clock, calls } = scanner([])
    assert.deepEqual(clock.pending(), [])
    assert.equal(calls.scans, 0)
})

test('woken, it scans at once and keeps scanning every interval while work remains', async () => {
    const { work, clock, calls } = scanner([true, true, false])
    work.wake()
    assert.deepEqual(clock.pending(), [0])
    await clock.fire()
    assert.deepEqual(clock.pending(), [15000])
    await clock.fire()
    assert.deepEqual(clock.pending(), [15000])
    await clock.fire()
    assert.equal(calls.scans, 3)
    assert.deepEqual(clock.pending(), [], 'no work left: no more scans, so the database can pause')
})

test('woken again after it stopped, it starts again', async () => {
    const { work, clock, calls } = scanner([false, true, false])
    work.wake()
    await clock.fire()
    assert.deepEqual(clock.pending(), [])
    work.wake()
    await clock.fire()
    await clock.fire()
    assert.equal(calls.scans, 3)
    assert.deepEqual(clock.pending(), [])
})

test('waking it while a scan is already scheduled does not add another', async () => {
    const { work, clock } = scanner([true, false])
    work.wake()
    work.wake()
    assert.deepEqual(clock.pending(), [0])
    await clock.fire()
    work.wake()
    assert.deepEqual(clock.pending(), [15000])
})

test('work queued while a scan is finishing is not missed: it scans once more', async () => {
    let work
    const setup = scanner([false, false], { during: scans => { if (scans === 1) work.wake() } })
    work = setup.work
    work.wake()
    await setup.clock.fire()
    assert.deepEqual(setup.clock.pending(), [0], 'woken during a scan that found nothing: scan again straight away')
    await setup.clock.fire()
    assert.equal(setup.calls.scans, 2)
    assert.deepEqual(setup.clock.pending(), [])
})

test('a failed scan is reported and scanning carries on: recovery never stops on an error', async () => {
    const { work, clock, calls } = scanner([new Error('SQL unavailable'), false])
    work.wake()
    await clock.fire()
    assert.deepEqual(calls.errors, ['SQL unavailable'])
    assert.deepEqual(clock.pending(), [15000])
    await clock.fire()
    assert.deepEqual(clock.pending(), [])
})
