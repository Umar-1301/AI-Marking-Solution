// Per-route request limits (config/limits.js) for routes where every request
// counts: the class and student routes. Mounted after authenticate, so a
// teacher limit is counted against the signed-in teacher.
//
// The counting store is passed in (db/index.js limitDb.consume in the app),
// so this can be tested without SQL (backend/testing/rateLimit.test.mjs).
// If the store fails, the request goes to the error handler rather than
// through: a limit that can't be checked isn't treated as passed.
import { LimitError, hashedSubject, limitFor, teacherSubject } from '../services/limits.js'

// 429 with a Retry-After header and the limit's message. Used for every
// reached limit, here, in the routes that take a limit inside their own SQL,
// and in errorHandler.
export function sendLimit(res, err) {
    res.set('Retry-After', String(err.retryAfterSeconds))
    return res.status(429).json({ error: err.message, retryAfterSeconds: err.retryAfterSeconds })
}

const SUBJECTS = {
    teacher: req => teacherSubject(req.user.id),
    ip: req => hashedSubject('ip', req.ip),
}

export function makeRateLimit({ consume, ipLimitsEnabled }) {
    return function rateLimit(name) {
        const limit = limitFor(name)
        const subjectOf = SUBJECTS[limit.by]
        if (!subjectOf) throw new Error(`${name} is counted by ${limit.by} and can't be route middleware`)

        const middleware = async (req, res, next) => {
            try {
                if (limit.by === 'ip' && !ipLimitsEnabled()) return next()
                const slot = await consume(name, subjectOf(req))
                if (slot.allowed) return next()
                return sendLimit(res, new LimitError(name, slot.retryAfterSeconds))
            } catch (err) {
                next(err)
            }
        }
        Object.defineProperty(middleware, 'name', { value: `rateLimit:${name}` })
        return middleware
    }
}
