// Sign-in with Microsoft Entra External ID: the openid-client wrapper and
// reading the teacher from the verified ID token (services/entraAuth.js), and
// the login, callback and logout handlers (routes/entraAuth.js), with Entra
// itself replaced by fakes.
import './placeholderEnv.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import jwt from 'jsonwebtoken'
import { EntraClaimError, makeEntraClient, teacherClaims } from '../src/services/entraAuth.js'
import { SIGNIN_COOKIE, SIGNIN_RESULT_COOKIE, makeEntraAuthRoutes, takeSigninResult } from '../src/routes/entraAuth.js'
import { SESSION_COOKIE, signSession } from '../src/services/session.js'

const ISSUER = 'https://365ffb27-14cf-4221-aa1a-8b77dee0860a.ciamlogin.com/365ffb27-14cf-4221-aa1a-8b77dee0860a/v2.0'
const OID = '0b6f2c1e-3a4d-4e5f-8a9b-0c1d2e3f4a5b'
const claims = extra => ({ iss: ISSUER, oid: OID, email: 'Teacher@School.org', name: 'Ms Teacher', ...extra })

// ── Talking to Entra (openid-client) ────────────────────────────────────────
function fakeOidc({ discoveryFails = 0 } = {}) {
    const calls = { discovery: 0, authorize: [], grant: [], endSession: [] }
    const oidc = {
        discovery: async (server, clientId, secret) => {
            calls.discovery++
            if (calls.discovery <= discoveryFails) throw new Error('network down')
            return { server: server.href, clientId, secret }
        },
        randomState: () => 'state-1',
        randomNonce: () => 'nonce-1',
        randomPKCECodeVerifier: () => 'verifier-1',
        calculatePKCECodeChallenge: async verifier => `challenge-of-${verifier}`,
        buildAuthorizationUrl: (config, parameters) => {
            calls.authorize.push(parameters)
            return new URL(`https://entra.example/authorize?${new URLSearchParams(parameters)}`)
        },
        authorizationCodeGrant: async (config, currentUrl, checks) => {
            calls.grant.push({ currentUrl: currentUrl.href, checks })
            return { claims: () => claims() }
        },
        buildEndSessionUrl: (config, parameters) => {
            calls.endSession.push(parameters)
            return new URL(`https://entra.example/logout?${new URLSearchParams(parameters)}`)
        },
    }
    return { oidc, calls }
}

const clientWith = oidc => makeEntraClient({
    issuer: ISSUER, clientId: 'client-1', clientSecret: 'secret-1',
    redirectUri: 'http://localhost:5173/api/auth/callback', postLogoutRedirectUri: 'http://localhost:5173/', oidc,
})

test('sign-in asks Entra for a code with PKCE, a state and a nonce, back to the registered address', async () => {
    const { oidc, calls } = fakeOidc()
    const { url, check } = await clientWith(oidc).start({ signup: false })
    assert.deepEqual(check, { state: 'state-1', nonce: 'nonce-1', codeVerifier: 'verifier-1' })
    assert.deepEqual(calls.authorize[0], {
        redirect_uri: 'http://localhost:5173/api/auth/callback', scope: 'openid profile email',
        code_challenge: 'challenge-of-verifier-1', code_challenge_method: 'S256', state: 'state-1', nonce: 'nonce-1',
    })
    assert.ok(url.startsWith('https://entra.example/authorize?'))
})

test('"Create an account" adds prompt=create, which opens Entra on its sign-up page', async () => {
    const { oidc, calls } = fakeOidc()
    await clientWith(oidc).start({ signup: true })
    assert.equal(calls.authorize[0].prompt, 'create')
})

test('an ordinary sign-in sends no prompt, so Entra can remember the teacher', async () => {
    const { oidc, calls } = fakeOidc()
    await clientWith(oidc).start({})
    assert.equal(calls.authorize[0].prompt, undefined)
})

test('finishing sign-in checks the state, nonce and PKCE verifier and returns the ID token claims', async () => {
    const { oidc, calls } = fakeOidc()
    const result = await clientWith(oidc).complete(new URL('http://localhost:5173/api/auth/callback?code=c&state=state-1'),
        { state: 'state-1', nonce: 'nonce-1', codeVerifier: 'verifier-1' })
    assert.deepEqual(calls.grant[0].checks,
        { pkceCodeVerifier: 'verifier-1', expectedState: 'state-1', expectedNonce: 'nonce-1', idTokenExpected: true })
    assert.equal(result.oid, OID)
})

