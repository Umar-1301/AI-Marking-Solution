// Class feedback: up to three class-wide points of improvement, found in the
// improvements already written for each Luna-marked essay (routes/classFeedback.js).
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

// Part of the cache key: bump it when the points' shape or the prompt
// changes, so points saved by the earlier version regenerate on their own.
// 2: two or three linked questions per point, about the students' writing.
export const CLASS_FEEDBACK_VERSION = 2

const parse = value => {
    try { return value ? JSON.parse(value) : null } catch { return null }
}
const isText = value => typeof value === 'string'

// One essay's improvements to the band above its saved (middle) mark, or null.
// The teacher's own pick is not used: picking would change the class's input
// and regenerate the feedback mid-review.
function essayImprovements(row) {
    const final = parse(row.final_result)
    const luna = final?.luna
    if (final?.status !== 'complete' || final.markingRoute !== 'luna' || !luna) return null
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

// What the AI service is sent: the question, the selected question's scheme
// and each essay's improvements as e1, e2, ... with changes c1, c2, ...
// across the class. No names or ids. Ordered by student, so the same class
// always hashes the same whatever order the database returns it in.
export function classFeedbackSource(ocrRow, rows) {
    const scheme = parse(ocrRow?.structured_scheme)
    const questions = scheme?.questions
    const selected = Array.isArray(questions)
        ? questions[ocrRow.selected_question_index ?? 0] ?? questions[0] : null
    if (!selected) return null

    let changeNumber = 0
    const essays = [...rows]
        .sort((a, b) => a.student_id - b.student_id)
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

// Points saved by runClassFeedback, read back checked and cleaned again;
// [] for anything else. Points saved by an earlier version (a one-sentence
// takeaway, a single question) never get here: CLASS_FEEDBACK_VERSION is in
// the cache key, so they regenerate.
export function storedPoints(stored) {
    const points = parse(stored)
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
    return data.points
}

// One generation, run in the background after a request has claimed it
// (lessonDb.claimClassFeedback): the checked points are saved, or the
// failure is recorded, for the marks it was claimed for. Never rejects: the
// route doesn't wait for it, and the outcome is read back from the lesson.
// Logs carry the lesson id and the error's own message, never feedback text.
export async function runClassFeedback({ lessonDb, generate = requestClassFeedback },
                                       lessonId, teacherId, hash, source) {
    try {
        const points = classFeedbackPoints(await generate(source), source)
        if (points.length === 0) throw new Error('AI class feedback had no usable points')
        await lessonDb.saveClassFeedback(lessonId, teacherId, hash, JSON.stringify(points))
    } catch (err) {
        console.error(`Class feedback failed for lesson ${lessonId}: ${err.message}`)
        try {
            await lessonDb.failClassFeedback(lessonId, teacherId, hash)
        } catch (recordErr) {
            console.error(`Could not record the class feedback failure for lesson ${lessonId}: ${recordErr.message}`)
        }
    }
}
