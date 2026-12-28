// Every request limit in the app, in one place.
//
// Each is a rolling window counted in Azure SQL (dbo.request_limit_events,
// db/index.js limitDb), so it holds across backend replicas and restarts and
// uses SQL Server's clock. `by` is who a limit is counted against: the
// signed-in teacher, the client's IP or the email being signed in to. IPs and
// emails are stored only as a keyed hash (services/limits.js).
//
// Where each is enforced:
//   AI work (markSchemeQueue, markingSubmit, markingRetry, classFeedback):
//     inside the SQL transaction that queues the work, so a refused limit
//     queues nothing and a repeated request that queues nothing isn't counted.
//   Classes and students: middleware/rateLimit.js on the route.
//   Sign-up and sign-in: in routes/auth.js (services/loginLimits.js).
//
// `says` is the first half of what a teacher is told when a limit is
// reached; services/limits.js adds when to try again.

const MINUTE = 60
const HOUR = 60 * MINUTE

const limit = (max, windowSeconds, by, says) => Object.freeze({ max, windowSeconds, by, says })
const SIGN_IN = () => 'Too many sign-in attempts.'

export const LIMITS = Object.freeze({
    // One "Submit N students" click on the marking page, whatever its size.
    markingSubmit: limit(10, HOUR, 'teacher', max => `You can submit work for marking ${max} times an hour.`),
    // Retry marking on one essay.
    markingRetry: limit(30, HOUR, 'teacher', max => `You can retry marking ${max} essays an hour.`),
    // A mark scheme sent for OCR. A second or third attempt is ours, not the
    // teacher's, and isn't counted; reusing an earlier scheme runs no OCR.
    markSchemeQueue: limit(10, HOUR, 'teacher', max => `You can upload ${max} mark schemes an hour.`),
    // A class feedback generation actually started. Polls and cached
    // answers aren't counted.
    classFeedback: limit(20, HOUR, 'teacher', max => `Class feedback can be generated ${max} times an hour.`),

    // Off until IP_LIMITS_ENABLED (config/index.js), see there.
    signup: limit(20, HOUR, 'ip', () => 'Too many accounts have been created from this network.'),
    // Every sign-in attempt takes a slot; a successful one gives its slots
    // back (services/loginLimits.js), so in effect these count failures.
    loginEmail: limit(5, 15 * MINUTE, 'email', SIGN_IN),
    loginIp: limit(30, 15 * MINUTE, 'ip', SIGN_IN),

    classCreate: limit(10, 10 * MINUTE, 'teacher', max => `You can create ${max} classes every 10 minutes.`),
    classRename: limit(10, 10 * MINUTE, 'teacher', max => `You can rename classes ${max} times every 10 minutes.`),
    studentAdd: limit(100, HOUR, 'teacher', max => `You can add ${max} students an hour.`),
    studentRename: limit(10, 10 * MINUTE, 'teacher', max => `You can rename students ${max} times every 10 minutes.`),
    studentDelete: limit(100, HOUR, 'teacher', max => `You can remove ${max} students an hour.`),
})

// Caps on what a teacher can hold, checked in SQL when a class or student is
// added (routes/classes.js).
export const MAX_CLASSES_PER_TEACHER = 50
export const MAX_STUDENTS_PER_CLASS = 100
// A marking submission is one class's uploaded work (routes/markStudents.js).
export const MAX_STUDENTS_PER_SUBMISSION = MAX_STUDENTS_PER_CLASS

// Not request limits, listed so every limit can be found from here. These
// pace the work once it is queued, shared by every teacher:
//   Mark scheme OCR: MARK_SCHEME_OCR_STARTS_PER_MINUTE (10 a minute),
//     MARK_SCHEME_MAX_CONCURRENT (5) and MARK_SCHEME_MAX_ATTEMPTS (3) in
//     config/markSchemeProcessing.js.
//   Student marking: MARKING_MAX_CONCURRENT (5), MARKING_MAX_ATTEMPTS (3) and
//     MARKING_MODEL_CONCURRENCY in workers/config/markingProcessing.js.
//   OpenAI: OPENAI_MAX_IN_FLIGHT in ai-service/openai_gate.py.
//   Files: MAX_FILE_SIZE_MB and MAX_PDF_PAGES in config/index.js; student
//     work is 1 to 5 pages (services/fileChecks.js).
