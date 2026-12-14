import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_FULL_SCHEME_OCR_BYTES, schemeTextForAi } from '../services/aiService.js'

test('scheme text over the field limit is dropped', () => {
    assert.equal(schemeTextForAi('a'.repeat(MAX_FULL_SCHEME_OCR_BYTES + 1)), '')
})

test('scheme text under the limit is unchanged', () => {
    assert.equal(schemeTextForAi('mark scheme'), 'mark scheme')
    assert.equal(schemeTextForAi(undefined), '')
})

test('the limit counts bytes, not characters', () => {
    const wide = '€'.repeat(Math.floor(MAX_FULL_SCHEME_OCR_BYTES / 3) + 1)
    assert.ok(wide.length < MAX_FULL_SCHEME_OCR_BYTES)
    assert.equal(schemeTextForAi(wide), '')
})
