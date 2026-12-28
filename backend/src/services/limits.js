// Applying the request limits in config/limits.js: who a limit is counted
// against (its subject) and what a teacher is told when one is reached. The
// counting itself is in db/index.js (limitDb, takeLimitSlot).
import { createHmac } from 'node:crypto'
import config from '../config/index.js'
import { LIMITS } from '../config/limits.js'

export function limitFor(name) {
    const found = Object.hasOwn(LIMITS, name) ? LIMITS[name] : null
    if (!found) throw new Error(`Unknown limit: ${name}`)
    return found
}

export const teacherSubject = teacherId => `t:${teacherId}`

// IPs and emails are personal data, so only a keyed hash of each is stored.
// The key is EMAIL_PEPPER, with the kind in the hashed text, so an IP and an
// email never share a hash, and neither ever equals the email hash the
// teachers table uses for sign-in (data/users.js).
export function hashedSubject(kind, value, pepper = config.EMAIL_PEPPER) {
    const text = `limit:${kind}:${String(value ?? '').trim().toLowerCase()}`
    return `${kind}:${createHmac('sha256', pepper).update(text).digest('hex')}`
}

export function retryText(seconds) {
    const minutes = Math.ceil(seconds / 60)
    return minutes <= 1 ? 'Try again in a minute.' : `Try again in ${minutes} minutes.`
}

// A limit was reached. Routes answer it with 429, a Retry-After header and
// this message (middleware/rateLimit.js sendLimit); errorHandler does the
// same for any that reach it.
export class LimitError extends Error {
    constructor(name, retryAfterSeconds) {
        const found = limitFor(name)
        const wait = Math.max(1, Math.ceil(Number(retryAfterSeconds) || 0))
        super(`${found.says(found.max)} ${retryText(wait)}`)
        this.name = 'LimitError'
        this.limit = name
        this.status = 429
        this.retryAfterSeconds = wait
    }
}
