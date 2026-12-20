// Class feedback: up to three class-wide points of improvement, found in the
// improvements already written for each Luna-marked essay, and one sentence
// on how the class does in each skill of the mark scheme, strongest first
// (routes/classFeedback.js).
import { createHash } from 'node:crypto'
import fetch from 'node-fetch'
import config from '../config/index.js'
import { sanitiseString } from '../middleware/inputSecurity.js'
import { lunaTeacherText } from './teacherFacing.js'

const MAX_POINTS = 3
const MIN_ESSAYS = 2
const MAX_TITLE = 60
const MIN_QUESTIONS = 2
const MAX_QUESTIONS = 3
const MAX_QUESTION = 160
const MAX_SKILL_SUMMARY = 200
const MAX_LABEL = 100
const LEVEL = /-(\d+)[a-z]+$/
const WEAKEST = new Set(['weakest', 'joint_weakest'])
const STRONGEST = new Set(['strongest', 'joint_strongest'])

// Part of the cache key: bump it when the points' shape or the prompt
// changes, so points saved by the earlier version regenerate on their own.
// 2: two or three linked questions per point, about the students' writing.
// 3: a sentence per skill, strongest first; saved as { points, skills }.
export const CLASS_FEEDBACK_VERSION = 3

const parse = value => {
    try { return value ? JSON.parse(value) : null } catch { return null }
}
const isText = value => typeof value === 'string'

// A complete Luna result, or null.
function lunaFinal(row) {
    const final = parse(row.final_result)
    return final?.status === 'complete' && final.markingRoute === 'luna'
        && final.luna && typeof final.luna === 'object' ? final : null
}

// One essay's improvements to the band above its saved (middle) mark, or null.
// The teacher's own pick is not used: picking would change the class's input
// and regenerate the feedback mid-review.
function essayImprovements(final) {
    const { luna } = final
    if (luna.improvements?.status !== 'complete') return null
    const level = (luna.markOptions ?? []).find(option => option.mark === luna.midMark)?.level
    const target = (luna.improvements.targets ?? [])
        .find(item => item.fromLevel === level && item.status === 'complete')
    if (!target || !Array.isArray(target.changes) || target.changes.length === 0) return null
    const labels = new Map((luna.skills ?? []).map(skill => [skill.key, skill.label]))
    return {
        fromLevel: target.fromLevel,
        toLevel: target.toLevel,
        changes: target.changes.map(change => ({
            original: change.original, improved: change.improved,
            skills: (change.threadKeys ?? []).map(key => labels.get(key)).filter(Boolean),
            reason: change.reason,
        })),
    }
}

// key -> the highest level among an essay's best quotes that show the skill.
// A quote's descriptorIds were built from its skills in order (ai-service
// luna_result), so they are read in pairs, only when the two lists match.
function levelsReached(final) {
    const descriptors = new Map((final.result?.evidence ?? []).map(item => [item?.evidenceId, item?.descriptorIds]))
    const reached = new Map()
    for (const item of Array.isArray(final.luna.quoteSkills) ? final.luna.quoteSkills : []) {
        const keys = item?.threadKeys
        const ids = descriptors.get(item?.evidenceId)
        if (!Array.isArray(keys) || !Array.isArray(ids) || keys.length !== ids.length) continue
        keys.forEach((key, index) => {
            const level = Number(LEVEL.exec(isText(ids[index]) ? ids[index] : '')?.[1])
            if (isText(key) && Number.isInteger(level)) reached.set(key, Math.max(reached.get(key) ?? level, level))
        })
    }
    return reached
}

// The mark scheme's skills, strongest for the class first, each with the
// comment saved on it for every essay and where it stood there. Ranked here,
// never by the model: how often it was an essay's strongest skill less how
// often its weakest (joint positions count), then the levels its best quotes
// reached, then the scheme's order. [] when no essay has comments.
function rankedSkills(finals) {
    const skills = new Map()
    for (const final of finals) {
        for (const skill of Array.isArray(final.luna.skills) ? final.luna.skills : []) {
            if (isText(skill?.key) && isText(skill.label) && !skills.has(skill.key)) {
                skills.set(skill.key, { key: skill.key, label: skill.label.slice(0, MAX_LABEL),
                                        order: skills.size, score: 0, levels: 0, comments: [] })
            }
        }
    }
    for (const final of finals) {
        for (const item of Array.isArray(final.threadComments) ? final.threadComments : []) {
            const skill = skills.get(item?.threadKey)
            if (!skill || !isText(item.comment) || !item.comment.trim()) continue
            const position = STRONGEST.has(item.relativePosition) ? 'strongest'
                : WEAKEST.has(item.relativePosition) ? 'weakest'
                    : item.relativePosition === 'middle' ? 'middle' : 'similar'
            skill.score += position === 'strongest' ? 1 : position === 'weakest' ? -1 : 0
            skill.comments.push({ position, comment: item.comment.trim() })
        }
        for (const [key, level] of levelsReached(final)) {
            if (skills.has(key)) skills.get(key).levels += level
        }
    }
    const ranked = [...skills.values()]
    if (!ranked.some(skill => skill.comments.length > 0)) return []
    return ranked.sort((a, b) => b.score - a.score || b.levels - a.levels || a.order - b.order)
        .map(({ key, label, comments }) => ({ key, label, comments }))
}

