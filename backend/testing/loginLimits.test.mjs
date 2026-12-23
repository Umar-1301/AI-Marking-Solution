// services/loginLimits.js: sign-in limited by the email (5 in 15 minutes) and
// by the network (30 in 15 minutes), with the counting store passed in.
import './placeholderEnv.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeLoginLimits } from '../src/services/loginLimits.js'
import { LimitError, hashedSubject } from '../src/services/limits.js'

const EMAIL = hashedSubject('email', 'teacher@school.org')
const IP = hashedSubject('ip', '203.0.113.9')

function store(answers = {}) {
    const calls = []
    return {
        calls,
        consume: async (name, subject) => {
            calls.push(['consume', name, subject])
            return answers[name] ?? { allowed: true, eventId: `${name}-event` }
        },
        refund: async (name, subject, eventId) => { calls.push(['refund', name, subject, eventId]) },
        clear: async (name, subject) => { calls.push(['clear', name, subject]) },
    }
}

test('an attempt takes a slot from the email and from the network before the password is checked', async () => {
    const limitDb = store()
    const limits = makeLoginLimits({ limitDb, ipLimitsEnabled: () => true })
    const begun = await limits.begin(' Teacher@School.org', '203.0.113.9')
    assert.equal(begun.blocked, undefined)
    assert.deepEqual(limitDb.calls, [['consume', 'loginEmail', EMAIL], ['consume', 'loginIp', IP]])
})

test('a blocked email is refused without touching the network count', async () => {
    const limitDb = store({ loginEmail: { allowed: false, retryAfterSeconds: 400 } })
    const limits = makeLoginLimits({ limitDb, ipLimitsEnabled: () => true })
    const begun = await limits.begin('teacher@school.org', '203.0.113.9')
    assert.ok(begun.blocked instanceof LimitError)
    assert.equal(begun.blocked.retryAfterSeconds, 400)
    assert.deepEqual(limitDb.calls, [['consume', 'loginEmail', EMAIL]])
})

test('a blocked network is refused and the email gets its slot back, as the attempt never happened', async () => {
    const limitDb = store({ loginIp: { allowed: false, retryAfterSeconds: 90 } })
    const limits = makeLoginLimits({ limitDb, ipLimitsEnabled: () => true })
    const begun = await limits.begin('teacher@school.org', '203.0.113.9')
    assert.ok(begun.blocked instanceof LimitError)
    assert.equal(begun.blocked.limit, 'loginIp')
    assert.deepEqual(limitDb.calls.at(-1), ['refund', 'loginEmail', EMAIL, 'loginEmail-event'])
})

test('a successful sign-in clears the email\'s count and gives the network its slot back', async () => {
    const limitDb = store()
    const limits = makeLoginLimits({ limitDb, ipLimitsEnabled: () => true })
    const { attempt } = await limits.begin('teacher@school.org', '203.0.113.9')
    await limits.succeed(attempt)
    assert.deepEqual(limitDb.calls.slice(2), [
        ['clear', 'loginEmail', EMAIL],
        ['refund', 'loginIp', IP, 'loginIp-event'],
    ])
})

test('a failed sign-in keeps both slots: that is what the limits count', async () => {
    const limitDb = store()
    const limits = makeLoginLimits({ limitDb, ipLimitsEnabled: () => true })
    await limits.begin('teacher@school.org', '203.0.113.9')
    assert.ok(!limitDb.calls.some(([kind]) => kind !== 'consume'))
})

test('while IP limits are off, only the email is counted', async () => {
    const limitDb = store()
    const limits = makeLoginLimits({ limitDb, ipLimitsEnabled: () => false })
    const { attempt } = await limits.begin('teacher@school.org', '203.0.113.9')
    await limits.succeed(attempt)
    assert.deepEqual(limitDb.calls, [['consume', 'loginEmail', EMAIL], ['clear', 'loginEmail', EMAIL]])
})
