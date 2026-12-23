import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import cookieParser from 'cookie-parser'
import { errorHandler } from './middleware/errorHandler.js'
import { authenticate } from './middleware/authenticate.js'
import { inputSecurity } from './middleware/inputSecurity.js'
import authRoutes from './routes/auth.js'
import classRoutes from './routes/classes.js'
import lessonRoutes from './routes/lessons.js'
import markSchemeJobRoutes from './routes/markSchemeJobs.js'
import reviewRoutes from './routes/review.js'
import { startMarkSchemeConsumer } from './services/markSchemeConsumer.js'
import { startStudentMarkingRecovery } from './services/studentMarkingRecovery.js'
import config from './config/index.js'
import { limitDb, poolConnect } from './db/index.js'
import { testFlowId, traceMarkScheme } from './logging/markSchemeTrace.js'

const app = express()

// How many proxies in front of us to trust, so req.ip is the client's IP from
// X-Forwarded-For rather than a proxy's address. The IP limits depend on it
// (config/index.js TRUST_PROXY_HOPS and IP_LIMITS_ENABLED).
app.set('trust proxy', config.TRUST_PROXY_HOPS)

app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc:     ["'none'"],
            scriptSrc:      ["'self'"],
            styleSrc:       ["'self'"],
            fontSrc:        ["'self'"],
            imgSrc:         ["'self'", "data:"],
            connectSrc:     ["'self'"],
            baseUri:        ["'self'"],
            formAction:     ["'self'"],
            frameAncestors: ["'none'"],
        }
    }
}))
app.use(cors({
    origin: config.FRONTEND_URL,
    credentials: true,
}))
app.use(cookieParser())
app.use(express.json())

// Test-only correlation. Normal requests produce no additional HTTP logs.
// Successful status polling is represented by k6 state-change events instead.
app.use((req, res, next) => {
    const flowId = testFlowId(req)
    if (flowId) {
        const started = Date.now()
        res.on('finish', () => {
            if (req.method === 'GET' && res.statusCode < 400) return
            traceMarkScheme('http_response', {
                flow_id: flowId, job_id: req.markSchemeJobId ?? req.params?.jobId ?? null,
                method: req.method, route: req.path, status: res.statusCode,
                duration_ms: Date.now() - started,
            })
        })
    }
    next()
})

// Off unless LOG_CLIENT_IP=true: shows which address Express takes as the
// client's, to set TRUST_PROXY_HOPS before turning the IP limits on.
if (config.LOG_CLIENT_IP) {
    app.use('/auth', (req, _res, next) => {
        console.log(`[client-ip] ip=${req.ip} x-forwarded-for=${req.get('x-forwarded-for') ?? ''}`)
        next()
    })
}
app.use('/auth', authRoutes)
app.use('/classes', authenticate, inputSecurity, classRoutes)
// The mark scheme job routes must be mounted before the general /lessons
// router, whose GET /:id would otherwise treat "mark-scheme-jobs" as a lesson
// id. The review router only claims /:lessonId/review paths (and 404s them
// while TEACHER_REVIEW_ENABLED is off); every other path falls through to
// lessonRoutes.
app.use('/lessons/mark-scheme-jobs', authenticate, markSchemeJobRoutes)
app.use('/lessons', authenticate, reviewRoutes, lessonRoutes)

app.use(errorHandler)

// Async startup: prove the Azure SQL database is reachable BEFORE accepting
// traffic. The schema is applied out-of-band (db/schema.sql, run once by the
// Entra admin), so the app no longer runs DDL — it just connects. Fail fast if
// the DB is unreachable so Azure restarts us.
try {
    await poolConnect
    startMarkSchemeConsumer()
    startStudentMarkingRecovery()
    // Request limit rows older than a day (each subject's own expired rows go
    // as it is checked; these are subjects not seen again). Hourly, and not
    // holding the process open.
    setInterval(() => {
        limitDb.pruneExpired().catch(err => console.error(`Could not prune request limits: ${err.message}`))
    }, 60 * 60 * 1000).unref()
    app.listen(config.PORT, () => {
        console.log(`Backend running on port ${config.PORT}`)
    })
} catch (err) {
    console.error('Failed to connect to the database:', err.message)
    process.exit(1)
}
