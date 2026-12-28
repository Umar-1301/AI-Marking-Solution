import express from 'express'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import { findByEmail, createUser, verifyPassword, hashEmail } from '../data/users.js'
import { sanitiseString, MAX_STRING_LENGTH } from '../middleware/inputSecurity.js'
import config from '../config/index.js'
import { limitDb, teacherDb } from '../db/index.js'
import { sendLimit } from '../middleware/rateLimit.js'
import { LimitError, hashedSubject } from '../services/limits.js'
import { makeLoginLimits } from '../services/loginLimits.js'
import { makeEntraClient } from '../services/entraAuth.js'
import { SESSION_COOKIE, clearSession, issueSession, renewableSession, verifiedSession } from '../services/session.js'
import { makeEntraAuthRoutes, takeSigninResult } from './entraAuth.js'

const router = express.Router()

// The session cookie itself is built in services/session.js, the same way
// whichever way the teacher signed in.

// ─── Entra sign-in (ENTRA_ENABLED) ──────────────────────────────────────────
// Nothing is fetched from Entra until a teacher starts signing in.
const entra = config.ENTRA && makeEntraAuthRoutes({
    client: makeEntraClient({
        issuer: config.ENTRA.ISSUER,
        clientId: config.ENTRA.CLIENT_ID,
        clientSecret: config.ENTRA.CLIENT_SECRET,
        redirectUri: config.ENTRA.REDIRECT_URI,
        postLogoutRedirectUri: config.ENTRA.POST_LOGOUT_REDIRECT_URI,
    }),
    resolveEntraTeacher: teacherDb.resolveEntraTeacher,
    hashEmail,
    redirectUri: config.ENTRA.REDIRECT_URI,
})

// ─── Password sign-in and sign-up (PASSWORD_LOGIN_ENABLED) ──────────────────
// Read per request, so the routes answer 404 as soon as it is switched off.
// Sign-up is also closed whenever Entra is on: it never checks that the
// person owns the email they give, so with both open someone could sign up
// with a teacher's email first and block that teacher's Entra sign-in. New
// accounts then only come through Entra, which checks the email with a code.
const passwordSignupOpen = () => config.PASSWORD_LOGIN_ENABLED && !config.ENTRA

function passwordLoginOn(_req, res, next) {
    if (config.PASSWORD_LOGIN_ENABLED) return next()
    return res.status(404).json({ error: 'Not found' })
}

function passwordSignupOn(_req, res, next) {
    if (passwordSignupOpen()) return next()
    return res.status(404).json({ error: 'Not found' })
}

// Sign-in pages and session reads must never be cached.
function noStore(_req, res, next) {
    res.set('Cache-Control', 'no-store')
    next()
}

// ─── Sign-up and sign-in limits (config/limits.js) ──────────────────────────
// Counted in SQL, so they hold across backend replicas and restarts. Sign-in
// is limited by the email (5 failed attempts in 15 minutes) and, with IP
// limits on, by the network (30 in 15 minutes); sign-up by the network (20 an
// hour). See config/index.js IP_LIMITS_ENABLED for why the network limits can
// be off.
const ipLimitsEnabled = () => config.IP_LIMITS_ENABLED
const loginLimits = makeLoginLimits({ limitDb, ipLimitsEnabled })

// Load blacklist once at startup into a Set for O(1) lookups
const __dirname = dirname(fileURLToPath(import.meta.url))
const blacklist = new Set(
    readFileSync(join(__dirname, '../data/10k-most-common.txt'), 'utf-8')
        .split('\n')
        .map(p => p.trim().toLowerCase())
        .filter(Boolean)
)

// RFC 5321-compliant email format check (max 254 chars, no leading/trailing/consecutive dots)
const EMAIL_REGEX = /^[a-zA-Z0-9_%+\-]+(\.[a-zA-Z0-9_%+\-]+)*@[a-zA-Z0-9\-]+(\.[a-zA-Z0-9\-]+)*\.[a-zA-Z]{2,}$/

function isValidEmail(email) {
    return email.length <= 254 && EMAIL_REGEX.test(email)
}

// GET /auth/methods — which ways in the login and sign-up pages should offer,
// and why the last Entra sign-in was refused, if it was (read once).
router.get('/methods', noStore, (req, res) => {
    res.json({
        entra: Boolean(config.ENTRA),
        password: config.PASSWORD_LOGIN_ENABLED,
        passwordSignup: passwordSignupOpen(),
        signinResult: takeSigninResult(req, res),
    })
})

// GET /auth/session — the signed-in teacher, from the session cookie. The
// page uses it on load: after the return from Entra, and to replace a
// teacher it remembers from an earlier visit with the one actually signed in.
router.get('/session', noStore, (req, res) => {
    const session = verifiedSession(req.cookies?.[SESSION_COOKIE])
    if (!session) return res.status(401).json({ error: 'Not signed in' })
    res.json({ user: { id: session.id, name: session.name } })
})

