import { SESSION_COOKIE, verifiedSession } from '../services/session.js'

// Every protected route: the session cookie must be correctly signed,
// unexpired and carry a teacher id (services/session.js).
export function authenticate(req, res, next) {
    const token = req.cookies?.[SESSION_COOKIE]
    if (!token) {
        return res.status(401).json({ error: 'Authentication required' })
    }

    const session = verifiedSession(token)
    if (!session) {
        return res.status(401).json({ error: 'Invalid or expired token' })
    }
    req.user = session
    next()
}
