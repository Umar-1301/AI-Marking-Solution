// The original student queue and the post-OCR queue have separate SQL slots
// and attempt budgets. The post-OCR slot limit is per teacher.
export const MARKING_MAX_CONCURRENT = 5
export const MARKING_MAX_ATTEMPTS = 3
export const MARKING_LEASE_SECONDS = 15 * 60
export const MARKING_TIMEOUT_MS = 15 * 60 * 1000
export const MARKING_HEARTBEAT_MS = 30 * 1000
export const MARKING_LOCK_RENEWAL_MS = 25 * 60 * 1000
export const MARKING_RECOVERY_RESEND_SECONDS = 60

function positiveInteger(name, fallback) {
    const value = Number(process.env[name] ?? fallback)
    if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error(`${name} must be a positive integer`)
    }
    return value
}

// Local experiment: leave MARKING_OCR_BATCH_SIZE unset for the existing flow.
export const MARKING_OCR_BATCH_SIZE = positiveInteger('MARKING_OCR_BATCH_SIZE', 1)
// The same deployment flag is set on the backend, which publishes OCR retries.
// Keep the single-file legacy path independent of the optional retry queue.
export const STUDENT_OCR_RETRY_ENABLED = process.env.STUDENT_OCR_RETRY_ENABLED === 'true'
export const OCR_RETRY_ENABLED = STUDENT_OCR_RETRY_ENABLED && MARKING_OCR_BATCH_SIZE > 1
export const MARKING_OCR_BATCH_CONCURRENCY = positiveInteger('MARKING_OCR_BATCH_CONCURRENCY', 5)
export const MARKING_BATCH_FILL_TIMEOUT_MS = positiveInteger('MARKING_BATCH_FILL_TIMEOUT_MS', 30000)
// A teacher may have at most this many active post-OCR model attempts.
export const MARKING_MODEL_CONCURRENCY = positiveInteger('MARKING_MODEL_CONCURRENCY', 10)
// Receive handlers are transport capacity, not the marking quota. Keep enough
// handlers for the local 2 x 30 run so one teacher's waiting messages do not
// occupy every handler while the other teacher has an available SQL slot.
export const MODEL_MARKING_RECEIVER_CONCURRENCY = positiveInteger(
    'MODEL_MARKING_RECEIVER_CONCURRENCY', 60
)
export const MARKING_BATCH_TIMEOUT_MS = positiveInteger('MARKING_BATCH_TIMEOUT_MS', 15 * 60 * 1000)

// The new post-OCR queue has its own three-try budget and fifteen-minute
// attempt: long enough for the Luna pipeline (spec 2026-12-11).
export const MODEL_MARKING_MAX_ATTEMPTS = 3
export const MODEL_MARKING_LEASE_SECONDS = 15 * 60
export const MODEL_MARKING_TIMEOUT_MS = 15 * 60 * 1000
export const MODEL_MARKING_HEARTBEAT_MS = 30 * 1000
export const MODEL_MARKING_RECOVERY_SCAN_MS = 60 * 1000
export const MODEL_MARKING_RECOVERY_RESEND_SECONDS = 60
// The local Service Bus emulator caps queue TTL at one hour; Azure uses four
// days. Republish still-queued SQL jobs before either entity can expire.
export const MODEL_MARKING_PUBLISHED_RECHECK_SECONDS =
    /UseDevelopmentEmulator=true/i.test(process.env.AZURE_SERVICEBUS_CONNECTION_STRING ?? '')
        ? 45 * 60 : 24 * 60 * 60
// How long a message may wait for a free per-teacher slot before its attempt starts.
export const MODEL_MARKING_CAPACITY_WAIT_MS = 5 * 60 * 1000
// Five-minute capacity wait + fifteen-minute attempt + one minute margin.
export const MODEL_MARKING_LOCK_RENEWAL_MS = 21 * 60 * 1000
