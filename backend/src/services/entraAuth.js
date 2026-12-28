// Sign-in with Microsoft Entra External ID, through openid-client (the
// OpenID Connect authorization code flow with PKCE). The backend is the
// client: it holds the client secret, sends the teacher to Entra's sign-in
// page and checks what comes back. openid-client checks the state, the PKCE
// verifier and the ID token's issuer, audience, expiry and nonce. It doesn't
// check the token's signature by default, and doesn't need to: the token
// comes straight from Entra's token endpoint over TLS, in exchange for the
// client secret, the code and the verifier (OpenID Connect Core 3.1.3.7).
//
// After sign-in the teacher is identified only by their Entra object id
// (oid). The email is stored as its peppered hash, and only to refuse an
// email another teacher already has (db teacherDb.resolveEntraTeacher).
import * as openid from 'openid-client'
import { sanitiseString } from '../middleware/inputSecurity.js'

const NAME_MAX = 100
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// oidc is injectable so tests can run without Entra.
export function makeEntraClient({ issuer, clientId, clientSecret, redirectUri, postLogoutRedirectUri, oidc = openid }) {
    // Entra's endpoints and signing keys, fetched on first use. A failure is
    // not cached, so the next sign-in tries again.
    let discovered
    const configuration = () => {
        discovered ??= oidc.discovery(new URL(issuer), clientId, clientSecret).catch(err => {
            discovered = undefined
            throw err
        })
        return discovered
    }

    return {
        issuer,

        // Where to send the teacher, and the values the callback must see
        // again (kept in the signed sign-in cookie, routes/entraAuth.js).
        // signup opens Entra's sign-up page.
        async start({ signup = false } = {}) {
            const config = await configuration()
            const check = {
                state: oidc.randomState(),
                nonce: oidc.randomNonce(),
                codeVerifier: oidc.randomPKCECodeVerifier(),
            }
            const parameters = {
                redirect_uri: redirectUri,
                scope: 'openid profile email',
                code_challenge: await oidc.calculatePKCECodeChallenge(check.codeVerifier),
                code_challenge_method: 'S256',
                state: check.state,
                nonce: check.nonce,
            }
            if (signup) parameters.prompt = 'create'
            return { url: oidc.buildAuthorizationUrl(config, parameters).href, check }
        },

        // Exchanges the code for tokens and returns the verified ID token's
        // claims. callbackUrl must be the registered redirect URI plus the
        // query Entra sent: openid-client repeats it as the redirect_uri.
        async complete(callbackUrl, check) {
            const config = await configuration()
            const tokens = await oidc.authorizationCodeGrant(config, callbackUrl, {
                pkceCodeVerifier: check.codeVerifier,
                expectedState: check.state,
                expectedNonce: check.nonce,
                idTokenExpected: true,
            })
            return tokens.claims()
        },

        // Entra's sign-out page, which returns the teacher to the app.
        async endSessionUrl() {
            const config = await configuration()
            return oidc.buildEndSessionUrl(config, { post_logout_redirect_uri: postLogoutRedirectUri }).href
        },
    }
}

// A sign-in that can't be used. reason is a fixed code, safe to log; no
// claim values are included.
export class EntraClaimError extends Error {
    constructor(reason) {
        super(`Entra sign-in refused: ${reason}`)
        this.name = 'EntraClaimError'
        this.reason = reason
    }
}

function usableEmail(value) {
    if (typeof value !== 'string') return null
    const email = value.trim().toLowerCase()
    if (email.length > 254 || !EMAIL.test(email)) return null
    // The directory's own user name (for example cpim_...@tenant.onmicrosoft.com)
    // is not the teacher's email.
    if (email.endsWith('.onmicrosoft.com')) return null
    return email
}

function cleanName(value) {
    if (typeof value !== 'string') return ''
    return sanitiseString(value).replace(/\s+/g, ' ').trim().slice(0, NAME_MAX).trim()
}

// The teacher from a verified ID token: { oid, email, name }.
export function teacherClaims(claims, issuer) {
    // A local account (email and password at Entra, email verified by a code
    // at sign-up) has no idp claim, or the tenant itself. Any other identity
    // provider is refused until we decide to trust its emails.
    if (claims.idp !== undefined && claims.idp !== issuer) throw new EntraClaimError('federated_signin')

    const oid = typeof claims.oid === 'string' ? claims.oid.toLowerCase() : ''
    if (!UUID.test(oid)) throw new EntraClaimError('oid_missing')

    const email = usableEmail(claims.email) ?? usableEmail(claims.preferred_username)
    if (!email) throw new EntraClaimError('email_missing')

    // Emails are stored only as a peppered hash, so the fallback is never
    // the email itself.
    return { oid, email, name: cleanName(claims.name) || 'Teacher' }
}