test("Entra's settings are fetched once, and fetched again after a failure", async () => {
    const { oidc, calls } = fakeOidc({ discoveryFails: 1 })
    const client = clientWith(oidc)
    await assert.rejects(client.start({ signup: false }), /network down/)
    await client.start({ signup: false })
    await client.start({ signup: false })
    assert.equal(calls.discovery, 2)
})

test('signing out at Entra returns the teacher to the app', async () => {
    const { oidc, calls } = fakeOidc()
    const url = await clientWith(oidc).endSessionUrl()
    assert.deepEqual(calls.endSession[0], { post_logout_redirect_uri: 'http://localhost:5173/' })
    assert.ok(url.startsWith('https://entra.example/logout?'))
})

// ── Reading the teacher from the token ──────────────────────────────────────
test('the teacher is their Entra id, verified email (lower-cased) and name', () => {
    assert.deepEqual(teacherClaims(claims(), ISSUER), { oid: OID, email: 'teacher@school.org', name: 'Ms Teacher' })
})

test('without an email claim, a sign-in name that is an email is used', () => {
    const fromUsername = claims({ email: undefined, preferred_username: 'teacher@school.org' })
    assert.equal(teacherClaims(fromUsername, ISSUER).email, 'teacher@school.org')
})

test('no usable email, a malformed id, or a federated sign-in is refused, naming only the reason', () => {
    const refused = (extra, reason) => assert.throws(() => teacherClaims(claims(extra), ISSUER),
        err => err instanceof EntraClaimError && err.reason === reason)
    refused({ email: undefined }, 'email_missing')
    refused({ email: 'not-an-email' }, 'email_missing')
    // The directory's own user name, not the teacher's email.
    refused({ email: undefined, preferred_username: 'cpim_1a2b@klassio.onmicrosoft.com' }, 'email_missing')
    refused({ oid: 'nope' }, 'oid_missing')
    // Only local Entra accounts verify the email at sign-up; an email from
    // another identity provider isn't trusted to link an existing teacher.
    refused({ idp: 'google.com' }, 'federated_signin')
})

test('a local account whose idp is the tenant itself is accepted', () => {
    assert.equal(teacherClaims(claims({ idp: ISSUER }), ISSUER).oid, OID)
})

test('names are cleaned, trimmed and capped; a missing name is "Teacher", never the email', () => {
    // Emails are stored only as a peppered hash, so one is never kept as a name.
    assert.equal(teacherClaims(claims({ name: undefined }), ISSUER).name, 'Teacher')
    assert.equal(teacherClaims(claims({ name: '<b></b>' }), ISSUER).name, 'Teacher')
    assert.equal(teacherClaims(claims({ name: '<img src=x>Ms  Teacher' }), ISSUER).name, 'Ms Teacher')
    assert.equal(teacherClaims(claims({ name: `  ${'x'.repeat(150)}  ` }), ISSUER).name.length, 100)
})

// ── The handlers ────────────────────────────────────────────────────────────
function fakeClient({ signIn = async () => claims(), startFails = false, endSessionFails = false } = {}) {
    const calls = { started: [], completed: [] }
    return {
        calls,
        client: {
            issuer: ISSUER,
            start: async ({ signup }) => {
                calls.started.push({ signup })
                if (startFails) throw new Error('discovery failed')
                return { url: `https://entra.example/authorize?signup=${signup}`, check: { state: 's1', nonce: 'n1', codeVerifier: 'v1' } }
            },
            complete: async (currentUrl, check) => { calls.completed.push({ currentUrl: String(currentUrl), check }); return signIn() },
            endSessionUrl: async () => {
                if (endSessionFails) throw new Error('discovery failed')
                return 'https://entra.example/logout?post_logout_redirect_uri=http%3A%2F%2Flocalhost%3A5173%2F'
            },
        },
    }
}

function routes({ client, resolve = async () => ({ teacher: { id: 7, name: 'Ms Teacher' }, outcome: 'existing' }) } = {}) {
    const resolved = []
    return {
        resolved,
        handlers: makeEntraAuthRoutes({
            client,
            resolveEntraTeacher: async input => { resolved.push(input); return resolve(input) },
            hashEmail: email => `hash:${email}`,
            redirectUri: 'http://localhost:5173/api/auth/callback',
        }),
    }
}

function fakeRes() {
    return {
        cookies: {}, cleared: [], redirectedTo: null, body: null,
        cookie(name, value, options) { this.cookies[name] = { value, options }; return this },
        clearCookie(name) { this.cleared.push(name); return this },
        redirect(status, to) { this.redirectedTo = to ?? status; return this },
        json(body) { this.body = body; return this },
    }
}