// What the AI service is sent: the question, the selected question's scheme,
// each essay's improvements as e1, e2, ... with changes c1, c2, ... across
// the class, and the ranked skills with every essay's comment on them. No
// names or ids. Ordered by student, so the same class always hashes the same
// whatever order the database returns it in.
export function classFeedbackSource(ocrRow, rows) {
    const scheme = parse(ocrRow?.structured_scheme)
    const questions = scheme?.questions
    const selected = Array.isArray(questions)
        ? questions[ocrRow.selected_question_index ?? 0] ?? questions[0] : null
    if (!selected) return null

    const finals = [...rows]
        .sort((a, b) => a.student_id - b.student_id)
        .map(lunaFinal)
        .filter(Boolean)
    let changeNumber = 0
    const essays = finals
        .map(essayImprovements)
        .filter(Boolean)
        .map((essay, index) => ({
            id: `e${index + 1}`,
            from_level: essay.fromLevel,
            to_level: essay.toLevel,
            changes: essay.changes.map(change => ({ id: `c${++changeNumber}`, ...change })),
        }))

    return {
        question: ocrRow.confirmed_question_text?.trim() || selected.description || '',
        scheme: JSON.stringify(selected),
        essays,
        skills: rankedSkills(finals),
    }
}

export function classFeedbackHash(source) {
    return createHash('sha256')
        .update(JSON.stringify({ version: CLASS_FEEDBACK_VERSION, source }))
        .digest('hex')
}

// The model's wording as the teacher may see it: the same string cleaning
// inputSecurity applies (NFC, NUL and control characters, HTML tags), then
// any sentence with a descriptor code or engine word dropped, as Luna
// results are (teacherFacing.lunaTeacherText). '' when nothing usable is
// left or it is longer than max.
export function classFeedbackText(text, max) {
    if (!isText(text)) return ''
    const cleaned = lunaTeacherText(sanitiseString(text))
    return cleaned.length <= max ? cleaned : ''
}

// A point's own text, cleaned: the point itself and its two or three
// questions (the first three, in order, each ending with a question mark);
// null if any of it is unusable.
function pointText(point) {
    const title = classFeedbackText(point?.title, MAX_TITLE)
    if (!title || !Array.isArray(point.questions)) return null
    const questions = point.questions.slice(0, MAX_QUESTIONS)
        .map(question => classFeedbackText(question, MAX_QUESTION))
    if (questions.length < MIN_QUESTIONS || !questions.every(question => question.endsWith('?'))) return null
    return { title, questions }
}

// Students' own words and their improvement: cleaned as input text is, but
// never sentence-filtered (as teacherFacing leaves essay text alone).
const example = change => ({ original: sanitiseString(change.original), improved: sanitiseString(change.improved) })

// The AI service's points, checked again against the source they came from
// and filled in from it: the count is the number of real essays named (at
// least two), and the example is the named change's own stored words, kept
// only when it belongs to one of those essays. At most three.
// -> [{ title, count, example: { original, improved } | null, questions: [string] }]
export function classFeedbackPoints(points, source) {
    if (!Array.isArray(points)) return []
    const essayOf = new Map()
    const changes = new Map()
    for (const essay of source.essays) {
        for (const change of essay.changes) {
            essayOf.set(change.id, essay.id)
            changes.set(change.id, change)
        }
    }
    const essayIds = new Set(source.essays.map(essay => essay.id))
    const checked = []
    for (const point of points) {
        if (checked.length === MAX_POINTS) break
        const text = pointText(point)
        const ids = [...new Set((Array.isArray(point?.essay_ids) ? point.essay_ids : [])
            .filter(id => isText(id) && essayIds.has(id)))]
        if (!text || ids.length < MIN_ESSAYS) continue
        const change = isText(point.example_change_id) && changes.get(point.example_change_id)
        const inPoint = change && ids.includes(essayOf.get(point.example_change_id))
        checked.push({ title: text.title, count: ids.length,
                       example: inPoint ? example(change) : null, questions: text.questions })
    }
    return checked
}

