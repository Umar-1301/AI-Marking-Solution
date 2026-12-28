// The student's words against an improved version, word by word. Used by the
// Feedback page's improvements view and the local batch report
// (backend/scripts/aggregator-report.mjs).

// Words, runs of whitespace, and single punctuation marks.
const DIFF_TOKEN = /\s+|[\p{L}\p{N}'’-]+|[^\s\p{L}\p{N}]/gu
export const wordCount = text => (text.match(/[\p{L}\p{N}]+/gu) ?? []).length

const isSpace = token => /^\s+$/.test(token)
const isPunctuation = token => !/[\p{L}\p{N}]/u.test(token) && !isSpace(token)
const normalise = word => word.toLowerCase().replace(/’/g, "'")

// Words students commonly mix up: swapping one for another in the same group
// is a grammar fix, not new content.
const MIX_UPS = [
    ['their', 'there', "they're"], ['its', "it's"], ['your', "you're"], ['of', 'have'],
    ['to', 'too'], ['then', 'than'], ['were', 'where'],
]
const MIX_UP_GROUP = new Map(MIX_UPS.flatMap((group, index) => group.map(word => [word, index])))

function editDistance(a, b) {
    let previous = Array.from({ length: b.length + 1 }, (_, j) => j)
    for (let i = 1; i <= a.length; i++) {
        const current = [i]
        for (let j = 1; j <= b.length; j++) {
            current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
        }
        previous = current
    }
    return previous[b.length]
}

// Is `to` the student's `from` with its spelling, capital letter or a common
// mix-up corrected? Short words (four letters or fewer) only by capital
// letter or mix-up: "felt" to "fell" is a different word, not a spelling.
// Longer words may differ by one letter in four ("extremly", "acheived").
function correctedWord(from, to) {
    const a = normalise(from)
    const b = normalise(to)
    if (a === b) return true
    if (MIX_UP_GROUP.has(a) && MIX_UP_GROUP.get(a) === MIX_UP_GROUP.get(b)) return true
    const longest = Math.max(a.length, b.length)
    return longest > 4 && editDistance(a, b) <= Math.floor(longest / 4)
}

// Tokens that line up in a correction: any space with any space, any
// punctuation mark with any other (a punctuation fix), a word with its
// corrected form.
function alignable(from, to) {
    if (isSpace(from) || isSpace(to)) return isSpace(from) && isSpace(to)
    if (isPunctuation(from) || isPunctuation(to)) return isPunctuation(from) && isPunctuation(to)
    return correctedWord(from, to)
}

const asChange = (cutText, addText) => [
    ...(cutText ? [{ type: 'cut', text: cutText }] : []),
    ...(addText ? [{ type: 'add', text: addText }] : []),
]
const hasWords = text => /[\p{L}\p{N}]/u.test(text)

// One removed-and-added run of the diff -> its ops. If it holds no
// corrections it stays one change, as before. Otherwise each correction
// becomes a "fix" ({ from, to }) and what lies between them a change, or a
// fix when it is punctuation only (a comma added, a full stop removed).
function splitRun(cutText, addText) {
    if (!hasWords(cutText + addText)) {
        return cutText.trim() || addText.trim()
            ? [{ type: 'fix', from: cutText, to: addText }]
            : asChange(cutText, addText)
    }
    const a = cutText.match(DIFF_TOKEN) ?? []
    const b = addText.match(DIFF_TOKEN) ?? []
    const longest = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1))
    for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) {
            longest[i][j] = alignable(a[i], b[j])
                ? longest[i + 1][j + 1] + 1 : Math.max(longest[i + 1][j], longest[i][j + 1])
        }
    }
    const pairs = []
    for (let i = 0, j = 0; i < a.length && j < b.length;) {
        if (alignable(a[i], b[j]) && longest[i][j] === longest[i + 1][j + 1] + 1) pairs.push([i++, j++])
        else if (longest[i + 1][j] >= longest[i][j + 1]) i++
        else j++
    }
    const corrections = pairs.filter(([i, j]) => a[i] !== b[j] && !isSpace(a[i]))
    if (corrections.length === 0) return asChange(cutText, addText)

    const out = []
    const between = (fromText, toText) => {
        if (!fromText && !toText) return
        if (hasWords(fromText + toText)) out.push(...asChange(fromText, toText))
        else out.push({ type: 'fix', from: fromText, to: toText })
    }
    let i = 0
    let j = 0
    for (const [pi, pj] of [...pairs, [a.length, b.length]]) {
        between(a.slice(i, pi).join(''), b.slice(j, pj).join(''))
        if (pi < a.length) {
            out.push(a[pi] === b[pj] || isSpace(a[pi])
                ? { type: 'same', text: b[pj] }
                : { type: 'fix', from: a[pi], to: b[pj] })
        }
        i = pi + 1
        j = pj + 1
    }
    return out
}

// "same" (kept), "cut" (removed), "add" (new) and "fix" ({ from, to }: a
// spelling, punctuation, capital-letter or common mix-up correction of the
// student's own words). A single shared word stranded between two edits is
// folded into one replacement, so a rewritten clause reads as one change
// rather than a scatter of fragments; corrections inside it are then shown
// on their own.
export function wordDiff(before, after) {
    const a = before.match(DIFF_TOKEN) ?? []
    const b = after.match(DIFF_TOKEN) ?? []
    const longest = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1))
    for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) {
            longest[i][j] = a[i] === b[j] ? longest[i + 1][j + 1] + 1 : Math.max(longest[i + 1][j], longest[i][j + 1])
        }
    }
    const ops = []
    const push = (type, text) => {
        const last = ops[ops.length - 1]
        if (last?.type === type) last.text += text
        else ops.push({ type, text })
    }
    let i = 0
    let j = 0
    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) {
            push('same', a[i++])
            j++
        } else if (longest[i + 1][j] >= longest[i][j + 1]) push('cut', a[i++])
        else push('add', b[j++])
    }
    while (i < a.length) push('cut', a[i++])
    while (j < b.length) push('add', b[j++])

    // Fold, then regroup each run of edits as one cut followed by one add,
    // with any corrections inside it shown on their own (splitRun).
    const grouped = []
    let cut = ''
    let add = ''
    const flush = () => {
        if (cut || add) grouped.push(...splitRun(cut, add))
        cut = add = ''
    }
    ops.forEach((op, k) => {
        const stranded = op.type === 'same' && k > 0 && k < ops.length - 1 && wordCount(op.text) < 2
        if (op.type === 'same' && !stranded) {
            flush()
            grouped.push({ ...op })
        } else if (stranded) {
            // Shared by both sides, so it belongs in the removed and the added text.
            cut += op.text
            add += op.text
        } else if (op.type === 'cut') cut += op.text
        else add += op.text
    })
    flush()
    // A correction can leave two kept stretches side by side: join them.
    return grouped.reduce((joined, op) => {
        const last = joined[joined.length - 1]
        if (op.type === 'same' && last?.type === 'same') last.text += op.text
        else joined.push(op)
        return joined
    }, [])
}

// How many of the student's words a change keeps, of how many it touches.
// A corrected word counts as kept: it is still the student's word.
export function keptWords(diff) {
    const count = type => diff.filter(op => op.type === type)
        .reduce((n, op) => n + wordCount(type === 'fix' ? op.from : op.text), 0)
    const kept = count('same') + count('fix')
    return { kept, total: kept + count('cut') }
}

export const percentKept = ({ kept, total }) => total ? Math.round(100 * kept / total) : 100
