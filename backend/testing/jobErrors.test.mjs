import test from 'node:test'
import assert from 'node:assert/strict'
import { teacherJobError } from '../src/services/jobErrors.js'

test("the worker's own messages are passed through as they are", () => {
    for (const message of [
        'Student file exceeds the 5 MB limit',
        'Student PDF must contain 1 to 5 pages',
        'Student file content does not match its declared type',
        'Empty student OCR text',
        'Student marking failed or timed out',
        'Previous model marking attempt stopped responding',
        'OCR could not read page 2 after 3 tries',
        'OCR could not read pages 1, 3 after 3 tries',
    ]) {
        assert.equal(teacherJobError(message), message)
    }
})

test('anything else, such as an upstream response, becomes the generic message', () => {
    for (const message of [
        'AI service /mark-with-ocr-text returned HTTP 500: {"detail":"Traceback ..."}',
        'AI service request failed: connect ECONNREFUSED 127.0.0.1:8000',
        'OCR could not read page 2 after 3 tries; extra text',
        '',
        null,
    ]) {
        assert.equal(teacherJobError(message), 'Marking failed after retries')
    }
})
