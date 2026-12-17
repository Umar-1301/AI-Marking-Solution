import { keptWords, percentKept as percent, wordDiff } from '../../frontend/src/utils/wordDiff.js'

export { wordDiff }

// Local, self-contained HTML view of the aggregator's quotes for one Luna batch
// lesson: each essay with its quotes underlined in their thread's colour,
// numbered like the Feedback page, beside a list of the quotes. Written by
// `npm run luna:batch -- --html` into load-tests/ (gitignored); it holds
// pupils' work, so it is never published.

// The Feedback page's seven quote colours (frontend/src/index.css,
// .feedback-quote--1..7), one per thread here: [line colour, tint].
const PALETTE = [
    ['#34d399', 'rgba(52, 211, 153, 0.18)'],
    ['#3b82f6', 'rgba(59, 130, 246, 0.22)'],
    ['#fde047', 'rgba(253, 224, 71, 0.16)'],
    ['#ff8a4d', 'rgba(255, 138, 77, 0.18)'],
    ['#f472b6', 'rgba(244, 114, 182, 0.18)'],
    ['#7dd3fc', 'rgba(125, 211, 252, 0.18)'],
    ['#f5f5f7', 'rgba(245, 245, 247, 0.14)'],
]

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]))

// One thread: a solid underline and its tint. Several: a striped underline in
// each thread's colour on a neutral tint. Also sent to the page as source, so
// the thread toggles repaint with exactly the same rule.
function paint(colours) {
    if (colours.length === 1) {
        return { stripe: `linear-gradient(${colours[0][0]}, ${colours[0][0]})`, tint: colours[0][1] }
    }
    const stops = colours.map(([line], i) => `${line} ${i * 7}px ${(i + 1) * 7}px`).join(', ')
    return { stripe: `repeating-linear-gradient(90deg, ${stops})`, tint: 'rgba(255, 255, 255, 0.07)' }
}

// The selected question's threads, in scheme order.
export function threadsFromExtraction(threadExtractionJson) {
    let objectives
    try {
        objectives = JSON.parse(threadExtractionJson)?.assessment_objectives
    } catch {
        return []
    }
    return Object.values(objectives ?? {}).flatMap(objective =>
        Object.entries(objective?.threads ?? {})
            .filter(([, thread]) => typeof thread?.thread_id === 'string')
            .map(([key, thread]) => ({ id: thread.thread_id, key, description: thread.thread_description ?? '' })))
}

// Each quote's first position in the essay, numbered in reading order. A
// quote that isn't in the text keeps start: null and goes last.
export function locateQuotes(text, evidence) {
    const located = (evidence ?? []).map(item => {
        const quote = typeof item?.quote === 'string' ? item.quote : ''
        const start = quote ? text.indexOf(quote) : -1
        return {
            quote,
            threadIds: Array.isArray(item?.thread_ids) ? item.thread_ids : [],
            start: start >= 0 ? start : null,
            end: start >= 0 ? start + quote.length : null,
        }
    })
    const found = located.filter(q => q.start !== null)
        .sort((a, b) => a.start - b.start || b.end - a.end)
    const missing = located.filter(q => q.start === null)
    return [...found, ...missing].map((q, index) => ({ ...q, number: index + 1 }))
}

// The essay cut at every quote boundary. Text pieces list every quote covering
// them (quotes can overlap); a marker follows the last piece of each quote.
export function essaySegments(text, located) {
    const found = located.filter(q => q.start !== null)
    const points = [...new Set([0, text.length, ...found.flatMap(q => [q.start, q.end])])]
        .sort((a, b) => a - b)
    const parts = []
    for (const [index, position] of points.entries()) {
        for (const quote of found.filter(q => q.end === position)) parts.push({ type: 'marker', quote })
        const next = points[index + 1]
        if (next === undefined) break
        parts.push({
            type: 'text',
            text: text.slice(position, next),
            quotes: found.filter(q => q.start <= position && q.end >= next),
        })
    }
    return parts
}

function renderEssay(studentIndex, text, located, threadIndex) {
    return essaySegments(text, located).map(part => {
        if (part.type === 'marker') {
            const indexes = part.quote.threadIds.map(id => threadIndex.get(id)).filter(i => i !== undefined)
            const [line] = PALETTE[(indexes[0] ?? 6) % PALETTE.length]
            return `<a class="marker" href="#s${studentIndex}-q${part.quote.number}" data-threads="${indexes.join(' ')}"` +
                ` style="--quote: ${line}" aria-label="Quote ${part.quote.number}">${part.quote.number}</a>`
        }
        if (!part.quotes.length) return escapeHtml(part.text)
        const indexes = [...new Set(part.quotes.flatMap(q =>
            q.threadIds.map(id => threadIndex.get(id)).filter(i => i !== undefined)))].sort((a, b) => a - b)
        const { stripe, tint } = indexes.length
            ? paint(indexes.map(i => PALETTE[i % PALETTE.length]))
            : paint([PALETTE[6]])
        const title = part.quotes.map(q => `Quote ${q.number}`).join(', ')
        return `<span class="hl" data-threads="${indexes.join(' ')}" style="--stripe: ${stripe}; --tint: ${tint}"` +
            ` title="${escapeHtml(title)}">${escapeHtml(part.text)}</span>`
    }).join('')
}

function threadChip(id, threadIndex, threads, level = null) {
    const index = threadIndex.get(id)
    if (index === undefined) return `<span class="chip chip--unknown">${escapeHtml(id)}</span>`
    const [line, tint] = PALETTE[index % PALETTE.length]
    const label = Number.isSafeInteger(level) ? `${threads[index].key} · L${level}` : threads[index].key
    return `<span class="chip" data-threads="${index}" style="--quote: ${line}; --quote-tint: ${tint}"` +
        ` title="${escapeHtml(threads[index].description)}">${escapeHtml(label)}</span>`
}

