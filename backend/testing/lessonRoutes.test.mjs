// The routes the lessons router serves (routes/lessons.js), read from the
// router itself.
//
// POST /lessons, the old direct mark scheme upload, ran OCR inside the
// request: no queue, no OCR-per-minute gate, no attempt limits. It is gone.
// Mark schemes only go through the queued /lessons/mark-scheme-jobs flow, or
// are reused from an earlier lesson.
import test from 'node:test'
import assert from 'node:assert/strict'

// Placeholders so the router's imports load. Nothing here connects to SQL,
// Blob storage or Service Bus.
const PLACEHOLDERS = {
    JWT_SECRET: 'test', PASSWORD_PEPPER: 'test', EMAIL_PEPPER: 'test',
    SQL_SERVER: '127.0.0.1', SQL_DATABASE: 'test',
    AZURE_STORAGE_ACCOUNT_URL: 'https://example.invalid',
    AZURE_SERVICEBUS_NAMESPACE: 'example.invalid',
}
for (const [key, value] of Object.entries(PLACEHOLDERS)) process.env[key] ??= value

// db/index.js starts connecting its pool on import; nothing here queries it,
// so the attempt is closed and its failure ignored.
const { pool, poolConnect } = await import('../src/db/index.js')
poolConnect.catch(() => {})
test.after(() => pool.close().catch(() => {}))

const { default: router } = await import('../src/routes/lessons.js')
const served = (method, path) => router.stack.some(layer =>
    layer.route?.path === path && layer.route.methods[method] === true)

test('POST /lessons is not served: mark schemes are never OCR-ed inside a request', () => {
    assert.equal(served('post', '/'), false)
})

test('the other ways to get a lesson stay: reusing a scheme, and reading lessons', () => {
    assert.equal(served('post', '/:sourceLessonId/reuse'), true)
    assert.equal(served('get', '/'), true)
})

// POST /lessons/:lessonId/mark-student, the single-student route, is gone:
// nothing in the frontend called it. Essays are queued by the class's
// "Submit N students" (mark-students) or re-marked one at a time by retry,
// the two routes the marking limits cover.
test('POST /lessons/:lessonId/mark-student is not served', () => {
    assert.equal(served('post', '/:lessonId/mark-student'), false)
})

test('marking still goes through mark-students and retry', () => {
    assert.equal(served('post', '/:lessonId/mark-students'), true)
    assert.equal(served('post', '/:lessonId/results/:studentId/retry'), true)
})
