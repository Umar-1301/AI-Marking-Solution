// SQL/connect.js (the same as the backend's db/connect.js): the first database connection is retried, because a paused
// Azure SQL serverless database refuses connections while it resumes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { connectWithRetry } from '../SQL/connect.js'

// A clock that moves only when the retry waits.
function clock() {
    let now = 0
    const waits = []
    return {
        now: () => now,
        sleep: async ms => { waits.push(ms); now += ms },
        waits,
    }
}

const quiet = { log: () => {} }

test('connects at once when the database is up', async () => {
    const time = clock()
    const connected = await connectWithRetry(async () => 'pool', { ...time, ...quiet })
    assert.equal(connected, 'pool')
    assert.deepEqual(time.waits, [])
})

test('keeps trying while the database resumes, then connects', async () => {
    const time = clock()
    let tries = 0
    const connect = async () => {
        tries += 1
        if (tries < 4) throw new Error('Database is not currently available')
        return 'pool'
    }
    assert.equal(await connectWithRetry(connect, { ...time, ...quiet, delayMs: 5000 }), 'pool')
    assert.equal(tries, 4)
    assert.deepEqual(time.waits, [5000, 5000, 5000])
})

test('gives up after the deadline with the last error, so the process can exit and be restarted', async () => {
    const time = clock()
    let tries = 0
    const connect = async () => { tries += 1; throw new Error(`refused ${tries}`) }
    await assert.rejects(connectWithRetry(connect, { ...time, ...quiet, delayMs: 5000, deadlineMs: 20000 }),
        /refused 5/)
    assert.equal(time.now(), 20000)
})

test('each retry is logged with the reason, never silently', async () => {
    const time = clock()
    const lines = []
    let tries = 0
    const connect = async () => { tries += 1; if (tries === 1) throw new Error('resuming'); return 'pool' }
    await connectWithRetry(connect, { ...time, log: line => lines.push(line), delayMs: 5000 })
    assert.deepEqual(lines, ['Database not reachable yet (resuming); retrying in 5s'])
})
