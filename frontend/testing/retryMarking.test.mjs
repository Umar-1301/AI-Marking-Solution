// Run with: node --test frontend/testing/retryMarking.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { canRetryMarking, runningRetries, updateRetries, withNewResult } from '../src/utils/retryMarking.js'

const earlier = { studentId: 3, finalResult: { status: 'failed', reason: 'TokenMismatchError' } }
const luna = { studentId: 4, finalResult: { status: 'complete', markingRoute: 'luna' } }
const offTask = { studentId: 5, finalResult: { status: 'complete', markingRoute: 'holistic_off_task' } }

test('Retry is offered only on an Earlier mark row the teacher has not checked', () => {
    assert.equal(canRetryMarking(earlier), true)
    assert.equal(canRetryMarking({ ...earlier, finalResult: { status: 'skipped' } }), true)
    assert.equal(canRetryMarking(luna), false)
    assert.equal(canRetryMarking(offTask), false)
    assert.equal(canRetryMarking({ studentId: 6, finalResult: null }), false)
    assert.equal(canRetryMarking(earlier, { level: 2, mark: 5 }), false)
})

test('a running retry stays running while its job is queued or marking', () => {
    for (const status of ['queued', 'processing', 'marking_queued', 'marking']) {
        assert.deepEqual(updateRetries({ 3: { status: 'running', jobId: 'j2' } },
            [{ studentId: 3, jobId: 'j2', status }]), { 3: { status: 'running', jobId: 'j2' } })
    }
})

test('a finished retry waits for the teacher to show the new mark: nothing is reloaded behind them', () => {
    assert.deepEqual(updateRetries({ 3: { status: 'running', jobId: 'j2' } },
        [{ studentId: 3, jobId: 'j2', status: 'complete' }]), { 3: { status: 'complete' } })
})

test('a failed retry keeps the earlier mark and shows the error', () => {
    assert.deepEqual(updateRetries({ 3: { status: 'running', jobId: 'j2' } },
        [{ studentId: 3, jobId: 'j2', status: 'failed', error: 'OCR did not return every page' }]),
    { 3: { status: 'failed', error: 'OCR did not return every page' } })
    assert.deepEqual(updateRetries({ 3: { status: 'running', jobId: 'j2' } },
        [{ studentId: 3, jobId: 'j2', status: 'failed', error: null }]),
    { 3: { status: 'failed', error: 'Marking failed. The earlier mark is unchanged.' } })
})

test("an older job's status never finishes a newer retry", () => {
    assert.deepEqual(updateRetries({ 3: { status: 'running', jobId: 'j2' } },
        [{ studentId: 3, jobId: 'j1', status: 'complete' }]), { 3: { status: 'running', jobId: 'j2' } })
})

test('retries that are not running, and other students, are left as they are', () => {
    const before = { 3: { status: 'failed', error: 'x' }, 4: { status: 'complete' } }
    assert.deepEqual(updateRetries(before, [{ studentId: 4, jobId: 'j9', status: 'complete' }]), before)
})

test("showing the new mark replaces only that student's row and its check", () => {
    const other = { studentId: 4, finalResult: { status: 'complete' }, result: { score: 9 } }
    const current = {
        results: [earlier, other],
        checked: { 4: { level: 3, mark: 9 } },
        checks: { count: 0, byStudent: {} },
    }
    const remarked = { studentId: 3, finalResult: { status: 'complete', markingRoute: 'luna' } }
    const fetched = {
        results: [remarked, { ...other, result: { score: 1 } }],
        checked: { 4: { level: 1, mark: 1 } },
        checks: { count: 1, byStudent: { 3: ['borderline'] } },
    }
    const next = withNewResult(current, fetched, 3)
    assert.deepEqual(next.results, [remarked, other])
    assert.equal(next.results[1], other)                 // the other row is untouched
    assert.deepEqual(next.checked, { 4: { level: 3, mark: 9 } })
    assert.deepEqual(next.checks, fetched.checks)         // the new mark may need a check
})

test('a row missing from the new results is kept as it was', () => {
    const current = { results: [earlier], checked: {}, checks: null }
    assert.deepEqual(withNewResult(current, { results: [], checked: {}, checks: null }, 3).results, [earlier])
})

test('after a refresh, an Earlier mark row whose job is still active shows as retrying', () => {
    const jobs = [
        { studentId: 3, jobId: 'j2', status: 'marking' },
        { studentId: 4, jobId: 'j3', status: 'marking' },
        { studentId: 5, jobId: 'j4', status: 'complete' },
    ]
    assert.deepEqual(runningRetries([earlier, luna, offTask], jobs), { 3: { status: 'running', jobId: 'j2' } })
})
