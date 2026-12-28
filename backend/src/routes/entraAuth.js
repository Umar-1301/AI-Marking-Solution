// The Entra sign-in handlers, mounted by routes/auth.js when ENTRA_ENABLED:
//   GET  /auth/login     -> Entra's sign-in page (?signup=1: its sign-up page)
//   GET  /auth/callback  -> back from Entra; starts the app's own session
//   POST /auth/logout    -> clears the session; for Entra sessions, returns
//                           Entra's sign-out address for the browser to visit
//
// Between /login and /callback the state, nonce and PKCE verifier live in a
// short-lived signed cookie, so any backend replica can finish the sign-in.
// Every failure ends on /login with a fixed reason; nothing about the
// teacher or the token is put in the address.
//
// A sign-in that Entra completed but Klassio refused also ends the Entra
// session. Otherwise Entra, still signed in, would hand the same account
// straight back on the next attempt (even "Create account") and the same
// refusal would follow. Entra's sign-out returns to a fixed address, so the
// reason waits in a short-lived cookie for the login page
// (GET /auth/methods, takeSigninResult).
import jwt from 'jsonwebtoken'
import config from '../config/index.js'
import { EntraClaimError, teacherClaims } from '../services/entraAuth.js'
import { SESSION_COOKIE, clearSession, issueSession, sessionMethod } from '../services/session.js'

export const SIGNIN_COOKIE = 'klassio_signin'
const SIGNIN_SECONDS = 10 * 60
const SIGNIN_COOKIE_OPTIONS = {
    httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: SIGNIN_SECONDS * 1000,
}

export const SIGNIN_RESULT_COOKIE = 'klassio_signin_result'
const SIGNIN_RESULT_COOKIE_OPTIONS = {
    httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: 5 * 60 * 1000,
}
// The only reasons the login page is ever given (frontend utils/signIn.js).
const SIGNIN_REASONS = new Set(['failed', 'cancelled', 'conflict', 'unavailable'])

// The reason a refused sign-in left for the login page, read once.
export function takeSigninResult(req, res) {
    const value = req.cookies?.[SIGNIN_RESULT_COOKIE]
    if (value === undefined) return null
    res.clearCookie(SIGNIN_RESULT_COOKIE, { path: '/' })
    return SIGNIN_REASONS.has(value) ? value : null
}

function signSignin(check) {
    return jwt.sign({ purpose: 'signin', ...check }, config.JWT_SECRET,
        { algorithm: 'HS256', expiresIn: SIGNIN_SECONDS })
}

// The checks from a correctly signed, unexpired sign-in cookie, or null. A
// session cookie (no purpose) is not a sign-in cookie.
function readSignin(token) {
    if (typeof token !== 'string' || !token) return null
    try {
        const { purpose, state, nonce, codeVerifier } = jwt.verify(token, config.JWT_SECRET, { algorithms: ['HS256'] })
        if (purpose !== 'signin') return null
        if (![state, nonce, codeVerifier].every(value => typeof value === 'string' && value)) return null
        return { state, nonce, codeVerifier }
    } catch {
        return null
    }
}

const backToLogin = (res, reason) => res.redirect(302, `/login?signin=${reason}`)

export function makeEntraAuthRoutes({ client, resolveEntraTeacher, hashEmail, redirectUri }) {
    async function login(req, res) {
        try {
            const { url, check } = await client.start({ signup: req.query?.signup === '1' })
            res.cookie(SIGNIN_COOKIE, signSignin(check), SIGNIN_COOKIE_OPTIONS)
            return res.redirect(302, url)
        } catch (err) {
            console.error(`[entra] could not start sign-in: ${err.message}`)
            return backToLogin(res, 'unavailable')
        }
    }

    // Entra signed the teacher in but Klassio won't: sign out at Entra too,
    // then on to the login page with the reason.
    async function refuse(res, reason) {
        try {
            const signOutUrl = await client.endSessionUrl()
            res.cookie(SIGNIN_RESULT_COOKIE, reason, SIGNIN_RESULT_COOKIE_OPTIONS)
            return res.redirect(302, signOutUrl)
        } catch (err) {
            console.error(`[entra] could not build the sign-out address: ${err.message}`)
            return backToLogin(res, reason)
        }
    }

    async function callback(req, res) {
        const check = readSignin(req.cookies?.[SIGNIN_COOKIE])
        res.clearCookie(SIGNIN_COOKIE, { path: '/' })
        // Without this browser's own sign-in cookie the request isn't a
        // sign-in it started (it may be a link from another site), so the
        // Entra session is left alone.
        if (!check) {
            console.error('[entra] sign-in refused: no valid sign-in cookie')
            return backToLogin(res, 'failed')
        }
        // Entra didn't sign anyone in, so there is nothing to sign out of.
        if (req.query?.error !== undefined) {
            return backToLogin(res, req.query.error === 'access_denied' ? 'cancelled' : 'failed')
        }

        try {
            // The registered address plus the query Entra sent. The backend
            // sees the path without /api, so it isn't rebuilt from the request.
            const callbackUrl = new URL(redirectUri)
            callbackUrl.search = new URL(req.originalUrl, 'http://callback.invalid').search

            const teacher = teacherClaims(await client.complete(callbackUrl, check), client.issuer)
            const result = await resolveEntraTeacher({
                oid: teacher.oid, emailHash: hashEmail(teacher.email), name: teacher.name,
            })
            if (result.conflict) {
                console.error('[entra] sign-in refused: another teacher already has this email')
                return refuse(res, 'conflict')
            }

            issueSession(res, { id: result.teacher.id, name: result.teacher.name, method: 'entra' })
            return res.redirect(302, '/')
        } catch (err) {
            // openid-client's messages and codes name the check that failed,
            // never the token's contents.
            const why = err instanceof EntraClaimError ? err.reason : [err.code, err.error, err.message].filter(Boolean).join(' ')
            console.error(`[entra] sign-in failed: ${why}`)
            return refuse(res, 'failed')
        }
    }

    async function logout(req, res) {
        const method = sessionMethod(req.cookies?.[SESSION_COOKIE])
        clearSession(res)
        if (method !== 'entra') return res.json({ ok: true })
        try {
            return res.json({ ok: true, signOutUrl: await client.endSessionUrl() })
        } catch (err) {
            console.error(`[entra] could not build the sign-out address: ${err.message}`)
            return res.json({ ok: true })
        }
    }

    return { login, callback, logout }
}