// The Luna aggregator's classification: portions in reading order that lie
// inside the essay and don't overlap, each evidence portion numbered.
function classifiedPortions(text, classification) {
    let cursor = 0
    let number = 0
    return (classification.portions ?? [])
        .filter(p => Number.isSafeInteger(p?.start) && Number.isSafeInteger(p?.end)
            && p.start >= 0 && p.start < p.end && p.end <= text.length)
        .sort((a, b) => a.start - b.start)
        .filter(p => {
            if (p.start < cursor) return false
            cursor = p.end
            return true
        })
        .map(p => {
            const matches = Array.isArray(p.matches) ? p.matches : []
            const evidence = p.kind === 'evidence' && matches.length > 0
            return {
                ...p,
                kind: evidence ? 'evidence' : p.kind === 'transitional' ? 'transitional' : 'unclassified',
                matches,
                threadIds: [...new Set(matches.map(m => m.thread_id))],
                quote: text.slice(p.start, p.end),
                ...(evidence ? { number: ++number } : {}),
            }
        })
}

// feedback.py's best quotes, keyed by where they sit in the essay. They are
// kept even when their feedback failed, so the choice can still be checked.
function bestExamples(aggregation) {
    const examples = Array.isArray(aggregation?.examples?.examples) ? aggregation.examples.examples : []
    return new Map(examples
        .filter(e => Number.isSafeInteger(e?.start) && Number.isSafeInteger(e?.end)
            && (typeof e.reason === 'string' || typeof e.what_works === 'string'))
        .map(e => [`${e.start}:${e.end}`, e]))
}

const TICK = '<svg class="works-mark" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.4"' +
    ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3.5 8.5 6.5 11.5 12.5 4.5"/></svg>'

const bestLine = (mark, label, text) => typeof text === 'string' && text.trim()
    ? `<p class="best-line">${mark}<span class="sr">${label}: </span>${escapeHtml(text)}</p>` : ''

// A chosen quote: what works, and why it shows the level. Batches before
// improvements moved to their own call also saved how to improve and an
// improved version per quote; those are still shown.
function renderBest(example) {
    const keys = Array.isArray(example.thread_keys) ? example.thread_keys.join(', ') : ''
    const improved = typeof example.improved_example === 'string' && example.improved_example.trim()
        ? `<div class="improved"><span class="improved-label">Improved version</span>` +
          `<p class="improved-text">${escapeHtml(example.improved_example)}</p></div>` : ''
    return '<div class="best">' +
        `<span class="best-label">Best example · <span class="best-keys">${escapeHtml(keys)}</span></span>` +
        bestLine(TICK, 'What works', example.what_works) +
        bestLine('<span class="improve-mark" aria-hidden="true"></span>', 'How to improve', example.how_to_improve) +
        improved +
        (typeof example.reason === 'string' && example.reason.trim()
            ? `<p class="best-reason">Chosen because: ${escapeHtml(example.reason)}</p>` : '') +
        '</div>'
}

// The marks in the Luna range for the teacher to pick from, each with its level.
function markOptions(improvements) {
    return (Array.isArray(improvements?.mark_options) ? improvements.mark_options : [])
        .filter(option => Number.isSafeInteger(option?.mark))
        .map(option => ({ mark: option.mark, level: Number.isSafeInteger(option.level) ? option.level : null }))
}

function renderPicker(options, pickedMark) {
    if (!options.length) return ''
    return '<div class="picker" role="group" aria-label="Mark to give"><span class="overview-label">Mark</span>' +
        options.map(option => `<button type="button" class="pick" data-level="${option.level ?? ''}"` +
            ` aria-pressed="${option.mark === pickedMark}">${option.mark}` +
            `${option.level === null ? '' : `<span class="pick-level">L${option.level}</span>`}</button>`).join('') +
        '</div>'
}

// The mark picker, then the "why" line and the comment on each skill, from
// the feedback call, above the essay as on the Feedback page.
function renderOverview(examples, threadIndex, threads, range = '', picker = '') {
    const complete = examples?.status === 'complete'
    // The range justification, when there is one, replaces the one-line summary.
    const marks = /^(\d+)–(\d+)/.exec(range)
    const rangeLabel = marks ? `Why ${marks[1]}–${marks[2]} marks` : 'Why this range'
    const why = !complete ? ''
        : typeof examples.range_feedback === 'string' && examples.range_feedback.trim()
            ? `<p class="overview-why"><span class="overview-label">${escapeHtml(rangeLabel)}</span>${escapeHtml(examples.range_feedback)}</p>`
            : typeof examples.level_summary === 'string' && examples.level_summary.trim()
                ? `<p class="overview-why"><span class="overview-label">Why this level</span>${escapeHtml(examples.level_summary)}</p>` : ''
    const comments = (complete && Array.isArray(examples.thread_comments) ? examples.thread_comments : [])
        .filter(item => typeof item?.comment === 'string' && item.comment.trim())
        .map(item => {
            const id = threads.find(thread => thread.key === item.thread_key)?.id
            const position = ['strongest', 'weakest'].includes(item.relative_position)
                ? `<span class="overview-position">${item.relative_position === 'strongest' ? 'Strongest' : 'Weakest'}</span>` : ''
            return `<li>${id ? threadChip(id, threadIndex, threads) : ''}${position}${escapeHtml(item.comment)}</li>`
        }).join('')
    return picker || why || comments
        ? `<div class="overview">${picker}${why}${comments ? `<ul class="overview-skills">${comments}</ul>` : ''}</div>`
        : ''
}

