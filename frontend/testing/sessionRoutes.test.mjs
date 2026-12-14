// Run with: node --test frontend/testing/sessionRoutes.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { feedbackBackPath, feedbackPath, uploadPageRedirect } from '../src/utils/sessionRoutes.js'

test('results opened from the upload page go back to the upload page', () => {
    assert.equal(feedbackPath(3314), '/student-feedback/3314')
    assert.equal(feedbackBackPath(3314), '/student-marking/3314')
})

test('results opened from Sessions go back to Sessions', () => {
    assert.equal(feedbackPath(3314, true), '/marking-sessions/3314')
    assert.equal(feedbackBackPath(3314, true), '/marking-sessions')
})

test('a marked session stays on the upload page, so failed work can be retried', () => {
    const marked = { question_confirmed: true, session_submitted_at: '2026-12-14T07:20:00Z',
        session_status: 'feedback_ready' }
    assert.equal(uploadPageRedirect(3314, marked), null)
    assert.equal(uploadPageRedirect(3314, { ...marked, session_status: 'needs_attention' }), null)
})

test('a session whose question is not confirmed yet goes to the question picker', () => {
    assert.equal(uploadPageRedirect(7, { question_confirmed: false, session_submitted_at: null }),
        '/select-question/7')
    // Handed in before confirmation existed: the upload page, as before.
    assert.equal(uploadPageRedirect(7, { question_confirmed: false, session_submitted_at: '2026-11-01' }), null)
})
