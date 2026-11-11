// Mirror ai-service/security/ms_ocr_sanitisation.py for student OCR persisted
// before the new marking queue. Repeat to a fixed point: removing HTML can
// expose a delimiter-shaped string that was hidden from the first pass.
const DELIMITER = /<<<(?:END\\?_)?MARK\\?_SCHEME\\?_OCR\\?_[^>]+>>>/g
const CONTROL = /[\x00-\x08\x0B-\x1F\x7F]/g
const HTML_TAG = /<[^>]*>/g

function cleanOnce(text) {
    return text.replace(DELIMITER, '')
        .normalize('NFC')
        .replace(CONTROL, '')
        .replace(HTML_TAG, '')
}

export function cleanStudentOcr(text) {
    if (typeof text !== 'string') throw new TypeError('Student OCR must be text')
    let current = text
    for (let pass = 0; pass < 16; pass++) {
        const next = cleanOnce(current)
        if (next === current) return next
        current = next
    }
    throw new Error('Student OCR could not be cleaned to a stable value')
}