// One improvement target's changes that lie inside the essay and don't
// overlap, in reading order, each with its skills' thread indexes.
function placedChanges(text, target, threads, threadIndex) {
    let cursor = 0
    return (Array.isArray(target?.changes) ? target.changes : [])
        .filter(c => Number.isSafeInteger(c?.start) && Number.isSafeInteger(c?.end)
            && c.start >= 0 && c.start < c.end && c.end <= text.length && typeof c.improved === 'string')
        .sort((a, b) => a.start - b.start)
        .filter(c => {
            if (c.start < cursor) return false
            cursor = c.end
            return true
        })
        .map((c, index) => {
            const ids = (Array.isArray(c.thread_keys) ? c.thread_keys : [])
                .map(key => threads.find(thread => thread.key === key)?.id).filter(Boolean)
            const indexes = [...new Set(ids.map(id => threadIndex.get(id)))].sort((a, b) => a - b)
            const original = text.slice(c.start, c.end)
            const diff = wordDiff(original, c.improved)
            return { ...c, number: index + 1, ids, indexes, original, diff, words: keptWords(diff) }
        })
}

// As the Feedback page draws it (frontend LunaImprovements.jsx): a "fix"
// (spelling, punctuation, capital letter, common mix-up) is green and dotted,
// apart from additions.
export function renderDiff(diff) {
    return diff.map(op => op.type === 'same' ? escapeHtml(op.text)
        : op.type === 'cut' ? `<del class="cut">${escapeHtml(op.text)}</del>`
            : op.type === 'add' ? `<ins class="add">${escapeHtml(op.text)}</ins>`
                : (op.from ? `<del class="cut">${escapeHtml(op.from)}</del>` : '')
                    + (op.to ? `<ins class="fix">${escapeHtml(op.to)}</ins>` : '')).join('')
}

function renderChangedEssay(studentIndex, level, text, changes) {
    let cursor = 0
    let html = ''
    for (const change of changes) {
        html += escapeHtml(text.slice(cursor, change.start))
        const { stripe, tint } = paint((change.indexes.length ? change.indexes : [6]).map(i => PALETTE[i % PALETTE.length]))
        const [line] = PALETTE[(change.indexes[0] ?? 6) % PALETTE.length]
        html += `<span class="change" data-threads="${change.indexes.join(' ')}" style="--stripe: ${stripe}; --tint: ${tint}">` +
            `${renderDiff(change.diff)}</span>` +
            `<a class="marker" href="#s${studentIndex}-t${level}-c${change.number}" data-threads="${change.indexes.join(' ')}"` +
            ` style="--quote: ${line}" aria-label="Change ${change.number}">${change.number}</a>`
        cursor = change.end
    }
    return html + escapeHtml(text.slice(cursor))
}