const signinCookie = check => jwt.sign({ purpose: 'signin', ...check }, process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '10m' })
const validCookies = () => ({ [SIGNIN_COOKIE]: signinCookie({ state: 's1', nonce: 'n1', codeVerifier: 'v1' }) })
const callbackReq = (cookies = validCookies(), query = { code: 'c1', state: 's1' }) => ({
    query, cookies, originalUrl: `/auth/callback?${new URLSearchParams(query)}`,
})

// The handlers log why a sign-in failed; keep the test output clean.
async function quietly(run) {
    const original = console.error
    console.error = () => {}
    try { return await run() } finally { console.error = original }
}

test('login sends the teacher to Entra and keeps the checks in a short-lived signed cookie', async () => {
    const { client, calls } = fakeClient()
    const res = fakeRes()
    await routes({ client }).handlers.login({ query: {} }, res)
    assert.equal(res.redirectedTo, 'https://entra.example/authorize?signup=false')
    const cookie = res.cookies[SIGNIN_COOKIE]
    assert.deepEqual([cookie.options.httpOnly, cookie.options.secure, cookie.options.sameSite], [true, true, 'lax'])
    assert.ok(cookie.options.maxAge <= 10 * 60 * 1000)
    const check = jwt.verify(cookie.value, process.env.JWT_SECRET)
    assert.deepEqual([check.purpose, check.state, check.nonce, check.codeVerifier], ['signin', 's1', 'n1', 'v1'])
    assert.ok(check.exp - check.iat <= 10 * 60)
    assert.deepEqual(calls.started, [{ signup: false }])
})

test('"Create an account" asks Entra for its sign-up page', async () => {
    const { client, calls } = fakeClient()
    await routes({ client }).handlers.login({ query: { signup: '1' } }, fakeRes())
    assert.deepEqual(calls.started, [{ signup: true }])
})

test('if Entra cannot be reached, login goes back to the login page saying so', async () => {
    const { client } = fakeClient({ startFails: true })
    const res = fakeRes()
    await quietly(() => routes({ client }).handlers.login({ query: {} }, res))
    assert.equal(res.redirectedTo, '/login?signin=unavailable')
    assert.equal(res.cookies[SIGNIN_COOKIE], undefined)
})

test('the callback checks the sign-in, finds the teacher and starts the session', async () => {
    const { client, calls } = fakeClient()
    const { handlers, resolved } = routes({ client })
    const res = fakeRes()
    await handlers.callback(callbackReq(), res)
    // The address Entra sent the browser to (behind /api), which is the
    // redirect_uri the token request must repeat.
    assert.equal(calls.completed[0].currentUrl, 'http://localhost:5173/api/auth/callback?code=c1&state=s1')
    assert.deepEqual(calls.completed[0].check, { state: 's1', nonce: 'n1', codeVerifier: 'v1' })
    assert.deepEqual(resolved, [{ oid: OID, emailHash: 'hash:teacher@school.org', name: 'Ms Teacher' }])
    const session = jwt.verify(res.cookies[SESSION_COOKIE].value, process.env.JWT_SECRET)
    assert.deepEqual([session.id, session.name, session.method], [7, 'Ms Teacher', 'entra'])
    assert.ok(res.cleared.includes(SIGNIN_COOKIE), 'the sign-in cookie is used once')
    assert.equal(res.redirectedTo, '/')
})

test('a callback without its sign-in cookie, with a forged one, or with a session cookie in its place is refused before asking Entra', async () => {
    const forged = { [SIGNIN_COOKIE]: jwt.sign({ purpose: 'signin', state: 's1', nonce: 'n1', codeVerifier: 'v1' }, 'other-secret') }
    const session = { [SIGNIN_COOKIE]: signSession({ id: 7, name: 'A', method: 'entra' }) }
    for (const cookies of [{}, forged, session]) {
        const { client, calls } = fakeClient()
        const res = fakeRes()
        await quietly(() => routes({ client }).handlers.callback(callbackReq(cookies), res))
        assert.equal(res.redirectedTo, '/login?signin=failed')
        assert.equal(calls.completed.length, 0)
        assert.equal(res.cookies[SESSION_COOKIE], undefined)
        // Not this browser's sign-in, so its Entra session is left alone: a
        // link from another site can't sign anyone out of Entra.
        assert.equal(res.cookies[SIGNIN_RESULT_COOKIE], undefined)
    }
})

test('a sign-in the teacher cancelled at Entra goes back to the login page saying so', async () => {
    const { client, calls } = fakeClient()
    const res = fakeRes()
    await routes({ client }).handlers.callback(callbackReq(validCookies(), { error: 'access_denied' }), res)
    assert.equal(res.redirectedTo, '/login?signin=cancelled')
    assert.equal(calls.completed.length, 0)
})

