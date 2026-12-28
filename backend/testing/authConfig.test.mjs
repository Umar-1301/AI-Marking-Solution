// The sign-in settings in config/index.js, each checked in a fresh process
// because config is read once, on import.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const configUrl = new URL('../src/config/index.js', import.meta.url).href
const BASE = {
    JWT_SECRET: 'test', PASSWORD_PEPPER: 'test', EMAIL_PEPPER: 'test',
    SQL_SERVER: '127.0.0.1', SQL_DATABASE: 'test', PATH: process.env.PATH,
}
const TENANT = '365ffb27-14cf-4221-aa1a-8b77dee0860a'
const ENTRA = {
    ENTRA_ENABLED: 'true', ENTRA_TENANT_ID: TENANT,
    ENTRA_CLIENT_ID: '4f9010c0-f8ab-4dbf-9273-b8095c83add2', ENTRA_CLIENT_SECRET: 'placeholder',
}

function load(env) {
    const script = `const { default: c } = await import(${JSON.stringify(configUrl)});
        console.log(JSON.stringify({ entra: c.ENTRA && { ...c.ENTRA, CLIENT_SECRET: undefined }, password: c.PASSWORD_LOGIN_ENABLED }))`
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script],
        { env: { ...BASE, ...env }, encoding: 'utf8', cwd: fileURLToPath(new URL('..', import.meta.url)) })
    return run.status === 0 ? { config: JSON.parse(run.stdout) } : { error: run.stderr }
}

test('by default only the password sign-in is on', () => {
    assert.deepEqual(load({}).config, { entra: null, password: true })
})

test('with Entra on, the issuer and redirect addresses come from the tenant and FRONTEND_URL', () => {
    const { entra } = load({ ...ENTRA, FRONTEND_URL: 'https://klassio.example/' }).config
    assert.equal(entra.ISSUER, `https://${TENANT}.ciamlogin.com/${TENANT}/v2.0`)
    assert.equal(entra.REDIRECT_URI, 'https://klassio.example/api/auth/callback')
    assert.equal(entra.POST_LOGOUT_REDIRECT_URI, 'https://klassio.example/')
})

test('Entra on without its secret, or with a malformed id, stops the backend naming the setting', () => {
    assert.match(load({ ...ENTRA, ENTRA_CLIENT_SECRET: '' }).error, /ENTRA_CLIENT_SECRET/)
    assert.match(load({ ...ENTRA, ENTRA_TENANT_ID: 'klassio' }).error, /ENTRA_TENANT_ID/)
    assert.match(load({ ...ENTRA, ENTRA_ISSUER: 'http://insecure.example' }).error, /ENTRA_ISSUER/)
})

test('the password sign-in can be switched off only while Entra is on', () => {
    assert.deepEqual(load({ ...ENTRA, PASSWORD_LOGIN_ENABLED: 'false' }).config.password, false)
    assert.match(load({ PASSWORD_LOGIN_ENABLED: 'false' }).error, /No way to sign in/)
})
