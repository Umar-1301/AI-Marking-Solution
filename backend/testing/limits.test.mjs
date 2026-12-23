// The request limits (config/limits.js) and how they are applied
// (services/limits.js): the agreed numbers, who each is counted against, how
// IPs and emails are hashed, and what a teacher is told when one is reached.
import './placeholderEnv.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
    LIMITS, MAX_CLASSES_PER_TEACHER, MAX_STUDENTS_PER_CLASS, MAX_STUDENTS_PER_SUBMISSION,
} from '../src/config/limits.js'
import {
    LimitError, hashedSubject, limitFor, retryText, teacherSubject,
} from '../src/services/limits.js'

const MINUTE = 60
const HOUR = 60 * MINUTE

test('every limit has the agreed number, window and subject', () => {
    const agreed = {
        markSchemeQueue: [10, HOUR, 'teacher'],
        markingSubmit: [10, HOUR, 'teacher'],
        markingRetry: [30, HOUR, 'teacher'],
        classFeedback: [20, HOUR, 'teacher'],
        signup: [20, HOUR, 'ip'],
        loginEmail: [5, 15 * MINUTE, 'email'],
        loginIp: [30, 15 * MINUTE, 'ip'],
        classCreate: [10, 10 * MINUTE, 'teacher'],
        classRename: [10, 10 * MINUTE, 'teacher'],
        studentAdd: [100, HOUR, 'teacher'],
        studentRename: [10, 10 * MINUTE, 'teacher'],
        studentDelete: [100, HOUR, 'teacher'],
    }
    assert.deepEqual(Object.keys(LIMITS).sort(), Object.keys(agreed).sort())
    for (const [name, [max, windowSeconds, by]] of Object.entries(agreed)) {
        assert.deepEqual([LIMITS[name].max, LIMITS[name].windowSeconds, LIMITS[name].by],
            [max, windowSeconds, by], name)
    }
})

test('the caps: 50 classes a teacher, 100 students a class and a submission', () => {
    assert.equal(MAX_CLASSES_PER_TEACHER, 50)
    assert.equal(MAX_STUDENTS_PER_CLASS, 100)
    assert.equal(MAX_STUDENTS_PER_SUBMISSION, 100)
})

test('a limit name that does not exist is a programming error', () => {
    assert.throws(() => limitFor('nope'), /Unknown limit: nope/)
    assert.equal(limitFor('markingSubmit'), LIMITS.markingSubmit)
})

test('teachers are counted by id', () => {
    assert.equal(teacherSubject(42), 't:42')
})

test('IPs and emails are stored only as a keyed hash, never as given', () => {
    const ip = hashedSubject('ip', '203.0.113.9', 'pepper')
    assert.match(ip, /^ip:[0-9a-f]{64}$/)
    assert.ok(!ip.includes('203.0.113.9'))
    assert.equal(hashedSubject('ip', '203.0.113.9', 'pepper'), ip, 'the same IP always gives the same subject')
    assert.notEqual(hashedSubject('ip', '203.0.113.9', 'other pepper'), ip, 'the hash is keyed')

    const email = hashedSubject('email', 'Teacher@School.org ', 'pepper')
    assert.match(email, /^email:[0-9a-f]{64}$/)
    assert.equal(email, hashedSubject('email', 'teacher@school.org', 'pepper'), 'case and spaces do not matter')
    assert.notEqual(hashedSubject('email', 'x', 'pepper').slice(6), hashedSubject('ip', 'x', 'pepper').slice(3),
        'an email and an IP with the same text never share a hash')
})

test('the wait is given in whole minutes, rounded up', () => {
    assert.equal(retryText(1), 'Try again in a minute.')
    assert.equal(retryText(60), 'Try again in a minute.')
    assert.equal(retryText(61), 'Try again in 2 minutes.')
    assert.equal(retryText(1390), 'Try again in 24 minutes.')
})

test('a reached limit is a 429 that says what the limit is and when to try again', () => {
    const err = new LimitError('markingSubmit', 1390)
    assert.ok(err instanceof Error)
    assert.equal(err.status, 429)
    assert.equal(err.limit, 'markingSubmit')
    assert.equal(err.retryAfterSeconds, 1390)
    assert.equal(err.message, 'You can submit work for marking 10 times an hour. Try again in 24 minutes.')
})

test('every teacher-facing message names its own number, so it cannot drift from the limit', () => {
    for (const [name, limit] of Object.entries(LIMITS)) {
        if (limit.by !== 'teacher') continue
        assert.ok(new LimitError(name, 60).message.includes(String(limit.max)), name)
    }
})

test('sign-in limits say the same thing for an email and a network, so neither is revealed', () => {
    assert.equal(new LimitError('loginEmail', 600).message, new LimitError('loginIp', 600).message)
    assert.equal(new LimitError('loginEmail', 600).message, 'Too many sign-in attempts. Try again in 10 minutes.')
})

test('a wait under a second still asks for at least a second', () => {
    assert.equal(new LimitError('signup', 0).retryAfterSeconds, 1)
    assert.equal(new LimitError('signup', 0.2).retryAfterSeconds, 1)
})
