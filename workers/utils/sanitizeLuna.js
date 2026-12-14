// The Luna route's extra block (marking_route 'luna'): the range, the mark
// options, the range justification, a "why this level" for each level in the
// range, the skills, each quote's skills, the
// stages and the improvements. Range errors make the whole result invalid
// (the saved mark is the middle of the range); improvement errors only drop
// the improvements, like other display-only feedback.
const isObject = value => value && typeof value === 'object' && !Array.isArray(value)
const text = value => typeof value === 'string' ? value.trim() : ''
const int = (value, min, max) => Number.isInteger(value) && value >= min && value <= max

const STATUSES = new Set(['complete', 'failed', 'skipped'])
export const MAX_TARGETS = 3
export const MAX_CHANGES = 60
const MAX_IMPROVED = 1500
const MAX_REASON = 300
const MAX_RANGE_FEEDBACK = 800
const MAX_LEVEL_SUMMARY = 140

function sanitizeRange(value, score, maxScore) {
    const { low_mark: low, mid_mark: mid, high_mark: high, max_mark: max } = value
    if (max !== maxScore || !int(low, 0, max) || !int(mid, 0, max) || !int(high, 0, max)
        || low > mid || mid > high || high - low > 2 || mid !== score) return null
    const options = value.mark_options
    if (!Array.isArray(options) || options.length !== high - low + 1) return null
    const markOptions = []
    for (const [index, option] of options.entries()) {
        if (!isObject(option) || option.mark !== low + index
            || !(option.level === null || int(option.level, 0, 20))) return null
        markOptions.push({ mark: option.mark, level: option.level })
    }
    return { lowMark: low, midMark: mid, highMark: high, maxMark: max, markOptions }
}

// A "why this level" sentence for each level the range covers, in order.
// Display-only: anything off drops them all and keeps the result.
function sanitizeLevelSummaries(value, markOptions) {
    const levels = [...new Set(markOptions.map(option => option.level).filter(level => level !== null))]
    if (!Array.isArray(value) || levels.length < 2 || value.length !== levels.length) return null
    const summaries = []
    for (const [index, item] of value.entries()) {
        const summary = text(item?.summary)
        if (!isObject(item) || item.level !== levels[index] || !summary
            || summary.length > MAX_LEVEL_SUMMARY) return null
        summaries.push({ level: item.level, summary })
    }
    return summaries
}

function sanitizeSkills(value) {
    if (!Array.isArray(value) || value.length === 0 || value.length > 10) return null
    const keys = new Set()
    const skills = []
    for (const skill of value) {
        const key = text(skill?.key)
        const label = text(skill?.label)
        if (!key || key.length > 30 || keys.has(key) || !label) return null
        keys.add(key)
        skills.push({ key, label: label.slice(0, 100) })
    }
    return skills
}

function sanitizeStage(value) {
    if (!isObject(value) || !STATUSES.has(value.status)) return { status: 'failed', reason: 'Invalid stage' }
    const reason = text(value.reason).slice(0, 200)
    return { status: value.status, ...(reason ? { reason } : {}) }
}

function sanitizeQuoteSkills(value, evidenceIds, skillKeys) {
    if (!Array.isArray(value)) return []
    return value
        .filter(item => isObject(item) && evidenceIds.has(item.evidence_id)
            && Array.isArray(item.thread_keys) && item.thread_keys.length > 0
            && item.thread_keys.every(key => skillKeys.has(key)))
        .map(item => ({ evidenceId: item.evidence_id, threadKeys: [...new Set(item.thread_keys)] }))
}

// One change, with its positions moved onto the stored essay. null if it
// doesn't cut out exactly its own words or breaks any other rule.
function sanitizeChange(change, essay, offset, skillKeys) {
    if (!isObject(change) || !Number.isInteger(change.start) || !Number.isInteger(change.end)) return null
    const start = change.start + offset
    const end = change.end + offset
    const improved = text(change.improved)
    const reason = text(change.reason)
    if (start < 0 || end <= start || end > essay.length
        || typeof change.original !== 'string' || essay.slice(start, end) !== change.original
        || !improved || improved.length > MAX_IMPROVED
        || !reason || reason.length > MAX_REASON
        || !Array.isArray(change.thread_keys) || change.thread_keys.length === 0
        || change.thread_keys.some(key => !skillKeys.has(key))) return null
    return { start, end, original: change.original, improved, threadKeys: [...new Set(change.thread_keys)], reason }
}

function sanitizeImprovements(value, essay, offset, skillKeys, markOptions) {
    const invalid = { status: 'failed', reason: 'Invalid improvements' }
    if (!isObject(value) || !STATUSES.has(value.status)) return invalid
    if (value.status !== 'complete') {
        return { status: value.status, reason: text(value.reason).slice(0, 200) || 'Improvements unavailable' }
    }
    if (!Array.isArray(value.targets) || value.targets.length > MAX_TARGETS) return invalid
    const levels = new Set(markOptions.map(option => option.level).filter(level => level !== null))
    const targets = []
    for (const target of value.targets) {
        const marks = text(target?.marks)
        if (!isObject(target) || !int(target.from_level, 0, 20) || target.to_level !== target.from_level + 1
            || !levels.has(target.from_level) || !marks || marks.length > 10) return invalid
        const base = { fromLevel: target.from_level, toLevel: target.to_level, marks }
        if (target.status === 'failed') {
            const reason = text(target.reason).slice(0, 200)
            targets.push({ ...base, status: 'failed', ...(reason ? { reason } : {}) })
            continue
        }
        if (target.status !== 'complete' || !Array.isArray(target.changes)
            || target.changes.length > MAX_CHANGES || !int(target.dropped, 0, 1000)) return invalid
        const changes = []
        let previousEnd = 0
        for (const change of target.changes) {
            const clean = sanitizeChange(change, essay, offset, skillKeys)
            if (!clean || clean.start < previousEnd) return invalid
            previousEnd = clean.end
            changes.push(clean)
        }
        targets.push({ ...base, status: 'complete', dropped: target.dropped, changes })
    }
    return { status: 'complete', targets }
}

// null when the block can't be trusted; the caller then rejects the result.
export function sanitizeLuna(value, { score, maxScore, studentText, offset, evidenceIds }) {
    if (!isObject(value)) return null
    const range = sanitizeRange(value, score, maxScore)
    const skills = range && sanitizeSkills(value.skills)
    if (!range || !skills) return null
    const skillKeys = new Set(skills.map(skill => skill.key))
    const rangeFeedback = text(value.range_feedback)
    const levelSummaries = sanitizeLevelSummaries(value.level_summaries, range.markOptions)
    return {
        ...range,
        ...(rangeFeedback && rangeFeedback.length <= MAX_RANGE_FEEDBACK ? { rangeFeedback } : {}),
        ...(levelSummaries ? { levelSummaries } : {}),
        skills,
        quoteSkills: sanitizeQuoteSkills(value.quote_skills, evidenceIds, skillKeys),
        stages: { quotes: sanitizeStage(value.stages?.quotes), feedback: sanitizeStage(value.stages?.feedback) },
        improvements: sanitizeImprovements(value.improvements, studentText, offset, skillKeys, range.markOptions),
    }
}
