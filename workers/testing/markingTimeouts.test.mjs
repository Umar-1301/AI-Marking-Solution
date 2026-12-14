import test from 'node:test'
import assert from 'node:assert/strict'
import {
    MARKING_LEASE_SECONDS, MARKING_LOCK_RENEWAL_MS, MARKING_TIMEOUT_MS,
    MODEL_MARKING_CAPACITY_WAIT_MS, MODEL_MARKING_LEASE_SECONDS, MODEL_MARKING_LOCK_RENEWAL_MS, MODEL_MARKING_TIMEOUT_MS,
} from '../config/markingProcessing.js'

const MINUTE = 60 * 1000

test('a marking attempt has 15 minutes on both queues, enough for the Luna pipeline', () => {
    assert.equal(MARKING_LEASE_SECONDS, 15 * 60)
    assert.equal(MARKING_TIMEOUT_MS, 15 * MINUTE)
    assert.equal(MODEL_MARKING_LEASE_SECONDS, 15 * 60)
    assert.equal(MODEL_MARKING_TIMEOUT_MS, 15 * MINUTE)
})

test('Service Bus locks are renewed for longer than an attempt can run', () => {
    assert.equal(MARKING_LOCK_RENEWAL_MS, 25 * MINUTE)
    assert.equal(MODEL_MARKING_LOCK_RENEWAL_MS, 21 * MINUTE)
    assert.ok(MARKING_LOCK_RENEWAL_MS > MARKING_TIMEOUT_MS)
    assert.ok(MODEL_MARKING_LOCK_RENEWAL_MS > MODEL_MARKING_TIMEOUT_MS)
})

test('the lock outlasts a capacity wait plus a full attempt', () => {
    assert.equal(MODEL_MARKING_CAPACITY_WAIT_MS, 5 * MINUTE)
    assert.ok(MODEL_MARKING_LOCK_RENEWAL_MS >
        MODEL_MARKING_CAPACITY_WAIT_MS + MODEL_MARKING_TIMEOUT_MS)
})
