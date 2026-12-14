// What a failed marking job tells the teacher (GET /lessons/:lessonId/job-status).
// The worker's own messages are fixed text a teacher can act on and pass
// through. Anything else -- a model marking attempt's last error can hold an
// upstream response, e.g. "AI service ... returned HTTP 500: <body>" -- stays
// in marking_jobs.error_message and the worker log, and the teacher sees the
// generic message the upload page already uses.
const WORKER_MESSAGES = new Set([
    // workers/security/fileSecurity.js and validateFile.js
    'Student file exceeds the 5 MB limit',
    'Student file is missing or empty',
    'Student filename is invalid',
    'Student filename must have one supported extension',
    'Student file type is unsupported',
    'Student PDF must contain 1 to 5 pages',
    'Student PDF cannot be opened',
    'Student file content does not match its declared type',
    'Student file exceeds 5 MB after processing',
    'Student file could not be decoded',
    // workers/SQL/index.js
    'Empty student OCR text',
    'Student marking failed or timed out',
    'Previous model marking attempt stopped responding',
])
const OCR_PAGES = /^OCR could not read pages? \d+(?:, \d+)* after 3 tries$/

export const GENERIC_JOB_ERROR = 'Marking failed after retries'

export function teacherJobError(message) {
    if (typeof message !== 'string') return GENERIC_JOB_ERROR
    return WORKER_MESSAGES.has(message) || OCR_PAGES.test(message) ? message : GENERIC_JOB_ERROR
}
