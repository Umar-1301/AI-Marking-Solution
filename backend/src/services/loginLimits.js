// Sign-in limits (config/limits.js loginEmail and loginIp), replacing the
// in-memory lockout that each backend replica kept for itself and lost on a
// restart.
//
// Every attempt takes a slot from the email and from the network before the
// password is checked, so parallel attempts can't all slip past the check
// before any failure is recorded. A successful sign-in clears the email's
// count, as the old lockout did, and gives the network its slot back, so in
// effect both limits count failures. The network limit only applies while IP
// limits are on (config/index.js IP_LIMITS_ENABLED).
//
// The counting store is passed in (db/index.js limitDb in the app), so this
// can be tested without SQL (backend/testing/loginLimits.test.mjs).
import { LimitError, hashedSubject } from './limits.js'

export function makeLoginLimits({ limitDb, ipLimitsEnabled }) {
    return {
        // -> { blocked: LimitError } | { attempt }
        async begin(email, ip) {
            const emailSubject = hashedSubject('email', email)
            const bySlot = await limitDb.consume('loginEmail', emailSubject)
            if (!bySlot.allowed) return { blocked: new LimitError('loginEmail', bySlot.retryAfterSeconds) }

            let network = null
            if (ipLimitsEnabled()) {
                const ipSubject = hashedSubject('ip', ip)
                const ipSlot = await limitDb.consume('loginIp', ipSubject)
                if (!ipSlot.allowed) {
                    // The attempt never happened, so the email gets its slot back.
                    await limitDb.refund('loginEmail', emailSubject, bySlot.eventId)
                    return { blocked: new LimitError('loginIp', ipSlot.retryAfterSeconds) }
                }
                network = { subject: ipSubject, eventId: ipSlot.eventId }
            }
            return { attempt: { emailSubject, network } }
        },

        async succeed({ emailSubject, network }) {
            await limitDb.clear('loginEmail', emailSubject)
            if (network) await limitDb.refund('loginIp', network.subject, network.eventId)
        },
    }
}
