// middleware/errorHandler.js: a reached limit that reaches the error handler
// is still answered as a limit; anything else keeps the generic message.
import './placeholderEnv.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { errorHandler } from '../src/middleware/errorHandler.js'
import { LimitError } from '../src/services/limits.js'

function fakeRes() {
    return {
        statusCode: 200, body: null, headers: {},
        set(name, value) { this.headers[name] = value; return this },
        status(code) { this.statusCode = code; return this },
        json(value) { this.body = value; return this },
    }
}
const req = { get: () => undefined, params: {} }
const quietly = fn => {
    const original = console.error
    console.error = () => {}
    try { return fn() } finally { console.error = original }
}

test('a LimitError is answered 429 with Retry-After and its own message', () => {
    const res = fakeRes()
    quietly(() => errorHandler(new LimitError('markSchemeQueue', 61), req, res, () => {}))
    assert.equal(res.statusCode, 429)
    assert.equal(res.headers['Retry-After'], '61')
    assert.deepEqual(res.body, {
        error: 'You can upload 10 mark schemes an hour. Try again in 2 minutes.', retryAfterSeconds: 61,
    })
})

test('any other error keeps the generic message, whatever it says', () => {
    const res = fakeRes()
    quietly(() => errorHandler(new Error('connection string leaked here'), req, res, () => {}))
    assert.equal(res.statusCode, 500)
    assert.deepEqual(res.body, { error: 'An unexpected error occurred' })
})