function renderChangeList(studentIndex, level, changes, threads, threadIndex) {
    if (!changes.length) return '<p class="empty">No changes suggested.</p>'
    const kept = changes.reduce((sum, change) => ({ kept: sum.kept + change.words.kept, total: sum.total + change.words.total }),
        { kept: 0, total: 0 })
    return `<p class="change-summary">${changes.length} ${changes.length === 1 ? 'change' : 'changes'} · ` +
        `${percent(kept)}% of the student's words kept</p>` +
        `<ol class="quote-list change-list">${changes.map(change => {
            const { stripe, tint } = paint((change.indexes.length ? change.indexes : [6]).map(i => PALETTE[i % PALETTE.length]))
            const [line] = PALETTE[(change.indexes[0] ?? 6) % PALETTE.length]
            return `<li id="s${studentIndex}-t${level}-c${change.number}" data-threads="${change.indexes.join(' ')}"` +
                ` style="--quote: ${line}; --stripe: ${stripe}; --tint: ${tint}">` +
                `<span class="number">${change.number}</span><div class="quote-body">` +
                `<span class="chips">${change.ids.map(id => threadChip(id, threadIndex, threads)).join('')}</span>` +
                `<p class="change-diff">${renderDiff(change.diff)}</p>` +
                `<p class="change-kept">Keeps ${percent(change.words)}% of the student's words</p>` +
                (typeof change.reason === 'string' && change.reason.trim()
                    ? `<p class="best-reason">Why: ${escapeHtml(change.reason)}</p>` : '') +
                '</div></li>'
        }).join('')}</ol>`
}

// The improvements view: one panel per target, the one for the picked
// mark's level shown; a level with none gets the reason instead.
function renderImprovements(studentIndex, text, improvements, pickedLevel, threads, threadIndex) {
    const targets = (Array.isArray(improvements.targets) ? improvements.targets : [])
        .filter(t => Number.isSafeInteger(t?.from_level) && Number.isSafeInteger(t?.to_level))
    const shown = targets.find(t => t.from_level === pickedLevel)
    const panels = targets.map(target => {
        const label = `Improvements to L${target.to_level}`
        let body
        if (target.status !== 'complete') {
            body = `<p class="notice">${escapeHtml(`${label} failed: ${target.reason ?? ''}`)}</p>`
        } else {
            const changes = placedChanges(text, target, threads, threadIndex)
            const dropped = Number.isSafeInteger(target.dropped) && target.dropped > 0
                ? `<p class="notice">${target.dropped} ${target.dropped === 1 ? 'change' : 'changes'} dropped (not found in the essay, or not usable)</p>` : ''
            body = dropped + '<div class="layout">' +
                `<div class="essay"><div class="prose">${renderChangedEssay(studentIndex, target.from_level, text, changes)}</div></div>` +
                `<aside class="panel" aria-label="${escapeHtml(label)}"><h3 class="panel-heading">${escapeHtml(label)}</h3>` +
                `${renderChangeList(studentIndex, target.from_level, changes, threads, threadIndex)}</aside></div>`
        }
        return `<div class="target" data-from-level="${target.from_level}" data-label="${escapeHtml(label)}"${target === shown ? '' : ' hidden'}>${body}</div>`
    }).join('')
    const none = `<div class="target" data-from-level="" data-label="Improvements"${shown ? ' hidden' : ''}>` +
        `<p class="notice">${escapeHtml(improvements.status === 'complete'
            ? 'No improvements for this mark: there is no band above it.' : improvements.reason ?? 'No improvements were saved.')}</p></div>`
    return { html: panels + none, label: shown ? `Improvements to L${shown.to_level}` : 'Improvements' }
}

function renderClassifiedEssay(studentIndex, text, portions, threadIndex, best = new Map()) {
    let cursor = 0
    let html = ''
    for (const portion of portions) {
        html += escapeHtml(text.slice(cursor, portion.start))
        const body = escapeHtml(portion.quote)
        if (portion.kind === 'transitional') {
            html += `<span class="tr" title="Transitional">${body}</span>`
        } else if (portion.kind === 'unclassified') {
            html += `<span class="uc" title="Not classified by Luna">${body}</span>`
        } else {
            const indexes = [...new Set(portion.threadIds.map(id => threadIndex.get(id))
                .filter(i => i !== undefined))].sort((a, b) => a - b)
            const { stripe, tint } = paint((indexes.length ? indexes : [6]).map(i => PALETTE[i % PALETTE.length]))
            const [line] = PALETTE[(indexes[0] ?? 6) % PALETTE.length]
            const isBest = best.has(`${portion.start}:${portion.end}`)
            html += `<span class="hl${isBest ? ' is-best' : ''}" data-threads="${indexes.join(' ')}"` +
                ` style="--stripe: ${stripe}; --tint: ${tint}" title="Quote ${portion.number}">${body}</span>` +
                `<a class="marker${isBest ? ' marker--best' : ''}" href="#s${studentIndex}-q${portion.number}"` +
                ` data-threads="${indexes.join(' ')}"` +
                ` style="--quote: ${line}" aria-label="Quote ${portion.number}">${portion.number}</a>`
        }
        cursor = portion.end
    }
    return html + escapeHtml(text.slice(cursor))
}

function renderStudent(student, studentIndex, threads, threadIndex) {
    const aggregation = student.aggregation
    const complete = aggregation?.status === 'complete' && Array.isArray(aggregation.result?.evidence)
    const text = typeof student.text === 'string' ? student.text : ''
    // Newer batches classify the whole essay; older ones saved quotes only.
    const classification = complete && Array.isArray(aggregation.classification?.portions)
        ? aggregation.classification : null
    const portions = classification ? classifiedPortions(text, classification) : null
    const located = portions ? portions.filter(p => p.kind === 'evidence')
        : complete ? locateQuotes(text, aggregation.result.evidence) : []
    const best = portions ? bestExamples(aggregation) : new Map()
    const bestFor = q => best.get(`${q.start}:${q.end}`)
    // The mark picker starts at Luna's middle mark (or the range's first), and
    // shows the improvements for that mark's level.
    const improvements = text && aggregation?.improvements && typeof aggregation.improvements === 'object'
        ? aggregation.improvements : null
    const options = improvements ? markOptions(improvements) : []
    const mid = Number(/mid (\d+)/.exec(String(student.range ?? ''))?.[1])
    const picked = options.find(option => option.mark === mid) ?? options[0] ?? null
    const improved = improvements
        ? renderImprovements(studentIndex, text, improvements, picked?.level ?? null, threads, threadIndex) : null

    const tags = []
    if (aggregation?.status === 'skipped') tags.push('<span class="tag">Aggregator skipped</span>')
    else if (aggregation?.status === 'failed') tags.push('<span class="tag tag--wrong">Aggregator failed</span>')
    else if (!complete) tags.push('<span class="tag">No aggregator result</span>')
    if (complete && located.length === 0) tags.push('<span class="tag">No quotes</span>')
    const dropped = aggregation?.dropped_quotes
    if (Number.isSafeInteger(dropped) && dropped > 0) {
        tags.push(`<span class="tag tag--check">${dropped} dropped</span>`)
    }

    const counts = threads.map((thread, index) => {
        const total = located.filter(q => q.threadIds.includes(thread.id)).length
        const [line, tint] = PALETTE[index % PALETTE.length]
        return `<span class="count-chip" data-threads="${index}" style="--quote: ${line}; --quote-tint: ${tint}"` +
            ` title="${escapeHtml(thread.description)}"><b>${escapeHtml(thread.key)}</b> ${total}</span>`
    }).join('')

    let notice = complete ? '' : `<p class="notice">${escapeHtml(
        aggregation?.reason ?? 'No aggregator result was saved for this student.')}</p>`
    if (portions) {
        const levels = (classification.levels ?? []).filter(Number.isSafeInteger)
        const levelText = levels.length === 1 ? `Level ${levels[0]}`
            : levels.length ? `Levels ${levels[0]}–${levels[levels.length - 1]}` : 'the Luna range'
        const kinds = portions.map(p => p.kind)
        const bestCount = located.filter(bestFor).length
        const examples = aggregation.examples
        const examplesText = examples?.status === 'complete'
            ? ` · ${bestCount} chosen ${bestCount === 1 ? 'quote' : 'quotes'}`
            : examples?.status ? ` · Chosen quotes ${escapeHtml(examples.status)}: ${escapeHtml(examples.reason ?? '')}` : ''
        notice = `<p class="notice">Classified against ${escapeHtml(levelText)} · ` +
            `${kinds.filter(k => k === 'evidence').length} evidence · ` +
            `${kinds.filter(k => k === 'transitional').length} transitional · ` +
            `${kinds.filter(k => k === 'unclassified').length} unclassified${examplesText}</p>`
    }
    const quoteList = located.length
        ? `<ol class="quote-list">${located.map(q => {
            // Thread order, as in the essay, so a quote's number has the same colour in both.
            const indexes = q.threadIds.map(id => threadIndex.get(id)).filter(i => i !== undefined)
                .sort((a, b) => a - b)
            const order = id => threadIndex.get(id) ?? threads.length
            const [line] = PALETTE[(indexes[0] ?? 6) % PALETTE.length]
            const example = bestFor(q)
            const whatWorks = example ? renderBest(example) : ''
            return `<li id="s${studentIndex}-q${q.number}"${example ? ' class="is-best"' : ''}` +
                ` data-threads="${indexes.join(' ')}" style="--quote: ${line}">` +
                `<span class="number">${q.number}</span>` +
                `<div class="quote-body"><span class="chips">${(q.matches
                    ? [...q.matches].sort((a, b) => order(a.thread_id) - order(b.thread_id) || a.level - b.level)
                        .map(m => threadChip(m.thread_id, threadIndex, threads, m.level))
                    : [...q.threadIds].sort((a, b) => order(a) - order(b))
                        .map(id => threadChip(id, threadIndex, threads))).join('')}</span>` +
                `<p class="quote-text">${escapeHtml(q.quote)}</p>` + whatWorks +
                (q.start === null ? '<p class="quote-missing">Not found in the saved essay text</p>' : '') +
                '</div></li>'
        }).join('')}</ol>`
        : '<p class="empty">No quotes to show.</p>'

    return `<details class="row">
  <summary class="row-toggle">
    <span class="who"><span class="name">${escapeHtml(student.name)}</span>${tags.length ? `<span class="tags">${tags.join('')}</span>` : ''}</span>
    <span class="counts">${complete ? counts : ''}</span>
    <span class="stat stat--quotes"><span class="stat-label">Quotes</span><span class="stat-value">${complete ? located.length : '—'}</span></span>
    <span class="stat"><span class="stat-label">Holistic</span><span class="stat-value">${escapeHtml(student.holistic ?? '—')}</span></span>
    <span class="stat"><span class="stat-label">Luna</span><span class="stat-value">${escapeHtml(student.range ?? '—')}</span></span>
    <span class="stat stat--actual"><span class="stat-label">Actual</span><span class="stat-value">${escapeHtml(student.actual ?? '—')}</span></span>
    <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
  </summary>
  <div class="row-body">
    ${notice}
    ${portions || improved ? renderOverview(aggregation.examples, threadIndex, threads, String(student.range ?? ''),
        renderPicker(options, picked?.mark ?? null)) : ''}
    ${improved ? '<div class="views" role="group" aria-label="View">' +
        '<button type="button" class="view-tab" data-view="strengths" aria-pressed="true">What went well</button>' +
        `<button type="button" class="view-tab" data-view="improvements" aria-pressed="false">${escapeHtml(improved.label)}</button>` +
        '</div>' : ''}
    ${improved ? '<div class="view" data-view="strengths">' : ''}
    <div class="layout">
      <div class="essay">${text ? `<div class="prose">${portions
        ? renderClassifiedEssay(studentIndex, text, portions, threadIndex, best)
        : renderEssay(studentIndex, text, located, threadIndex)}</div>`
        : '<p class="empty">No saved essay text.</p>'}</div>
      <aside class="panel" aria-label="Quotes for ${escapeHtml(student.name)}">
        <h3 class="panel-heading">Quotes</h3>
        ${quoteList}
      </aside>
    </div>
    ${improved ? `</div><div class="view" data-view="improvements" hidden>${improved.html}</div>` : ''}
  </div>
