// Waiting for the database to accept connections.
//
// Azure SQL serverless pauses after 15 minutes with no activity, and while it
// resumes (about a minute) it refuses connections. The pool's first
// connection (SQL/index.js poolConnect) is retried here for up to two minutes,
// so a backend or worker that starts while the database is paused waits for
// it instead of exiting. Connections after that are retried by the pool
// itself (POOL_SETTINGS, used in SQL/index.js).
//
// The same as backend/src/db/connect.js (the worker is its own package).
export const POOL_SETTINGS = {
    max: 10,
    min: 0,
    idleTimeoutMillis: 30000,
    // While the database resumes, a request waits for a connection rather
    // than failing: the pool keeps trying every 2 seconds for up to a minute.
    propagateCreateError: false,
    createRetryIntervalMillis: 2000,
    acquireTimeoutMillis: 60000,
}

const sleepFor = ms => new Promise(resolve => setTimeout(resolve, ms).unref())

export async function connectWithRetry(connect, {
    deadlineMs = 120000, delayMs = 5000, now = Date.now, sleep = sleepFor, log = console.error,
} = {}) {
    const giveUpAt = now() + deadlineMs
    for (;;) {
        try {
            return await connect()
        } catch (err) {
            if (now() + delayMs > giveUpAt) throw err
            log(`Database not reachable yet (${err.message}); retrying in ${delayMs / 1000}s`)
            await sleep(delayMs)
        }
    }
}
