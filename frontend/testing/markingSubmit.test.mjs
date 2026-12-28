// utils/markingSubmit.js: what the marking page shows when "Submit N
// students" is refused.
import test from 'node:test'
import assert from 'node:assert/strict'
import { afterSubmitError } from '../src/utils/markingSubmit.js'

const failure = (message, extra = {}) => Object.assign(new Error(message), extra)

test('a reached marking limit queues nothing: everyone stays uploaded and the message shows once', () => {
  const err = failure('You can submit work for marking 10 times an hour. Try again in 25 minutes.', { status: 429 })
  assert.deepEqual(afterSubmitError(err, [1, 2, 3]), {
    states: { 1: { status: 'uploaded' }, 2: { status: 'uploaded' }, 3: { status: 'uploaded' } },
    notice: 'You can submit work for marking 10 times an hour. Try again in 25 minutes.',
  })
})

test('a missing upload marks that student and leaves the rest uploaded, as before', () => {
  const err = failure('Student 2 has no saved upload', { status: 400, studentId: 2 })
  assert.deepEqual(afterSubmitError(err, [1, 2]), {
    states: { 1: { status: 'uploaded' }, 2: { status: 'uploadError', error: 'Student 2 has no saved upload' } },
    notice: null,
  })
})

test('any other failure marks every student failed with the message, as before', () => {
  const err = failure('Server error (502) — is the backend running?', { status: 502 })
  assert.deepEqual(afterSubmitError(err, [1, 2]), {
    states: {
      1: { status: 'failed', error: 'Server error (502) — is the backend running?' },
      2: { status: 'failed', error: 'Server error (502) — is the backend running?' },
    },
    notice: null,
  })
})
