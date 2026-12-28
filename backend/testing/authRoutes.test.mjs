// routes/auth.js with Entra switched on (Entra itself is never contacted:
// its settings are fetched only when a teacher starts signing in).
import './placeholderEnv.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import jwt from 'jsonwebtoken'

Object.assign(process.env, {
    ENTRA_ENABLED: 'true',
    ENTRA_TENANT_ID: '365ffb27-14cf-4221-aa1a-8b77dee0860a',
    ENTRA_CLIENT_ID: '4f9010c0-f8ab-4dbf-9273-b8095c83add2',
    ENTRA_CLIENT_SECRET: 'placeholder',
})

// db/index.js starts connecting its pool on import; nothing here queries it.
const { pool, poolConnect } = await import('../src/db/index.js')
poolConnect.catch(() => {})
test.after(() => pool.close().catch(() => {}))

const { default: config } = await import('../src/config/index.js')
const { default: router } = await import('../src/routes/auth.js')
const { SESSION_COOKIE, SESSION_MAX_SECONDS, signSession } = await import('../src/services/session.js')
const { SIGNIN_RESULT_COOKIE } = await import('../src/routes/entraAuth.js')

const served = (method, path) => router.stack.some(layer =>
    layer.route?.path === path && layer.route.methods[method] === true)

// Runs one request through the router and resolves with what it sent.
function request(method, url, { cookies = {}, body = {} } = {}) {
    return new Promise((resolve, reject) => {
        const res = {
            statusCode: 200, cookies: {}, cleared: [], headers: {},
            status(code) { this.statusCode = code; return this },
            set(name, value) { this.headers[name.toLowerCase()] = value; return this },
            cookie(name, value, options) { this.cookies[name] = { value, options }; return this },
            clearCookie(name) { this.cleared.push(name); return this },
            json(data) { this.body = data; resolve(this); return this },
            redirect(status, to) { this.redirectedTo = to ?? status; resolve(this); return this },
        }
        const req = { method, url, originalUrl: `/auth${url}`, headers: {}, cookies, body, query: {}, get: () => undefined, ip: '127.0.0.1' }
        router(req, res, err => (err ? reject(err) : resolve({ ...res, unmatched: true })))
    })
}

const now = () => Math.floor(Date.now() / 1000)

test('the Entra sign-in routes are served alongside the password ones', () => {
    assert.equal(served('get', '/login'), true)
    assert.equal(served('get', '/callback'), true)
    assert.equal(served('post', '/login'), true)
    assert.equal(served('post', '/logout'), true)
})

test('the login and sign-up pages can ask which ways in are on', async () => {
    const res = await request('GET', '/methods')
    assert.deepEqual(res.body, { entra: true, password: true, passwordSignup: false, signinResult: null })
})

test('after a refused sign-in and the sign-out at Entra, the login page is told why, once', async () => {
    const res = await request('GET', '/methods', { cookies: { [SIGNIN_RESULT_COOKIE]: 'conflict' } })
    assert.equal(res.body.signinResult, 'conflict')
    assert.ok(res.cleared.includes(SIGNIN_RESULT_COOKIE))
})

// The password sign-up never checks that the person owns the email, so while
// Entra is on, new accounts only come through Entra. An account made with
// someone else's email would otherwise block their Entra sign-in.
test('with Entra on, password sign-up answers 404 while password sign-in stays', async () => {
    assert.equal((await request('POST', '/signup')).statusCode, 404)
    // An empty body reaches the sign-in's own checks: the route is there.
    assert.equal((await request('POST', '/login')).statusCode, 400)
})

test('with Entra off, password sign-up is open as before', async t => {
    const entra = config.ENTRA
    config.ENTRA = null
    t.after(() => { config.ENTRA = entra })
    assert.equal((await request('GET', '/methods')).body.passwordSignup, true)
    assert.equal((await request('POST', '/signup')).statusCode, 400)
})

test('with the password sign-in switched off, its routes answer 404 and the login page is told', async t => {
    config.PASSWORD_LOGIN_ENABLED = false
    t.after(() => { config.PASSWORD_LOGIN_ENABLED = true })
    for (const path of ['/login', '/signup']) {
        const res = await request('POST', path, { body: { email: 'a@b.co', password: 'x' } })
        assert.equal(res.statusCode, 404, path)
    }
    assert.deepEqual((await request('GET', '/methods')).body,
        { entra: true, password: false, passwordSignup: false, signinResult: null })
})

test('the current session can be read, so a teacher back from Entra is signed in on the page', async () => {
    const signedIn = await request('GET', '/session', { cookies: { [SESSION_COOKIE]: signSession({ id: 7, name: 'A', method: 'entra' }) } })
    assert.deepEqual(signedIn.body, { user: { id: 7, name: 'A' } })
    assert.equal(signedIn.headers['cache-control'], 'no-store')
    const none = await request('GET', '/session')
    assert.equal(none.statusCode, 401)
    const expired = jwt.sign({ id: 7, name: 'A', method: 'entra', authTime: now() - 7200 }, process.env.JWT_SECRET,
        { algorithm: 'HS256', expiresIn: -10 })
    assert.equal((await request('GET', '/session', { cookies: { [SESSION_COOKIE]: expired } })).statusCode, 401)
})

test('renewing keeps the sign-in time and method; after 12 hours it is refused', async () => {
    const authTime = now() - 3 * 3600
    const expired = jwt.sign({ id: 7, name: 'A', method: 'entra', authTime }, process.env.JWT_SECRET,
        { algorithm: 'HS256', expiresIn: -10 })
    const renewed = await request('POST', '/refresh', { cookies: { [SESSION_COOKIE]: expired } })
    assert.deepEqual(renewed.body, { user: { id: 7, name: 'A' } })
    const fresh = jwt.verify(renewed.cookies[SESSION_COOKIE].value, process.env.JWT_SECRET)
    assert.deepEqual([fresh.authTime, fresh.method], [authTime, 'entra'])

    const tooOld = jwt.sign({ id: 7, name: 'A', method: 'entra', authTime: now() - SESSION_MAX_SECONDS - 60 },
        process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: -10 })
    const refused = await request('POST', '/refresh', { cookies: { [SESSION_COOKIE]: tooOld } })
    assert.equal(refused.statusCode, 401)
    assert.equal(refused.cookies[SESSION_COOKIE], undefined)
})

test('a session from before this change (no sign-in time) cannot be renewed', async () => {
    const legacy = jwt.sign({ id: 7, name: 'A' }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: -10 })
    assert.equal((await request('POST', '/refresh', { cookies: { [SESSION_COOKIE]: legacy } })).statusCode, 401)
})

test('signing out of a password session clears it and sends nobody to Entra', async () => {
    const res = await request('POST', '/logout', { cookies: { [SESSION_COOKIE]: signSession({ id: 7, name: 'A', method: 'password' }) } })
    assert.ok(res.cleared.includes(SESSION_COOKIE))
    assert.deepEqual(res.body, { ok: true })
})
