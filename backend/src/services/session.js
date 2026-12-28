// The app's own session: a JWT in an httpOnly cookie, signed with JWT_SECRET.
// However the teacher signed in (Entra, or a password while that is still
// switched on), the backend issues this cookie and every route checks only
// this. Entra's own tokens are checked once at sign-in and never kept.
//
// A session lasts an hour and can be renewed ("Stay logged in"), but never
// past 12 hours from signing in: authTime is fixed at sign-in and carried
// into every renewal, so a stolen cookie can't be kept alive for ever.
import jwt from 'jsonwebtoken'
import config from '../config/index.js'

// The old name is kept so sessions keep working through the switch.
export const SESSION_COOKIE = 'aimira_token'
export const SESSION_MAX_SECONDS = 12 * 60 * 60
const SESSION_SECONDS = 60 * 60
const ALGORITHMS = ['HS256']
// Renewal tolerates this much clock difference between backend replicas.
const CLOCK_SKEW_SECONDS = 60

// httpOnly keeps the cookie away from JavaScript. secure needs HTTPS, but
// browsers treat http://localhost as secure, so local dev works too. lax
// sends it on top-level navigations (including the return from Entra) but
// not on cross-site requests from other pages.
const COOKIE_OPTIONS = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' }

const nowSeconds = () => Math.floor(Date.now() / 1000)

function expiry(authTime, now) {
    return Math.min(now + SESSION_SECONDS, authTime + SESSION_MAX_SECONDS)
}

export function signSession({ id, name, method }, authTime = nowSeconds()) {
    return jwt.sign({ id, name, method, authTime, exp: expiry(authTime, nowSeconds()) },
        config.JWT_SECRET, { algorithm: 'HS256' })
}

// Sets the session cookie. Returns the user the frontend keeps.
export function issueSession(res, { id, name, method }, authTime = nowSeconds()) {
    const now = nowSeconds()
    const maxAge = Math.max(0, expiry(authTime, now) - now) * 1000
    res.cookie(SESSION_COOKIE, signSession({ id, name, method }, authTime), { ...COOKIE_OPTIONS, maxAge })
    return { id, name }
}

export function clearSession(res) {
    res.clearCookie(SESSION_COOKIE, { path: '/' })
}

// Only a token with a teacher id is a session: other tokens signed with the
// same secret (the Entra sign-in cookie) are refused.
function asSession(decoded) {
    if (!decoded || !Number.isInteger(decoded.id) || typeof decoded.name !== 'string') return null
    return decoded
}

function decode(token, options) {
    if (typeof token !== 'string' || !token) return null
    try {
        return asSession(jwt.verify(token, config.JWT_SECRET, { algorithms: ALGORITHMS, ...options }))
    } catch {
        return null
    }
}

// The session as it is: correctly signed and not expired.
export function verifiedSession(token) {
    return decode(token)
}

// A session that may have expired but can be renewed: correctly signed, with
// a sign-in time no more than 12 hours ago. Sessions from before authTime
// existed must sign in again.
export function renewableSession(token, now = nowSeconds()) {
    const session = decode(token, { ignoreExpiration: true })
    if (!session || !Number.isInteger(session.authTime)) return null
    if (session.authTime > now + CLOCK_SKEW_SECONDS) return null
    if (now - session.authTime > SESSION_MAX_SECONDS) return null
    if (session.method !== 'entra' && session.method !== 'password') return null
    return session
}

// How a correctly signed session was started, even if it has expired, so
// signing out can also end the Entra session.
export function sessionMethod(token) {
    return decode(token, { ignoreExpiration: true })?.method ?? null
}