// The AI service's skill sentences, one for every skill in the source, in
// the source's ranked order with the mark scheme's names, cleaned; [] if any
// is missing, repeated or unusable. Skills not in the source are ignored.
// -> [{ key, label, summary }]
export function classFeedbackSkills(returned, source) {
    if (!Array.isArray(returned) || source.skills.length === 0) return []
    const keys = new Set(source.skills.map(skill => skill.key))
    const summaries = new Map()
    for (const item of returned) {
        if (!keys.has(item?.key)) continue
        const summary = classFeedbackText(item.summary, MAX_SKILL_SUMMARY)
        if (summaries.has(item.key) || !summary) return []
        summaries.set(item.key, summary)
    }
    if (summaries.size !== keys.size) return []
    return source.skills.map(({ key, label }) => ({ key, label, summary: summaries.get(key) }))
}

// Saved skills, checked and cleaned again; [] if any is unusable.
function storedSkills(skills) {
    if (!Array.isArray(skills)) return []
    const checked = []
    for (const skill of skills) {
        const summary = classFeedbackText(skill?.summary, MAX_SKILL_SUMMARY)
        if (!isText(skill?.key) || !isText(skill.label) || !skill.label || skill.label.length > MAX_LABEL
            || !summary) return []
        checked.push({ key: skill.key, label: skill.label, summary })
    }
    return checked
}

// Feedback saved by runClassFeedback ({ points, skills }), read back checked
// and cleaned again; no points (and so no skills) for anything else.
// Feedback saved by an earlier version (a one-sentence takeaway, a bare list
// of points) never gets here: CLASS_FEEDBACK_VERSION is in the cache key, so
// it regenerates.
export function storedFeedback(stored) {
    const value = parse(stored)
    const points = storedPoints(value && !Array.isArray(value) ? value.points : null)
    return { points, skills: points.length > 0 ? storedSkills(value.skills) : [] }
}

function storedPoints(points) {
    if (!Array.isArray(points)) return []
    return points.slice(0, MAX_POINTS).flatMap(point => {
        const text = pointText(point)
        if (!text) return []
        const exampleOk = point.example === null
            || (isText(point.example?.original) && isText(point.example?.improved))
        if (!Number.isSafeInteger(point.count) || point.count < MIN_ESSAYS || !exampleOk) return []
        return [{ title: text.title, count: point.count,
                  example: point.example && example(point.example), questions: text.questions }]
    })
}

// How long the backend waits for the AI service. Longer than its single
// 110-second model attempt (ai-service/class_feedback.py), so the call always
// ends first; shorter than CLASS_FEEDBACK_STALE_SECONDS (db/index.js), after
// which another request may take a "generating" claim over.
const AI_WAIT_MS = 120_000

export async function requestClassFeedback(source) {
    const response = await fetch(`${config.AI_SERVICE_URL}/class-feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(source),
        signal: AbortSignal.timeout(AI_WAIT_MS),
    })
    if (!response.ok) throw new Error(`AI class feedback returned HTTP ${response.status}`)
    const data = await response.json()
    if (!Array.isArray(data.points)) throw new Error('AI class feedback returned no points')
    return { points: data.points, skills: Array.isArray(data.skills) ? data.skills : [] }
}

// One generation, run in the background after a request has claimed it
// (lessonDb.claimClassFeedback): the checked points and skill sentences are
// saved, or the failure is recorded, for the marks it was claimed for. The
// skills are optional: unusable ones are left out and the points still saved. Never rejects: the
// route doesn't wait for it, and the outcome is read back from the lesson.
// Logs carry the lesson id and the error's own message, never feedback text.
export async function runClassFeedback({ lessonDb, generate = requestClassFeedback },
                                       lessonId, teacherId, hash, source) {
    try {
        const generated = await generate(source)
        const points = classFeedbackPoints(generated?.points, source)
        if (points.length === 0) throw new Error('AI class feedback had no usable points')
        const skills = classFeedbackSkills(generated.skills, source)
        await lessonDb.saveClassFeedback(lessonId, teacherId, hash, JSON.stringify({ points, skills }))
    } catch (err) {
        console.error(`Class feedback failed for lesson ${lessonId}: ${err.message}`)
        try {
            await lessonDb.failClassFeedback(lessonId, teacherId, hash)
        } catch (recordErr) {
            console.error(`Could not record the class feedback failure for lesson ${lessonId}: ${recordErr.message}`)
        }
    }
}
