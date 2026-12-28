// services/session.js: the app's own session cookie (a JWT signed with
// JWT_SECRET), now with the time the teacher signed in and a hard maximum.
import './placeholderEnv.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import jwt from 'jsonwebtoken'
import {
    SESSION_COOKIE, SESSION_MAX_SECONDS, issueSession, renewableSession, sessionMethod, signSession, verifiedSession,
} from '../src/services/session.js'

const secret = process.env.JWT_SECRET
const now = 1_900_000_000

test('a session carries the teacher, how they signed in, and when', () => {
    const decoded = jwt.verify(signSession({ id: 7, name: 'A', method: 'entra' }, now - 60), secret)
    assert.deepEqual([decoded.id, decoded.name, decoded.method, decoded.authTime], [7, 'A', 'entra', now - 60])
})

test('the cookie is httpOnly, secure, same-site lax, for the whole site', () => {
    const set = []
    issueSession({ cookie: (...args) => set.push(args) }, { id: 7, name: 'A', method: 'password' }, now)
    assert.equal(set[0][0], SESSION_COOKIE)
    assert.deepEqual([set[0][2].httpOnly, set[0][2].secure, set[0][2].sameSite, set[0][2].path], [true, true, 'lax', '/'])
})

test('an unexpired session is accepted as it is; an expired one is not', () => {
    const fresh = signSession({ id: 7, name: 'A', method: 'entra' })
    assert.equal(verifiedSession(fresh).id, 7)
    const expired = jwt.sign({ id: 7, name: 'A', method: 'entra', authTime: now - 7200 }, secret,
        { algorithm: 'HS256', expiresIn: -10 })
    assert.equal(verifiedSession(expired), null)
})

test('a session can be renewed within 12 hours of signing in, never after', () => {
    assert.equal(SESSION_MAX_SECONDS, 12 * 60 * 60)
    const withinWindow = jwt.sign({ id: 7, name: 'A', method: 'entra', authTime: now - SESSION_MAX_SECONDS + 60 },
        secret, { algorithm: 'HS256', expiresIn: -10 })
    assert.equal(renewableSession(withinWindow, now).id, 7, 'expired cookie, but inside the window')
    const tooOld = jwt.sign({ id: 7, name: 'A', method: 'entra', authTime: now - SESSION_MAX_SECONDS - 1 },
        secret, { algorithm: 'HS256', expiresIn: -10 })
    assert.equal(renewableSession(tooOld, now), null)
})

test('a session from before this change (no sign-in time) must sign in again', () => {
    const legacy = jwt.sign({ id: 7, name: 'A' }, secret, { algorithm: 'HS256', expiresIn: '1h' })
    assert.equal(renewableSession(legacy, now), null)
})

test('a tampered or differently signed session is refused', () => {
    const forged = jwt.sign({ id: 1, name: 'X', method: 'entra', authTime: now }, 'other-secret', { algorithm: 'HS256' })
    assert.equal(verifiedSession(forged), null)
    assert.equal(renewableSession(forged, now), null)
    // An unsigned token ("alg": "none"), built by hand.
    const part = value => Buffer.from(JSON.stringify(value)).toString('base64url')
    const none = `${part({ alg: 'none', typ: 'JWT' })}.${part({ id: 1, name: 'X', method: 'entra', authTime: now })}.`
    assert.equal(verifiedSession(none), null)
    assert.equal(renewableSession(none, now), null)
})

test('a token that is not a session (no teacher id) is refused, even signed with the same secret', () => {
    const signin = jwt.sign({ purpose: 'signin', state: 's', nonce: 'n', codeVerifier: 'v' }, secret, { algorithm: 'HS256' })
    assert.equal(verifiedSession(signin), null)
    assert.equal(renewableSession(signin, now), null)
})

test('a renewed session never outlives 12 hours from signing in', () => {
    const realNow = Math.floor(Date.now() / 1000)
    const authTime = realNow - SESSION_MAX_SECONDS + 120
    const set = []
    issueSession({ cookie: (...args) => set.push(args) }, { id: 7, name: 'A', method: 'entra' }, authTime)
    const decoded = jwt.verify(set[0][1], secret)
    assert.ok(decoded.exp <= authTime + SESSION_MAX_SECONDS, 'the token ends with the window')
    assert.ok(set[0][2].maxAge <= 120 * 1000, 'and so does the cookie')
})

test('how a session was started can be read after it expires, to sign out of the right place', () => {
    const expired = jwt.sign({ id: 7, name: 'A', method: 'entra', authTime: now - 7200 }, secret,
        { algorithm: 'HS256', expiresIn: -10 })
    assert.equal(sessionMethod(expired), 'entra')
    assert.equal(sessionMethod(jwt.sign({ id: 7, name: 'A', method: 'entra' }, 'other-secret')), null)
    assert.equal(sessionMethod(undefined), null)
})