</details>`
}

const STYLES = `
:root {
  --bg: #1a1a1d; --card: #232326; --card-raised: #2a2a2e;
  --border: rgba(255, 255, 255, 0.08); --border-hover: rgba(255, 255, 255, 0.18);
  --accent: #ff5a1f; --accent-2: #ff8a4d; --accent-soft: rgba(255, 90, 31, 0.14);
  --text-primary: #ffffff; --text-secondary: #c7c7cc; --text-muted: #86868b;
  --success: #34d399; --warning: #fbbf24; --error: #f87171; --error-bg: rgba(248, 113, 113, 0.1); --error-border: rgba(248, 113, 113, 0.3);
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text-primary); font-family: 'Sora', system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
.page { max-width: 1120px; margin: 0 auto; padding: 40px 24px 64px; }
.topbar { text-align: center; margin-bottom: 24px; }
.heading { margin: 0; font-family: 'Fraunces', Georgia, serif; font-optical-sizing: auto; font-size: 1.75rem; font-weight: 600; letter-spacing: -0.01em; }
.count { margin: 6px 0 0; font-size: 0.75rem; color: var(--text-muted); font-variant-numeric: tabular-nums; }
.key { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px 10px; margin-bottom: 8px; }
.thread-toggle { display: inline-flex; align-items: center; gap: 8px; padding: 6px 12px 6px 8px; border: 1px solid var(--border-hover); border-radius: 99px; background: var(--card); color: var(--text-secondary); font: inherit; font-size: 0.78rem; cursor: pointer; }
.thread-toggle[aria-pressed="true"] { border-color: var(--quote); background: var(--quote-tint); color: var(--text-primary); }
.thread-toggle[aria-pressed="false"] { opacity: 0.55; }
.thread-key { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; border-radius: 50%; background: var(--quote); color: var(--bg); font-weight: 700; font-size: 0.7rem; }
.thread-total { color: var(--text-muted); font-variant-numeric: tabular-nums; }
.key-note { margin: 0 0 24px; text-align: center; font-size: 0.72rem; color: var(--text-muted); }
.stripe-sample { display: inline-block; width: 28px; height: 3px; margin: 0 4px 3px 0; vertical-align: middle; border-radius: 2px; }
.list { display: flex; flex-direction: column; gap: 10px; }
.row { border: 1px solid var(--border); border-radius: 16px; background: var(--card); }
.row[open], .row:hover { border-color: var(--border-hover); }
.row-toggle { display: grid; grid-template-columns: 180px minmax(0, 1fr) 64px 72px 120px 64px 18px; align-items: center; gap: 16px; padding: 18px 22px 18px 24px; cursor: pointer; list-style: none; }
.row-toggle::-webkit-details-marker { display: none; }
.row-toggle:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 16px; }
.who { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.name { font-size: 1rem; font-weight: 600; }
.tags { display: flex; flex-wrap: wrap; gap: 6px; }
.tag { padding: 2px 9px; border: 1px solid var(--border-hover); border-radius: 99px; font-size: 0.7rem; font-weight: 600; white-space: nowrap; color: var(--text-secondary); background: rgba(255, 255, 255, 0.04); }
.tag--check { color: var(--warning); background: rgba(251, 191, 36, 0.12); border-color: rgba(251, 191, 36, 0.35); }
.tag--wrong { color: var(--error); background: var(--error-bg); border-color: var(--error-border); }
.counts { display: flex; flex-wrap: wrap; gap: 6px; padding-left: 16px; border-left: 1px solid var(--border); }
.count-chip { padding: 3px 9px; border: 1px solid var(--quote); border-radius: 99px; background: var(--quote-tint); font-size: 0.72rem; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
.count-chip b { color: var(--quote); }
.stat { display: flex; flex-direction: column; align-items: flex-end; gap: 2px; }
.stat-label { font-size: 0.66rem; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--text-muted); }
.stat-value { font-size: 0.95rem; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
.stat--actual .stat-value { color: var(--accent-2); }
.chevron { width: 18px; height: 18px; color: var(--text-muted); transition: transform 0.2s; }
.row[open] .chevron { transform: rotate(180deg); }
.row-body { padding: 20px 24px 28px; border-top: 1px solid var(--border); }
.notice { margin: 0 0 16px; padding: 10px 14px; border: 1px solid var(--border-hover); border-radius: 10px; font-size: 0.82rem; color: var(--text-secondary); }
.layout { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 32px; align-items: start; }
.essay { padding: 4px 0 0 12px; }
.prose { max-width: 34em; font-family: 'Fraunces', Georgia, serif; font-optical-sizing: auto; font-size: 1.05rem; line-height: 1.95; color: rgba(255, 255, 255, 0.92); white-space: pre-line; overflow-wrap: anywhere; }
.hl { padding: 1px 0 3px; border-radius: 3px; background-color: var(--tint); background-image: var(--stripe); background-size: 100% 2px; background-position: 0 100%; background-repeat: no-repeat; -webkit-box-decoration-break: clone; box-decoration-break: clone; }
.hl.off { background: none; }
.tr { color: var(--text-muted); text-decoration: underline dotted rgba(255, 255, 255, 0.35); text-underline-offset: 5px; }
.uc { text-decoration: underline wavy var(--error); text-decoration-thickness: 1px; text-underline-offset: 5px; }
.sample-tr { color: var(--text-muted); text-decoration: underline dotted rgba(255, 255, 255, 0.35); text-underline-offset: 4px; }
.sample-uc { text-decoration: underline wavy var(--error); text-underline-offset: 4px; }
.marker, .number { display: inline-flex; align-items: center; justify-content: center; border-radius: 50%; background: var(--quote); color: var(--bg); font-family: 'Sora', sans-serif; font-weight: 700; line-height: 1; text-decoration: none; }
.marker { width: 18px; height: 18px; margin: 0 1px 0 5px; font-size: 0.66rem; vertical-align: 2px; }
.number { flex: none; width: 22px; height: 22px; font-size: 0.7rem; }
.marker.is-dim, li.is-dim, .count-chip.is-dim, .chip.is-dim { opacity: 0.25; }
.marker--best { box-shadow: 0 0 0 2px var(--card), 0 0 0 4px var(--quote); }
.quote-list li.is-best { box-shadow: inset 3px 0 0 var(--quote); background: rgba(255, 255, 255, 0.03); }
.best { margin-top: 8px; display: flex; flex-direction: column; gap: 6px; }
.best-label { font-size: 0.64rem; font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; color: var(--quote); }
.best-line { display: flex; gap: 8px; margin: 0; font-size: 0.8rem; line-height: 1.5; color: var(--text-primary); }
.works-mark { flex: none; width: 14px; height: 14px; margin-top: 3px; color: var(--success); }
.improve-mark { flex: none; width: 3px; margin: 3px 5px 3px 6px; border-radius: 2px; background: var(--accent); }
.improved { margin-top: 2px; padding: 8px 10px; border-left: 2px solid var(--accent-2); border-radius: 0 8px 8px 0; background: var(--accent-soft); }
.improved-label { display: block; margin-bottom: 2px; font-size: 0.64rem; font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; color: var(--accent-2); }
.improved-text { margin: 0; font-family: 'Fraunces', Georgia, serif; font-size: 0.88rem; line-height: 1.5; color: var(--text-primary); }
.best-reason { margin: 0; font-size: 0.72rem; line-height: 1.45; color: var(--text-muted); }
.views { display: flex; gap: 6px; margin: 0 0 16px; }
.view-tab { padding: 6px 14px; border: 1px solid var(--border-hover); border-radius: 99px; background: var(--card); color: var(--text-secondary); font: inherit; font-size: 0.8rem; font-weight: 600; cursor: pointer; }
.view-tab[aria-pressed="true"] { border-color: var(--text-secondary); background: var(--card-raised); color: var(--text-primary); }
.view-tab:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.view[hidden], .target[hidden] { display: none; }
.add { padding: 1px 0 3px; border-radius: 3px; text-decoration: none; color: var(--text-primary); background-color: var(--tint); background-image: var(--stripe); background-size: 100% 2px; background-position: 0 100%; background-repeat: no-repeat; -webkit-box-decoration-break: clone; box-decoration-break: clone; }
.cut { color: var(--text-muted); text-decoration: line-through; text-decoration-color: rgba(255, 255, 255, 0.45); }
.cut + .add { margin-left: 0.25em; }
.fix { color: var(--text-primary); text-decoration: underline dotted rgba(52, 211, 153, 0.95); text-decoration-thickness: 2px; text-underline-offset: 4px; background: rgba(52, 211, 153, 0.12); }
.cut + .fix { margin-left: 0.15em; }
.change-summary { margin: -4px 0 12px; font-size: 0.72rem; color: var(--text-muted); font-variant-numeric: tabular-nums; }
.change-diff { margin: 2px 0 0; overflow-wrap: anywhere; font-family: 'Fraunces', Georgia, serif; font-size: 0.9rem; line-height: 1.55; color: var(--text-secondary); }
.change-kept { margin: 4px 0 0; font-size: 0.7rem; color: var(--text-muted); font-variant-numeric: tabular-nums; }
.picker { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 0 0 12px; }
.picker .overview-label { display: inline; margin: 0 6px 0 0; }
.pick { display: inline-flex; align-items: baseline; gap: 5px; padding: 4px 12px; border: 1px solid var(--border-hover); border-radius: 99px; background: var(--card); color: var(--text-secondary); font: inherit; font-size: 0.85rem; font-weight: 600; font-variant-numeric: tabular-nums; cursor: pointer; }
.pick[aria-pressed="true"] { border-color: var(--accent); background: var(--accent-soft); color: var(--text-primary); }
.pick:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.pick-level { font-size: 0.68rem; color: var(--text-muted); }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.overview { margin: 0 0 18px; padding: 12px 16px; border: 1px solid var(--border); border-radius: 12px; background: var(--card-raised); }
.overview-why { margin: 0; font-size: 0.86rem; line-height: 1.5; color: var(--text-primary); }
.overview-label { display: block; margin-bottom: 2px; font-size: 0.64rem; font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; color: var(--text-muted); }
.overview-skills { margin: 10px 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; font-size: 0.8rem; line-height: 1.5; color: var(--text-secondary); }
.overview-skills li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; }
.overview-position { font-weight: 700; color: var(--text-primary); }
.best-toggle { display: inline-flex; align-items: center; gap: 8px; padding: 6px 14px 6px 10px; border: 1px solid var(--border-hover); border-radius: 99px; background: var(--card); color: var(--text-secondary); font: inherit; font-size: 0.78rem; cursor: pointer; }
.best-toggle[aria-pressed="true"] { border-color: var(--accent); background: var(--accent-soft); color: var(--text-primary); }
.best-star { color: var(--accent-2); }
.best-keys { text-transform: none; }
.best-only .hl:not(.is-best) { background: none !important; }
.best-only .marker:not(.marker--best) { display: none; }
.best-only .quote-list li:not(.is-best) { display: none; }
.panel { position: sticky; top: 16px; max-height: calc(100vh - 32px); overflow: auto; padding: 16px; border: 1px solid var(--border); border-radius: 14px; background: var(--card-raised); }
.panel-heading { margin: 0 0 12px; font-size: 0.72rem; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--text-muted); }
.quote-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 12px; }
.quote-list li { display: flex; gap: 10px; padding: 8px; border-radius: 10px; scroll-margin-top: 16px; }
.quote-list li:target { background: var(--accent-soft); }
.quote-body { min-width: 0; }
.chips { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 4px; }
.chip { padding: 1px 8px; border: 1px solid var(--quote); border-radius: 99px; background: var(--quote-tint); color: var(--quote); font-size: 0.68rem; font-weight: 700; }
.chip--unknown { border-color: var(--border-hover); background: none; color: var(--text-muted); }
.quote-text { margin: 0; font-family: 'Fraunces', Georgia, serif; font-size: 0.9rem; line-height: 1.5; color: var(--text-secondary); }
.quote-missing { margin: 4px 0 0; font-size: 0.72rem; color: var(--warning); }
.empty { margin: 0; font-size: 0.85rem; color: var(--text-muted); }
.footnote { margin-top: 24px; text-align: center; font-size: 0.72rem; color: var(--text-muted); }
@media (max-width: 900px) {
  .row-toggle { grid-template-columns: 1fr auto auto auto 18px; }
  .counts, .stat--quotes { display: none; }
  .layout { grid-template-columns: 1fr; }
  .panel { position: static; max-height: none; }
}
@media (prefers-reduced-motion: reduce) { .chevron { transition: none; } }
`

function pageScript() {
    const active = new Set(COLOURS.map((_, index) => String(index)))
    const refresh = () => {
        for (const el of document.querySelectorAll('[data-threads]')) {
            const on = el.dataset.threads.split(' ').filter(index => active.has(index))
            if (el.classList.contains('hl')) {
                el.classList.toggle('off', on.length === 0)
                if (on.length) {
                    const { stripe, tint } = paint(on.map(index => COLOURS[index]))
                    el.style.setProperty('--stripe', stripe)
                    el.style.setProperty('--tint', tint)
                }
            } else {
                el.classList.toggle('is-dim', on.length === 0)
                // A quote's number takes the colour of its first thread still shown.
                if (on.length && (el.classList.contains('marker') || el.tagName === 'LI')) {
                    el.style.setProperty('--quote', COLOURS[on[0]][0])
                }
            }
        }
    }
    for (const button of document.querySelectorAll('.thread-toggle')) {
        button.addEventListener('click', () => {
            const thread = button.dataset.thread
            if (active.has(thread)) active.delete(thread)
            else active.add(thread)
            button.setAttribute('aria-pressed', String(active.has(thread)))
            refresh()
        })
    }
    for (const button of document.querySelectorAll('.best-toggle')) {
        button.addEventListener('click', () => {
            const on = document.body.classList.toggle('best-only')
            button.setAttribute('aria-pressed', String(on))
        })
    }
    // The mark picker shows the improvements for the picked mark's level, or
    // the reason there are none, and names them on the view switch.
    for (const button of document.querySelectorAll('.pick')) {
        button.addEventListener('click', () => {
            const body = button.closest('.row-body')
            for (const other of body.querySelectorAll('.pick')) {
                other.setAttribute('aria-pressed', String(other === button))
            }
            const targets = [...body.querySelectorAll('.target')]
            const shown = targets.find(target => target.dataset.fromLevel === button.dataset.level)
                ?? targets.find(target => target.dataset.fromLevel === '')
            for (const target of targets) target.hidden = target !== shown
            const tab = body.querySelector('.view-tab[data-view="improvements"]')
            if (tab && shown) tab.textContent = shown.dataset.label
        })
    }
    for (const button of document.querySelectorAll('.view-tab')) {
        button.addEventListener('click', () => {
            const body = button.closest('.row-body')
            for (const other of body.querySelectorAll('.view-tab')) {
                other.setAttribute('aria-pressed', String(other === button))
            }
            for (const view of body.querySelectorAll('.view')) view.hidden = view.dataset.view !== button.dataset.view
        })
    }
}

export function renderAggregatorReport({ lessonId, threads, students }) {
    const threadIndex = new Map(threads.map((thread, index) => [thread.id, index]))
    const totals = threads.map(thread => students.reduce((sum, student) => {
        const evidence = student.aggregation?.status === 'complete' ? student.aggregation.result?.evidence ?? [] : []
        return sum + evidence.filter(item => item?.thread_ids?.includes(thread.id)).length
    }, 0))
    const quoteTotal = students.reduce((sum, student) =>
        sum + (student.aggregation?.status === 'complete' ? student.aggregation.result?.evidence?.length ?? 0 : 0), 0)
    const toggles = threads.map((thread, index) => {
        const [line, tint] = PALETTE[index % PALETTE.length]
        return `<button type="button" class="thread-toggle" data-thread="${index}" aria-pressed="true"` +
            ` style="--quote: ${line}; --quote-tint: ${tint}"><span class="thread-key">${escapeHtml(thread.key)}</span>` +
            `${escapeHtml(thread.description)} <span class="thread-total">${totals[index]}</span></button>`
    }).join('')
    const sampleStripe = threads.length > 1
        ? paint(threads.slice(0, 3).map((_, index) => PALETTE[index])).stripe : null
    const colours = JSON.stringify(threads.map((_, index) => PALETTE[index % PALETTE.length])).replace(/</g, '\\u003c')
    const scripts = students.length
    const anyBest = students.some(student => bestExamples(student.aggregation).size > 0)
    const bestToggle = anyBest
        ? '<button type="button" class="best-toggle" aria-pressed="false"><span class="best-star" aria-hidden="true">★</span>Chosen quotes only</button>'
        : ''

    return `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'unsafe-inline'">
<title>Aggregator quotes · Lesson ${escapeHtml(lessonId)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500;9..144,600&family=Sora:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>${STYLES}</style>
</head>
<body>
<main class="page">
  <header class="topbar">
    <h1 class="heading">Aggregator quotes</h1>
    <p class="count">Lesson ${escapeHtml(lessonId)} · ${scripts} ${scripts === 1 ? 'script' : 'scripts'} · ${quoteTotal} quotes</p>
  </header>
  <div class="key" role="group" aria-label="Threads: select to show or hide">${toggles}${bestToggle}</div>
  <p class="key-note">Select a thread to show or hide it.${sampleStripe
        ? ` <span class="stripe-sample" style="background: ${sampleStripe}"></span>Striped: one quote tagged to several threads.` : ''}
    <span class="sample-tr">Transitional</span> · <span class="sample-uc">Not classified by Luna</span></p>
  <div class="list">
${students.map((student, index) => renderStudent(student, index, threads, threadIndex)).join('\n')}
  </div>
  <p class="footnote">Local report. It contains pupils' work, so keep it on this machine.</p>
</main>
<script>
const COLOURS = ${colours}
${paint.toString()}
;(${pageScript.toString()})()
</script>
</body>
</html>
`
}