if (entra) {
    // GET /auth/login — to Entra's sign-in page (?signup=1: its sign-up page).
    router.get('/login', noStore, entra.login)
    // GET /auth/callback — back from Entra.
    router.get('/callback', noStore, entra.callback)
}

// POST /auth/signup
router.post('/signup', passwordSignupOn, async (req, res, next) => {
    try {
        const { name: rawName, email, password, confirmPassword } = req.body

        if (!rawName?.trim() || !email?.trim() || !password) {
            return res.status(400).json({ error: 'Name, email and password are required' })
        }

        const name = sanitiseString(rawName)
        if (!name) {
            return res.status(400).json({ error: 'Name, email and password are required' })
        }
        if (name.length > MAX_STRING_LENGTH) {
            return res.status(400).json({ error: `Name must not exceed ${MAX_STRING_LENGTH} characters` })
        }
        if (!isValidEmail(email.trim())) {
            return res.status(400).json({ error: 'Please enter a valid email address' })
        }
        if (password !== confirmPassword) {
            return res.status(400).json({ error: 'Passwords do not match' })
        }
        if (password.length < 10) {
            return res.status(400).json({ error: 'Password must be at least 10 characters' })
        }
        if (Buffer.byteLength(password, 'utf8') > 72) {
            return res.status(400).json({ error: 'Password must not exceed 72 characters' })
        }
        if (!/[0-9]/.test(password)) {
            return res.status(400).json({ error: 'Password must contain at least one number' })
        }
        if ((password.match(/[^a-zA-Z0-9]/g) || []).length < 2) {
            return res.status(400).json({ error: 'Password must contain at least 2 special characters' })
        }
        if (blacklist.has(password.toLowerCase())) {
            return res.status(400).json({ error: 'This password is too common. Please choose a more unique password.' })
        }
        // Counted once a request has passed the checks above, so a teacher
        // correcting a weak password doesn't use up the network's sign-ups.
        if (ipLimitsEnabled()) {
            const slot = await limitDb.consume('signup', hashedSubject('ip', req.ip))
            if (!slot.allowed) return sendLimit(res, new LimitError('signup', slot.retryAfterSeconds))
        }
        if (await findByEmail(email)) {
            return res.status(400).json({ error: 'Unable to create account. Please check your details.' })
        }

        const created = await createUser({ name: name.trim(), email, password })
        const user = issueSession(res, { ...created, method: 'password' })

        res.status(201).json({ user })
    } catch (err) {
        next(err)
    }
})

// POST /auth/login
router.post('/login', passwordLoginOn, async (req, res, next) => {
    try {
        const { email, password } = req.body

        if (!email?.trim() || !password) {
            return res.status(400).json({ error: 'Email and password are required' })
        }
        if (!isValidEmail(email.trim())) {
            return res.status(400).json({ error: 'Please enter a valid email address' })
        }

        // Every attempt takes a slot before any expensive work; a failure
        // below keeps it, a success gives it back (services/loginLimits.js).
        const begun = await loginLimits.begin(email, req.ip)
        if (begun.blocked) return sendLimit(res, begun.blocked)

        // Passwords over 72 bytes cannot exist in the store (blocked at signup)
        // and bcrypt would silently truncate them — reject early to prevent DoS
        if (Buffer.byteLength(password, 'utf8') > 72) {
            return res.status(401).json({ error: 'Invalid email or password' })
        }

        // A teacher who joined through Entra has no password here.
        const record = await findByEmail(email)
        if (!record || !record.password_hash) {
            return res.status(401).json({ error: 'Invalid email or password' })
        }

        const match = await verifyPassword(password, record.password_hash)
        if (!match) {
            return res.status(401).json({ error: 'Invalid email or password' })
        }

        await loginLimits.succeed(begun.attempt)

        const user = issueSession(res, { id: record.id, name: record.name, method: 'password' })

        res.json({ user })
    } catch (err) {
        next(err)
    }
})

// POST /auth/refresh — "Stay logged in". A correctly signed session, even
// one that has just expired, is exchanged for a fresh one, but only within
// 12 hours of signing in (services/session.js renewableSession): the sign-in
// time and method carry over, so the 12 hours never restart. Sessions from
// before the sign-in time was recorded must sign in again.
router.post('/refresh', (req, res) => {
    const session = renewableSession(req.cookies?.[SESSION_COOKIE])
    if (!session) {
        return res.status(401).json({ error: 'Please sign in again' })
    }
    const user = issueSession(res, { id: session.id, name: session.name, method: session.method }, session.authTime)
    res.json({ user })
})

// POST /auth/logout — clears the session cookie. With Entra on, an Entra
// session's reply also carries Entra's sign-out address, which the page
// visits so a shared computer is left signed out there too.
router.post('/logout', entra ? entra.logout : (_req, res) => {
    clearSession(res)
    res.json({ ok: true })
})

export default router
