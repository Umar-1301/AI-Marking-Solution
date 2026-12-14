// The student's words against an improved version, word by word. Used by the
// Feedback page's improvements view and the local batch report
// (backend/scripts/aggregator-report.mjs).

// Words, runs of whitespace, and single punctuation marks.
const DIFF_TOKEN = /\s+|[\p{L}\p{N}'’-]+|[^\s\p{L}\p{N}]/gu
export const wordCount = text => (text.match(/[\p{L}\p{N}]+/gu) ?? []).length

// "same" (kept), "cut" (removed) and "add" (new). A single shared word
// stranded between two edits is folded into one replacement, so a rewritten
// clause reads as one change rather than a scatter of fragments.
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

    // Fold, then regroup each run of edits as one cut followed by one add.
    const grouped = []
    let cut = ''
    let add = ''
    const flush = () => {
        if (cut) grouped.push({ type: 'cut', text: cut })
        if (add) grouped.push({ type: 'add', text: add })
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
    return grouped
}

// How many of the student's words a change keeps, of how many it touches.
export function keptWords(diff) {
    const kept = diff.filter(op => op.type === 'same').reduce((n, op) => n + wordCount(op.text), 0)
    const cut = diff.filter(op => op.type === 'cut').reduce((n, op) => n + wordCount(op.text), 0)
    return { kept, total: kept + cut }
}

export const percentKept = ({ kept, total }) => total ? Math.round(100 * kept / total) : 100
