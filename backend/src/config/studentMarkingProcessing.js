export const STUDENT_MARKING_MAX_ATTEMPTS = 3
export const STUDENT_MARKING_RECOVERY_SCAN_MS = 15 * 1000
export const STUDENT_MARKING_RECOVERY_RESEND_SECONDS = 60
// Enable only after the OCR retry columns/table and queue exist in this environment.
// Authentication remains independent: local uses the emulator and local SQL;
// Azure uses the service identities configured in queueService.js and db/index.js.
export const STUDENT_OCR_RETRY_ENABLED = process.env.STUDENT_OCR_RETRY_ENABLED === 'true'
