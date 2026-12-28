// Sign-in with Entra: the page never talks to Entra itself. The buttons send
// the browser to the backend, which sends it on to Entra's sign-in page and
// sets the session cookie on the way back (backend routes/entraAuth.js).

export function entraSignInPath({ signup = false } = {}) {
    return signup ? '/api/auth/login?signup=1' : '/api/auth/login'
}

// Why a sign-in didn't complete: from /login?signin=<reason>, or, when the
// backend also signed the teacher out at Entra, from GET /auth/methods
// (signinResult). Only these fixed reasons are shown; nothing is echoed.
const MESSAGES = new Map([
    ['failed', "We couldn't sign you in. Please try again."],
    ['cancelled', 'Sign-in was cancelled.'],
    ['conflict', 'An account with this email already exists. Please contact us and we will sort it out.'],
    ['unavailable', "Sign-in isn't available right now. Please try again in a few minutes."],
])

export function signInMessage(reason) {
    return MESSAGES.get(reason) ?? null
}

// After signing out of an Entra session the backend returns Entra's
// sign-out address. Only an https address is followed.
export function safeSignOutUrl(value) {
    if (typeof value !== 'string') return null
    try {
        return new URL(value).protocol === 'https:' ? value : null
    } catch {
        return null
    }
}
