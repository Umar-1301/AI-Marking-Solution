// Sign-in helpers (utils/signIn.js): where the Entra buttons go, the message
// for each way a sign-in can come back, and which sign-out address the page
// will follow.
import test from 'node:test'
import assert from 'node:assert/strict'
import { entraSignInPath, safeSignOutUrl, signInMessage } from '../src/utils/signIn.js'

test('the Entra buttons go to the backend, which sends the teacher on to Entra', () => {
    assert.equal(entraSignInPath(), '/api/auth/login')
    assert.equal(entraSignInPath({ signup: true }), '/api/auth/login?signup=1')
})

test('each reason the backend sends back has a plain message; anything else shows none', () => {
    for (const reason of ['failed', 'cancelled', 'conflict', 'unavailable']) {
        assert.equal(typeof signInMessage(reason), 'string', reason)
    }
    assert.equal(signInMessage(null), null)
    assert.equal(signInMessage('<script>'), null)
    assert.equal(signInMessage('toString'), null)
})

test('only an https sign-out address is followed', () => {
    const entra = 'https://365ffb27.ciamlogin.com/365ffb27/oauth2/v2.0/logout?post_logout_redirect_uri=x'
    assert.equal(safeSignOutUrl(entra), entra)
    assert.equal(safeSignOutUrl('javascript:alert(1)'), null)
    assert.equal(safeSignOutUrl('http://example.com/logout'), null)
    assert.equal(safeSignOutUrl('/login'), null)
    assert.equal(safeSignOutUrl(undefined), null)
})
