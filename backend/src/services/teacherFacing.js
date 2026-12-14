// What GET /lessons/:id/results may show a teacher on the Feedback page.
// Teachers see the overall level and mark, plain-English reasons and the
// evidence quotes. Never descriptor codes (ao4-3a), per-skill level lines,
// thread names or calibration wording: in calibrated mode the per-skill
// levels sit on a different scale from the overall level, so showing them
// contradicts the mark (e.g. every skill "Level 2", overall Level 1).
// Same rule as the AI service's resolve._teacher_reason.
const INTERNAL_SENTENCE = /\blevel\s*\d|\bao\d+-\d+[a-z]+\b|\bthread\b|\bspecialist|\bcalibrat|\bfine score/i

// Luna results talk about levels on purpose -- the range and the mark picker
// show them -- so only codes and engine words are dropped from their text.
const LUNA_INTERNAL_SENTENCE = /\bao\d+-\d+[a-z]+\b|\bthread\b|\bspecialist|\bcalibrat|\bfine score/i

function keepSentences(text, internal) {
    if (typeof text !== 'string') return ''
    // A sentence ends at . ! or ? followed by a space, so "2.4" and
    // "settings.: Level 2" (a skill joined to its level) stay whole.
    return text.replace(/\s*\(matches:.*?\)/g, '')
        .split(/(?<=[.!?]["'”’)]*)\s+/)
        .map(sentence => sentence.trim())
        .filter(sentence => sentence && !internal.test(sentence))
        .join(' ')
}

// Drops every sentence that mentions an internal; keeps the rest as written.
export function teacherText(text) {
    return keepSentences(text, INTERNAL_SENTENCE)
}

export function lunaTeacherText(text) {
    return keepSentences(text, LUNA_INTERNAL_SENTENCE)
}

// The engine's teacher-facing fields stay; the calibration internals go.
const INTERNAL_ENGINE_FIELDS = ['fineScore', 'schemeKey', 'combineMode', 'runsPerThread']

export function stripEngineInternals(finalResult) {
    const engine = finalResult?.result?.engine
    if (!engine) return finalResult
    const safe = { ...engine }
    for (const field of INTERNAL_ENGINE_FIELDS) delete safe[field]
    return { ...finalResult, result: { ...finalResult.result, engine: safe } }
}

const cleanEvidence = (evidence, clean) => Array.isArray(evidence)
    ? evidence.map(item => ({
        evidenceId: item.evidenceId ?? item.evidence_id,
        quote: item.quote,
        summary: clean(item.summary),
        explanation: clean(item.explanation),
    }))
    : evidence

// Every text field is cleaned except the AO name and the overall level awarded.
const KEEP_AS_IS = new Set(['section', 'awardedBand'])

// The holistic marker's per-descriptor evidence lists are built from codes
// and level lines throughout, and the Feedback page doesn't show them.
const DROPPED_BREAKDOWN_FIELDS = new Set(['evidenceSupportingAwardedBand', 'nextBandRequirementNotMet'])

const cleanBreakdown = (breakdown, clean) => Array.isArray(breakdown)
    ? breakdown.map(item => Object.fromEntries(Object.entries(item)
        .filter(([key]) => !DROPPED_BREAKDOWN_FIELDS.has(key))
        .map(([key, value]) =>
            [key, typeof value === 'string' && !KEEP_AS_IS.has(key) ? clean(value) : value])))
    : breakdown

const cleanList = (list, clean) => Array.isArray(list)
    ? list.map(clean).filter(Boolean)
    : list

// One marking result (holistic, aggregation or final): the teacher-facing copy.
export function teacherFacingResult(result, clean = teacherText) {
    if (!result || typeof result !== 'object') return result
    const { featuredEvidenceByThread: _threads, ...rest } = result
    return {
        ...rest,
        ...(typeof result.summary === 'string' && { summary: clean(result.summary) }),
        ...(typeof result.feedback === 'string' && { feedback: clean(result.feedback) }),
        ...(typeof result.answerRelevanceReason === 'string' && {
            answerRelevanceReason: clean(result.answerRelevanceReason),
        }),
        ...(Array.isArray(result.actionableSteps) && { actionableSteps: cleanList(result.actionableSteps, clean) }),
        breakdown: cleanBreakdown(result.breakdown, clean),
        evidence: cleanEvidence(result.evidence, clean),
    }
}

// A "why this level" for each level in the range, cleaned. All or none: one
// cleaned to nothing would leave a level unexplained.
function lunaLevelSummaries(items) {
    if (!Array.isArray(items) || items.length === 0) return null
    const cleaned = items.map(item => ({ level: item.level, summary: lunaTeacherText(item.summary) }))
    return cleaned.every(item => item.summary) ? cleaned : null
}

// Only what the Feedback page uses goes out from the Luna block: no stage or
// improvement failure reasons. Essay text (original, improved) is the
// student's own words plus additions, so it is never sentence-filtered.
function lunaForTeacher(luna) {
    const levelSummaries = lunaLevelSummaries(luna.levelSummaries)
    return {
        lowMark: luna.lowMark, midMark: luna.midMark, highMark: luna.highMark, maxMark: luna.maxMark,
        markOptions: luna.markOptions,
        ...(luna.rangeFeedback && { rangeFeedback: lunaTeacherText(luna.rangeFeedback) }),
        ...(levelSummaries && { levelSummaries }),
        skills: luna.skills,
        quoteSkills: luna.quoteSkills ?? [],
        stages: {
            quotes: { status: luna.stages?.quotes?.status },
            feedback: { status: luna.stages?.feedback?.status },
        },
        improvements: {
            status: luna.improvements?.status,
            targets: (luna.improvements?.targets ?? []).map(target => ({
                fromLevel: target.fromLevel, toLevel: target.toLevel, marks: target.marks,
                status: target.status, dropped: target.dropped ?? 0,
                changes: (target.changes ?? []).map(change => ({
                    start: change.start, end: change.end, original: change.original,
                    improved: change.improved, threadKeys: change.threadKeys,
                    reason: lunaTeacherText(change.reason),
                })),
            })),
        },
    }
}

// The { status, result } envelope used by aggregation_result and final_result.
// modelResult (the raw output kept when a result fails validation) is never
// shown, so it is dropped rather than cleaned. So is reason: why a stage
// failed or was skipped is internal detail (a status code, a missing setting,
// an exception name) kept in the database for diagnosis; the page decides
// what to show from status alone ("Earlier mark").
export function teacherFacingEnvelope(envelope) {
    if (!envelope || typeof envelope !== 'object') return envelope
    const { modelResult: _raw, reason: _reason, quoteFeedback, threadComments, levelSummary, luna, ...rest } =
        stripEngineInternals(envelope)
    const isLuna = rest.markingRoute === 'luna'
    const clean = isLuna ? lunaTeacherText : teacherText
    const cleanedQuoteFeedback = Array.isArray(quoteFeedback)
        ? quoteFeedback.map(item => ({
            evidenceIds: item.evidenceIds,
            quote: item.quote,
            summary: clean(item.summary),
            explanation: clean(item.explanation),
        // Luna cards say only what works, so they have no explanation.
        })).filter(item => item.summary && (isLuna || item.explanation))
        : []
    const mappedThreadComments = Array.isArray(threadComments)
        ? threadComments.map(item => ({
            label: item.label,
            relativePosition: item.relativePosition ?? null,
            comment: clean(item.comment),
        }))
        : []
    const cleanedThreadComments = mappedThreadComments.length > 0
        && mappedThreadComments.every(item => item.label && item.comment)
        ? mappedThreadComments : []
    return {
        ...rest,
        ...(rest.result && { result: teacherFacingResult(rest.result, clean) }),
        ...(cleanedQuoteFeedback.length > 0 && { quoteFeedback: cleanedQuoteFeedback }),
        ...(cleanedThreadComments.length > 0 && { threadComments: cleanedThreadComments }),
        ...(typeof levelSummary === 'string' && clean(levelSummary) && {
            levelSummary: clean(levelSummary),
        }),
        ...(isLuna && luna && { luna: lunaForTeacher(luna) }),
    }
}
