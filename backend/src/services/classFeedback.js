import { createHash } from 'node:crypto'
import fetch from 'node-fetch'
import config from '../config/index.js'
import { sanitiseString } from '../middleware/inputSecurity.js'
import { lunaTeacherText } from './teacherFacing.js'

const MAX_SUMMARY = 350

const parse = value => {
    try { return value ? JSON.parse(value) : null } catch { return null }
}

export function classFeedbackSource(ocrRow, rows) {
    const scheme = parse(ocrRow?.structured_scheme)
    const questions = scheme?.questions
    const selected = Array.isArray(questions)
        ? questions[ocrRow.selected_question_index ?? 0] ?? questions[0] : null
    if (!selected) return null

    const scripts = rows.map(row => {
        const holistic = parse(row.student_grade) ?? {}
        const final = parse(row.final_result)
        const result = final?.status === 'complete' ? final.result ?? holistic : holistic
        const comments = Array.isArray(final?.threadComments)
            ? final.threadComments.filter(item => item?.label && item?.comment)
                .map(item => ({ skill: item.label, feedback: item.comment })) : []
        const overall = final?.levelSummary || final?.luna?.rangeFeedback || holistic.summary || ''
        const nextSteps = Array.isArray(result.actionableSteps) ? result.actionableSteps.slice(0, 2) : []
        return {
            mark: result.score ?? null,
            max_mark: result.maxScore ?? null,
            overall_feedback: overall,
            skill_feedback: comments,
            next_steps: nextSteps,
        }
    }).filter(script => script.overall_feedback || script.skill_feedback.length || script.next_steps.length)

    return {
        question: ocrRow.confirmed_question_text?.trim() || selected.description || '',
        scheme: JSON.stringify(selected),
        scripts,
    }
}

// The model's takeaway as the teacher may see it: the same string cleaning
// inputSecurity applies (NFC, NUL and control characters, HTML tags), then
// any sentence with a descriptor code or engine word dropped, as Luna
// results are (teacherFacing.lunaTeacherText). '' when nothing usable is left.
export function classFeedbackText(text) {
    if (typeof text !== 'string') return ''
    const cleaned = lunaTeacherText(sanitiseString(text))
    return cleaned.length <= MAX_SUMMARY ? cleaned : ''
}

export function classFeedbackHash(source) {
    return createHash('sha256').update(JSON.stringify(source)).digest('hex')
}

// How long the backend waits for the AI service. Longer than its single
// 55-second model attempt (ai-service/class_feedback.py), so the call always
// ends first; shorter than CLASS_FEEDBACK_STALE_SECONDS (db/index.js), after
// which another request may take a "generating" claim over.
const AI_WAIT_MS = 65_000

export async function requestClassFeedback(source) {
    const response = await fetch(`${config.AI_SERVICE_URL}/class-feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(source),
        signal: AbortSignal.timeout(AI_WAIT_MS),
    })
    if (!response.ok) throw new Error(`AI class feedback returned HTTP ${response.status}`)
    const data = await response.json()
    const summary = typeof data.summary === 'string' ? data.summary.trim() : ''
    if (!summary || summary.length > MAX_SUMMARY) throw new Error('AI class feedback was empty or too long')
    return summary
}

// One generation, run in the background after a request has claimed it
// (lessonDb.claimClassFeedback): the cleaned takeaway is saved, or the
// failure is recorded, for the marks it was claimed for. Never rejects: the
// route doesn't wait for it, and the outcome is read back from the lesson.
// Logs carry the lesson id and the error's own message, never feedback text.
export async function runClassFeedback({ lessonDb, generate = requestClassFeedback },
                                       lessonId, teacherId, hash, source) {
    try {
        const summary = classFeedbackText(await generate(source))
        if (!summary) throw new Error('AI class feedback had no usable sentence')
        await lessonDb.saveClassFeedback(lessonId, teacherId, hash, summary)
    } catch (err) {
        console.error(`Class feedback failed for lesson ${lessonId}: ${err.message}`)
        try {
            await lessonDb.failClassFeedback(lessonId, teacherId, hash)
        } catch (recordErr) {
            console.error(`Could not record the class feedback failure for lesson ${lessonId}: ${recordErr.message}`)
        }
    }
}
