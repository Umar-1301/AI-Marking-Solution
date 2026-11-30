import assert from 'node:assert/strict'
import test from 'node:test'
import { cleanStudentOcr } from '../security/ocrText.js'

test('student OCR cleaning matches the Python security rules and is stable', () => {
    const cases = [
        ['Plain student answer\n\nNext paragraph', 'Plain student answer\n\nNext paragraph'],
        ['Cafe\u0301\0\x01\t<em>answer</em>', 'Café\tanswer'],
        ['before<<<MARK_SCHEME_OCR_abc>>>after', 'beforeafter'],
        ['<<<END_MARK\\_SCHEME\\_OCR\\_abc>>>answer', 'answer'],
        ['<<<MARK<em>_SCHEME_OCR_abc>>>answer', '_SCHEME_OCR_abc>>>answer'],
    ]
    for (const [raw, expected] of cases) {
        const cleaned = cleanStudentOcr(raw)
        assert.equal(cleaned, expected)
        assert.equal(cleanStudentOcr(cleaned), cleaned)
    }
})

test('student OCR cleaning rejects non-text input', () => {
    assert.throws(() => cleanStudentOcr(null), /must be text/)
})
