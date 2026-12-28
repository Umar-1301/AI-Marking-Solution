// middleware/rateLimit.js: the per-route request limit for the class and
// student routes, with the counting store passed in (no SQL).
import './placeholderEnv.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeRateLimit, sendLimit } from '../src/middleware/rateLimit.js'
import { LimitError, hashedSubject } from '../src/services/limits.js'

function response() {
    return {
        statusCode: 200, headers: {}, body: null,
        set(name, value) { this.headers[name] = value; return this },
        status(code) { this.statusCode = code; return this },
        json(body) { this.body = body; return this },
    }
}

async function run(middleware, req) {
    const res = response()
    let nextArg = 'not called'
    await middleware(req, res, arg => { nextArg = arg })
    return { res, nextArg }
}

test('under the limit the request goes on, counted against the signed-in teacher', async () => {
    const calls = []
    const rateLimit = makeRateLimit({
        consume: async (name, subject) => { calls.push([name, subject]); return { allowed: true, eventId: '1' } },
        ipLimitsEnabled: () => true,
    })
    const { res, nextArg } = await run(rateLimit('classCreate'), { user: { id: 7 } })
    assert.equal(nextArg, undefined)
    assert.equal(res.body, null)
    assert.deepEqual(calls, [['classCreate', 't:7']])
})

test('at the limit it answers 429 with Retry-After and the message, and the route never runs', async () => {
    const rateLimit = makeRateLimit({
        consume: async () => ({ allowed: false, retryAfterSeconds: 125 }),
        ipLimitsEnabled: () => true,
    })
    const { res, nextArg } = await run(rateLimit('classRename'), { user: { id: 7 } })
    assert.equal(nextArg, 'not called')
    assert.equal(res.statusCode, 429)
    assert.equal(res.headers['Retry-After'], '125')
    assert.deepEqual(res.body, {
        error: 'You can rename classes 10 times every 10 minutes. Try again in 3 minutes.',
        retryAfterSeconds: 125,
    })
})

test('an IP limit counts the hashed IP, and is skipped while IP limits are off', async () => {
    const calls = []
    const consume = async (name, subject) => { calls.push([name, subject]); return { allowed: true } }
    const on = makeRateLimit({ consume, ipLimitsEnabled: () => true })
    await run(on('signup'), { ip: '203.0.113.9' })
    assert.deepEqual(calls, [['signup', hashedSubject('ip', '203.0.113.9')]])

    const off = makeRateLimit({ consume, ipLimitsEnabled: () => false })
    const { nextArg } = await run(off('signup'), { ip: '203.0.113.9' })
    assert.equal(nextArg, undefined)
    assert.equal(calls.length, 1, 'nothing counted while off')
})

test('a store failure goes to the error handler rather than letting the request through', async () => {
    const failure = new Error('SQL down')
    const rateLimit = makeRateLimit({ consume: async () => { throw failure }, ipLimitsEnabled: () => true })
    const { res, nextArg } = await run(rateLimit('studentAdd'), { user: { id: 7 } })
    assert.equal(nextArg, failure)
    assert.equal(res.body, null)
})

test('each limiter is named after its limit, so a route can be checked for it', () => {
    const rateLimit = makeRateLimit({ consume: async () => ({ allowed: true }), ipLimitsEnabled: () => true })
    assert.equal(rateLimit('studentDelete').name, 'rateLimit:studentDelete')
})

test('a limit counted by email cannot be used as route middleware, and a made-up name is refused', () => {
    const rateLimit = makeRateLimit({ consume: async () => ({ allowed: true }), ipLimitsEnabled: () => true })
    assert.throws(() => rateLimit('loginEmail'), /loginEmail/)
    assert.throws(() => rateLimit('nope'), /Unknown limit/)
})

test('sendLimit answers any LimitError the same way', () => {
    const res = response()
    sendLimit(res, new LimitError('markingRetry', 30))
    assert.equal(res.statusCode, 429)
    assert.equal(res.headers['Retry-After'], '30')
    assert.deepEqual(res.body, {
        error: 'You can retry marking 30 essays an hour. Try again in a minute.', retryAfterSeconds: 30,
    })
})