const ENTRA_SIGN_OUT = 'https://entra.example/logout?post_logout_redirect_uri=http%3A%2F%2Flocalhost%3A5173%2F'

// Entra finished its part, so the teacher is signed in there. Left like that,
// the next attempt (even "Create account") would get the same account back
// at once and the same refusal, so the refusal ends the Entra session too.
// Entra's sign-out returns to a fixed address; the reason waits in a cookie.
test('a sign-in Entra completed but Klassio refused never starts a session and also signs out at Entra', async () => {
    const cases = [
        [{ signIn: async () => { throw new Error('unexpected ID Token "nonce" claim value') } }, undefined, 'failed'],
        [{ signIn: async () => claims({ email: undefined }) }, undefined, 'failed'],
        [{}, async () => { throw new Error('connection lost') }, 'failed'],
        [{}, async () => ({ conflict: true }), 'conflict'],
    ]
    for (const [clientOptions, resolve, reason] of cases) {
        const { client } = fakeClient(clientOptions)
        const res = fakeRes()
        await quietly(() => routes({ client, resolve }).handlers.callback(callbackReq(), res))
        assert.equal(res.redirectedTo, ENTRA_SIGN_OUT, reason)
        assert.equal(res.cookies[SESSION_COOKIE], undefined)
        const result = res.cookies[SIGNIN_RESULT_COOKIE]
        assert.equal(result.value, reason)
        assert.deepEqual([result.options.httpOnly, result.options.secure, result.options.sameSite], [true, true, 'lax'])
        assert.ok(result.options.maxAge <= 5 * 60 * 1000)
    }
})

test("if Entra's sign-out address can't be built, a refused sign-in goes straight back to the login page", async () => {
    const { client } = fakeClient({ endSessionFails: true })
    const res = fakeRes()
    await quietly(() => routes({ client, resolve: async () => ({ conflict: true }) }).handlers.callback(callbackReq(), res))
    assert.equal(res.redirectedTo, '/login?signin=conflict')
    assert.equal(res.cookies[SIGNIN_RESULT_COOKIE], undefined)
})

test('the login page reads the reason once, and only a known one', () => {
    const read = cookies => {
        const res = fakeRes()
        return { reason: takeSigninResult({ cookies }, res), cleared: res.cleared }
    }
    assert.deepEqual(read({ [SIGNIN_RESULT_COOKIE]: 'conflict' }), { reason: 'conflict', cleared: [SIGNIN_RESULT_COOKIE] })
    assert.deepEqual(read({ [SIGNIN_RESULT_COOKIE]: '<script>' }), { reason: null, cleared: [SIGNIN_RESULT_COOKIE] })
    assert.deepEqual(read({}), { reason: null, cleared: [] })
})

test('signing out of an Entra session clears it here and returns where to end it at Entra', async () => {
    const { client } = fakeClient()
    const res = fakeRes()
    const cookie = jwt.sign({ id: 7, name: 'A', method: 'entra', authTime: 1 }, process.env.JWT_SECRET,
        { algorithm: 'HS256', expiresIn: -10 })
    await routes({ client }).handlers.logout({ cookies: { [SESSION_COOKIE]: cookie } }, res)
    assert.ok(res.cleared.includes(SESSION_COOKIE))
    assert.deepEqual(res.body, {
        ok: true, signOutUrl: 'https://entra.example/logout?post_logout_redirect_uri=http%3A%2F%2Flocalhost%3A5173%2F',
    })
})

test('signing out of a password session, or with no session, only clears it here', async () => {
    for (const cookies of [{ [SESSION_COOKIE]: signSession({ id: 7, name: 'A', method: 'password' }) }, {}]) {
        const { client } = fakeClient()
        const res = fakeRes()
        await routes({ client }).handlers.logout({ cookies }, res)
        assert.ok(res.cleared.includes(SESSION_COOKIE))
        assert.deepEqual(res.body, { ok: true })
    }
})

test('if Entra cannot be reached at sign-out, the session here is still cleared', async () => {
    const { client } = fakeClient({ endSessionFails: true })
    const res = fakeRes()
    await quietly(() => routes({ client }).handlers.logout(
        { cookies: { [SESSION_COOKIE]: signSession({ id: 7, name: 'A', method: 'entra' }) } }, res))
    assert.ok(res.cleared.includes(SESSION_COOKIE))
    assert.deepEqual(res.body, { ok: true })
})
