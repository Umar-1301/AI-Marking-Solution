const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const FRONTEND_URL = (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/+$/, '')

const config = {
    PORT: process.env.PORT || 3001,
    FRONTEND_URL,
    AI_SERVICE_URL: process.env.AI_SERVICE_URL || 'http://localhost:8000',
    JWT_SECRET: (() => {
        if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET environment variable is not set')
        return process.env.JWT_SECRET
    })(),
    PASSWORD_PEPPER: (() => {
        if (!process.env.PASSWORD_PEPPER) throw new Error('PASSWORD_PEPPER environment variable is not set')
        return process.env.PASSWORD_PEPPER
    })(),
    EMAIL_PEPPER: (() => {
        if (!process.env.EMAIL_PEPPER) throw new Error('EMAIL_PEPPER environment variable is not set')
        return process.env.EMAIL_PEPPER
    })(),
    // Azure SQL Database connection target. The app authenticates with an Entra
    // managed identity ('Active Directory Default'), so there is NO password or
    // connection string secret — only the server host and database name. Both are
    // REQUIRED (no hardcoded default): the target is 100% env-driven, so changing
    // server/database is a config change, never a code change, and a missing value
    // fails loudly at startup instead of silently pointing at the wrong database.
    // The mssql config object is assembled in db/index.js. Together these form the
    // ADO.NET string: Server=tcp:<SQL_SERVER>,1433;Initial Catalog=<SQL_DATABASE>;...
    SQL_SERVER: (() => {
        if (!process.env.SQL_SERVER) throw new Error('SQL_SERVER environment variable is not set')
        return process.env.SQL_SERVER
    })(),
    SQL_DATABASE: (() => {
        if (!process.env.SQL_DATABASE) throw new Error('SQL_DATABASE environment variable is not set')
        return process.env.SQL_DATABASE
    })(),
    // Local-only alternative to the Entra ID path above: set both to use SQL
    // authentication against the docker-compose SQL Server container instead
    // (see docker-compose.yml and backend/db/apply-schema.mjs). Optional, not
    // required like SQL_SERVER/SQL_DATABASE above — production never sets
    // these, so db/index.js always falls through to Entra ID there, unchanged.
    SQL_USER: process.env.SQL_USER || null,
    SQL_PASSWORD: process.env.SQL_PASSWORD || null,
    // Blob storage target for student work uploads. Local-only: Azurite's
    // well-known dev connection string (see docker-compose.yml's azurite
    // service). Azurite cannot do Entra ID at all, so local development has
    // no choice but the account-key connection string. Optional, not
    // required — unset falls through to the managed-identity path below.
    AZURE_STORAGE_CONNECTION_STRING: process.env.AZURE_STORAGE_CONNECTION_STRING || null,
    // Production path — the account URL only, NOT a secret. The container
    // authenticates with its Entra managed identity via
    // DefaultAzureCredential (same approach as SQL_SERVER above, which
    // likewise carries only a hostname and no credential), so there is no
    // key or connection string to store, rotate, or leak. Format:
    // https://<account>.blob.core.windows.net
    AZURE_STORAGE_ACCOUNT_URL: process.env.AZURE_STORAGE_ACCOUNT_URL || null,
    // Service Bus target for the marking queue. Local-only: the emulator's
    // fixed development connection string (see docker-compose.yml's
    // servicebus-emulator). The emulator cannot do Entra ID at all, so local
    // development has no choice but this connection string. Optional, not
    // required — unset falls through to the managed-identity path below.
    AZURE_SERVICEBUS_CONNECTION_STRING: process.env.AZURE_SERVICEBUS_CONNECTION_STRING || null,
    // Production path — the namespace hostname only, NOT a secret. Same
    // managed-identity reasoning as AZURE_STORAGE_ACCOUNT_URL above.
    // Format: <namespace>.servicebus.windows.net (no scheme — the SDK
    // takes a bare fully-qualified namespace here, unlike blob's full URL)
    AZURE_SERVICEBUS_NAMESPACE: process.env.AZURE_SERVICEBUS_NAMESPACE || null,
    // Teacher review screen (routes/review.js). Off unless explicitly "true",
    // until it has been tested end to end.
    TEACHER_REVIEW_ENABLED: process.env.TEACHER_REVIEW_ENABLED === 'true',
    // How many proxies in front of the backend to trust for the client's IP
    // (X-Forwarded-For): Express's `trust proxy`. In Azure a request passes
    // the frontend's ingress, nginx and the backend's own ingress, so 1 may
    // give nginx's address for every user. Set it from what LOG_CLIENT_IP
    // shows on staging.
    TRUST_PROXY_HOPS: (() => {
        const hops = Number(process.env.TRUST_PROXY_HOPS ?? 1)
        if (!Number.isInteger(hops) || hops < 0 || hops > 5) {
            throw new Error('TRUST_PROXY_HOPS must be a whole number from 0 to 5')
        }
        return hops
    })(),
    // The sign-up and sign-in limits per IP (config/limits.js signup and
    // loginIp). Off unless explicitly "true": if the backend can't see each
    // user's real IP, every user shares one "IP" and one person's failed
    // sign-ins would lock everyone out. Turn on once LOG_CLIENT_IP has shown
    // real client addresses with TRUST_PROXY_HOPS set. The email and teacher
    // limits apply either way.
    IP_LIMITS_ENABLED: process.env.IP_LIMITS_ENABLED === 'true',
    // Logs the IP Express sees and the X-Forwarded-For header for each /auth
    // request, to check TRUST_PROXY_HOPS. IP addresses are personal data:
    // switch it on only for that check, then off. Off unless "true".
    LOG_CLIENT_IP: process.env.LOG_CLIENT_IP === 'true',
    // Sign-in with Microsoft Entra External ID (routes/entraAuth.js). Off
    // unless ENTRA_ENABLED is "true"; when on, the tenant id, client id and
    // client secret are required. The secret comes from Key Vault in Azure,
    // never from code. The redirect URIs are built from FRONTEND_URL and
    // must be registered on the app registration exactly as built here:
    //   <FRONTEND_URL>/api/auth/callback (sign-in) and <FRONTEND_URL>/ (sign-out).
    // ENTRA_ISSUER is only needed if the tenant's issuer differs from the
    // usual External ID form.
    ENTRA: (() => {
        if (process.env.ENTRA_ENABLED !== 'true') return null
        const required = name => {
            if (!process.env[name]) throw new Error(`${name} environment variable is not set (ENTRA_ENABLED is true)`)
            return process.env[name]
        }
        const tenantId = required('ENTRA_TENANT_ID').toLowerCase()
        const clientId = required('ENTRA_CLIENT_ID').toLowerCase()
        if (!UUID.test(tenantId)) throw new Error('ENTRA_TENANT_ID must be the tenant id (a GUID)')
        if (!UUID.test(clientId)) throw new Error('ENTRA_CLIENT_ID must be the application (client) id (a GUID)')
        const issuer = process.env.ENTRA_ISSUER || `https://${tenantId}.ciamlogin.com/${tenantId}/v2.0`
        if (!issuer.startsWith('https://')) throw new Error('ENTRA_ISSUER must be an https:// address')
        return {
            TENANT_ID: tenantId,
            CLIENT_ID: clientId,
            CLIENT_SECRET: required('ENTRA_CLIENT_SECRET'),
            ISSUER: issuer,
            REDIRECT_URI: `${FRONTEND_URL}/api/auth/callback`,
            POST_LOGOUT_REDIRECT_URI: `${FRONTEND_URL}/`,
        }
    })(),
    // The old email-and-password sign-in (routes/auth.js). On unless
    // PASSWORD_LOGIN_ENABLED is "false". Its sign-up is also closed whenever
    // Entra is on, so new accounts only come through Entra. Password teachers
    // are not moved to Entra: an Entra sign-in with an email a password
    // teacher already has is refused.
    PASSWORD_LOGIN_ENABLED: process.env.PASSWORD_LOGIN_ENABLED !== 'false',
    MAX_FILE_SIZE_MB: 5,
    // Mark scheme uploads; student work has its own five-page check.
    MAX_PDF_PAGES: 150,
    ALLOWED_MIME_TYPES: ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf'],
}

if (!config.ENTRA && !config.PASSWORD_LOGIN_ENABLED) {
    throw new Error('No way to sign in: set ENTRA_ENABLED=true or leave PASSWORD_LOGIN_ENABLED on')
}

export default config
