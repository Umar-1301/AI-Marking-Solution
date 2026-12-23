// routes/classes.js: each write route carries its request limit
// (config/limits.js), read from the router itself, and the class and student
// caps say what was refused.
import './placeholderEnv.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'

// db/index.js starts connecting its pool on import; nothing here queries it.
const { pool, poolConnect } = await import('../src/db/index.js')
poolConnect.catch(() => {})
test.after(() => pool.close().catch(() => {}))

const { default: router, classCapError, studentCapError } = await import('../src/routes/classes.js')

const handlersFor = (method, path) => router.stack
    .find(layer => layer.route?.path === path && layer.route.methods[method])
    ?.route.stack.map(layer => layer.name)

test('each class and student write route is limited, before its handler runs', () => {
    const limited = [
        ['post', '/', 'classCreate'],
        ['patch', '/:id', 'classRename'],
        ['post', '/:id/students', 'studentAdd'],
        ['patch', '/:id/students/:studentId', 'studentRename'],
        ['delete', '/:id/students/:studentId', 'studentDelete'],
    ]
    for (const [method, path, name] of limited) {
        const handlers = handlersFor(method, path)
        assert.ok(handlers, `${method} ${path} is served`)
        assert.equal(handlers[0], `rateLimit:${name}`, `${method} ${path}`)
        assert.equal(handlers.length, 2, `${method} ${path}: the limit, then the handler`)
    }
})

test('reading classes and students is not limited', () => {
    assert.deepEqual(handlersFor('get', '/').filter(name => name.startsWith('rateLimit')), [])
    assert.deepEqual(handlersFor('get', '/:id/students').filter(name => name.startsWith('rateLimit')), [])
})

test('a teacher can hold 50 classes', () => {
    assert.equal(classCapError(49), null)
    assert.equal(classCapError(50), 'You can have at most 50 classes.')
})

test('a class can hold 100 students, counting the ones already in it', () => {
    assert.equal(studentCapError(0, 100), null)
    assert.equal(studentCapError(99, 1), null)
    assert.equal(studentCapError(100, 1), 'A class can have at most 100 students. This one has 100.')
    assert.equal(studentCapError(90, 11), 'A class can have at most 100 students. This one has 90.')
    assert.equal(studentCapError(0, 101), 'A class can have at most 100 students.')
})
