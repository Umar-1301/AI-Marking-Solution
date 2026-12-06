import test from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeAIResult } from '../utils/sanitize.js'
import { feedbackResult } from '../../frontend/src/utils/feedbackResult.js'
import { buildEvidenceCards } from '../../frontend/src/utils/evidenceFeedback.js'

const final = () => ({ status: 'complete', result: {
    score: 2, max_score: 6, original_max_score: 6, max_score_delta: 0,
    summary: 'Final teacher summary.',
    original_score: 2, delta: 0,
    // Always set by the AI service on a complete final result (final
    // marking and the specialist route alike); the sanitiser requires it.
    teacher_review_required: false,
    breakdown: [{ section: 'AO4', awarded_band: 'Level 1', marks: 2, max_marks: 6, summary: 'Limited development.' }],
    evidence: Array.from({ length: 12 }, (_, index) => ({
        evidence_id: `e${index + 1}`, descriptor_ids: ['ao4-thread-a'],
        quote: '  The word "silent" hints ~~at the~~ dread.  ',
        explanation: 'Final explanation.', summary: 'Final short summary.',
    })),
    featured_evidence_by_thread: [
        { thread_id: 'ao4-thread-a', evidence_ids: ['e3', 'e8'] },
    ],
} })

test('new result survives sanitisation independently of the old grade and drives feedback', () => {
    const raw = { score: 5, maxScore: 6, student_ocr_text: 'Stored OCR', final_result: final() }
    const { finalResult, ...holistic } = sanitizeAIResult(raw)
    assert.equal(holistic.score, 5)
    assert.equal(finalResult.result.score, 2)
    assert.equal(finalResult.result.originalScore, 2)
    assert.equal(finalResult.result.delta, 0)
    assert.equal(finalResult.result.originalMaxScore, 6)
    assert.equal(finalResult.result.maxScoreDelta, 0)
    assert.equal(finalResult.result.breakdown[0].awardedBand, 'Level 1')
    assert.equal(finalResult.result.evidence.length, 12)
    assert.equal(finalResult.result.evidence[0].quote, raw.final_result.result.evidence[0].quote)
    assert.deepEqual(finalResult.result.evidence[0].descriptorIds, ['ao4-thread-a'])
    assert.deepEqual(finalResult.result.featuredEvidenceByThread, {
        'ao4-thread-a': ['e3', 'e8'],
    })
    assert.equal(finalResult.result.evidence[0].summary, 'Final short summary.')
    const view = feedbackResult({ result: holistic, finalResult })
    assert.equal(view.result.score, 2)
    assert.equal(view.evidenceResult.evidence[0].explanation, 'Final explanation.')
    assert.equal(view.studentText, 'Stored OCR')
})

test('supplemental feedback merges overlapping quote spans without changing saved evidence', () => {
    const raw = final()
    raw.result.evidence[0].quote = 'The storm hides the path.'
    raw.result.evidence[1].quote = 'storm hides the path'
    raw.quote_feedback = [{
        evidence_ids: ['e1', 'e2'], quote: 'The storm hides the path.',
        summary: 'Danger in the setting',
        explanation: 'The setting creates danger and supports a judgement about risk.',
    }]
    const sanitised = sanitizeAIResult({ final_result: raw, student_ocr_text: 'The storm hides the path.' })
    const view = feedbackResult({ result: sanitised, finalResult: sanitised.finalResult })
    assert.equal(sanitised.finalResult.result.score, 2)
    assert.equal(sanitised.finalResult.result.evidence.length, 12)
    assert.deepEqual(sanitised.finalResult.result.evidence.slice(0, 2).map(item => item.evidenceId), ['e1', 'e2'])
    assert.deepEqual(view.quoteFeedback[0].evidenceIds, ['e1', 'e2'])
    const cards = buildEvidenceCards(view.evidenceResult.evidence, view.quoteFeedback)
    assert.equal(cards.length, 1)
    assert.deepEqual(cards[0].evidenceIds, ['e1', 'e2'])
    assert.equal(cards[0].explanation, raw.quote_feedback[0].explanation)
})

test('off-task holistic result keeps its mark and verified quote feedback', () => {
    const raw = final()
    raw.marking_route = 'holistic_off_task'
    raw.level_summary = 'The response discusses kindness rather than fear and helplessness.'
    raw.result.score = 3
    raw.result.original_score = 3
    raw.result.max_score = 15
    raw.result.original_max_score = 15
    raw.result.teacher_review_required = true
    raw.result.breakdown = [{ section: 'AO4', awarded_band: 'Level 1', marks: 3,
        max_marks: 15, summary: raw.level_summary }]
    raw.result.evidence = [{ evidence_id: 'off-task-1', descriptor_ids: ['ao4-1a'],
        quote: 'The word "careful" suggests that the man is kind.',
        summary: 'The student interprets a word.', explanation: 'The student interprets a word.' }]
    raw.quote_feedback = [{ evidence_ids: ['off-task-1'], quote: raw.result.evidence[0].quote,
        summary: 'You interpret a word from the text.',
        explanation: 'Link the word choice to fear or helplessness.' }]

    const clean = sanitizeAIResult({ score: 3, maxScore: 15, answer_relevance: 'off_task',
        student_ocr_text: raw.result.evidence[0].quote, final_result: raw })
    assert.equal(clean.answerRelevance, 'off_task')
    assert.equal(clean.teacherReviewRequired, true)
    assert.equal(clean.finalResult.markingRoute, 'holistic_off_task')
    assert.equal(clean.finalResult.result.score, 3)
    assert.equal(clean.finalResult.quoteFeedback[0].evidenceIds[0], 'off-task-1')
    assert.equal(feedbackResult({ result: clean, finalResult: clean.finalResult }).quoteFeedback.length, 1)

    raw.result.evidence = []
    raw.quote_feedback = []
    const withoutQuotes = sanitizeAIResult({ score: 3, maxScore: 15, final_result: raw }).finalResult
    assert.equal(withoutQuotes.status, 'complete')
    assert.equal(withoutQuotes.result.score, 3)
    assert.equal(withoutQuotes.quoteFeedback, undefined)
})

test('a combined feedback quote cannot add text outside the original evidence spans', () => {
    const raw = final()
    raw.result.evidence[0].quote = 'The storm hides the path.'
    raw.result.evidence[1].quote = 'storm hides the path'
    raw.quote_feedback = [{
        evidence_ids: ['e1', 'e2'], quote: 'Invented text. The storm hides the path.',
        summary: 'You explain the danger.',
        explanation: 'Develop your view of the setting.',
    }]
    const clean = sanitizeAIResult({ final_result: raw }).finalResult
    assert.equal(clean.status, 'complete')
    assert.equal(clean.result.score, 2)
    assert.equal(clean.quoteFeedback, undefined)
})

test('thread comments are separate from the mark and old specialist reasons', () => {
    const raw = final()
    raw.level_summary = 'Your ideas are strongest, while limited judgement holds this response back.'
    raw.result.engine = {
        level: 2, mark: 2, max_mark: 6, combine_mode: 'vote', runs_per_thread: 3,
        fine_score: null, scheme_key: null, borderline: false, borderline_levels: null,
        threads: [
            { label: 'Ideas', reason: 'Old specialist wording.' },
            { label: 'Judgement', reason: 'Old specialist wording.' },
        ],
    }
    raw.thread_comments = [
        { thread_key: 'a', label: 'Ideas', relative_position: 'strongest',
          comment: 'Your ideas are strongest because you explain danger through the setting.' },
        { thread_key: 'b', label: 'Judgement', relative_position: 'weakest',
          comment: 'Your judgement is weakest because it is less developed.' },
    ]
    const clean = sanitizeAIResult({ final_result: raw }).finalResult
    assert.equal(clean.status, 'complete')
    assert.equal(clean.result.score, 2)
    assert.equal(clean.levelSummary, raw.level_summary)
    assert.equal(feedbackResult({ result: {}, finalResult: clean }).levelSummary, raw.level_summary)
    assert.equal(clean.result.engine.threads[0].reason, 'Old specialist wording.')
    assert.equal(clean.threadComments.length, 2)
    assert.equal(clean.threadComments[1].label, 'Judgement')
    assert.equal(clean.threadComments[1].relativePosition, 'weakest')
    assert.equal(feedbackResult({ result: {}, finalResult: clean }).threadComments[1].comment,
        raw.thread_comments[1].comment)

    raw.thread_comments[1].label = 'Invented label'
    const invalid = sanitizeAIResult({ final_result: raw }).finalResult
    assert.equal(invalid.status, 'complete')
    assert.equal(invalid.result.score, 2)
    assert.equal(invalid.threadComments, undefined)
})

test('invalid supplemental feedback is ignored while the mark and evidence remain complete', () => {
    const raw = final()
    raw.quote_feedback = [{
        evidence_ids: ['e1', 'missing'], quote: 'The word "silent" hints ~~at the~~ dread.',
        summary: 'A view', explanation: 'The quotation supports the student’s judgement.',
    }]
    const result = sanitizeAIResult({ final_result: raw }).finalResult
    assert.equal(result.status, 'complete')
    assert.equal(result.result.score, 2)
    assert.equal(result.result.evidence.length, 12)
    assert.equal(result.quoteFeedback, undefined)
    assert.equal(buildEvidenceCards(result.result.evidence).length, 0)
})

test('legacy and failed results keep the mark but show no old quote feedback', () => {
    const row = { result: { score: 5 }, aggregation: { status: 'complete', result: { evidence: ['old'] } } }
    assert.equal(feedbackResult(row).result.score, 5)
    const failed = feedbackResult({ ...row, finalResult: { status: 'failed' } })
    assert.equal(failed.result.score, 5)
    assert.equal(failed.evidenceResult, null)
    assert.equal(failed.finalUnavailable, true)
    const current = feedbackResult({ ...row, finalResult: { status: 'complete', result: { score: 0, evidence: [] } } })
    assert.equal(current.result.score, 0)
    assert.deepEqual(current.evidenceResult.evidence, [])
})

test('failed validation retains diagnostic model output without driving feedback', () => {
    const diagnostic = final().result
    diagnostic.evidence[0].descriptor_ids = ['ao4-1a']
    const failed = sanitizeAIResult({
        final_result: {
            status: 'failed',
            reason: 'Final evidence descriptor does not belong to its supplied threads',
            model_result: diagnostic,
        },
    }).finalResult
    assert.equal(failed.status, 'failed')
    assert.equal(failed.modelResult.score, 2)
    assert.equal(failed.modelResult.originalScore, 2)
    assert.equal(failed.modelResult.delta, 0)
    assert.equal(failed.modelResult.originalMaxScore, 6)
    assert.equal(failed.modelResult.maxScoreDelta, 0)
    assert.deepEqual(failed.modelResult.evidence[0].descriptorIds, ['ao4-1a'])
    assert.deepEqual(failed.modelResult.featuredEvidenceByThread, {
        'ao4-thread-a': ['e3', 'e8'],
    })

    const view = feedbackResult({ result: { score: 5 }, finalResult: failed })
    assert.equal(view.result.score, 5)
    assert.equal(view.evidenceResult, null)
    assert.equal(view.finalUnavailable, true)
})

test('inconsistent marks are rejected if they were not reconciled before sanitisation', () => {
    const invalid = final()
    invalid.result.score = 4
    assert.equal(sanitizeAIResult({ final_result: invalid }).finalResult.status, 'failed')
})

test('a reconciled score and its original value survive sanitisation', () => {
    const raw = final()
    raw.result.score = 3
    raw.result.breakdown[0].marks = 3
    raw.result.original_score = 2
    raw.result.delta = 1
    const clean = sanitizeAIResult({ final_result: raw }).finalResult
    assert.equal(clean.result.score, 3)
    assert.equal(clean.result.originalScore, 2)
    assert.equal(clean.result.delta, 1)
})

test('a reconciled maximum and its original value survive sanitisation', () => {
    const raw = final()
    raw.result.original_max_score = 12
    raw.result.max_score_delta = -6

    const clean = sanitizeAIResult({ final_result: raw }).finalResult

    assert.equal(clean.status, 'complete')
    assert.equal(clean.result.maxScore, 6)
    assert.equal(clean.result.originalMaxScore, 12)
    assert.equal(clean.result.maxScoreDelta, -6)
})

test('inconsistent maximum delta is rejected', () => {
    const raw = final()
    raw.result.original_max_score = 12

    assert.equal(sanitizeAIResult({ final_result: raw }).finalResult.status, 'failed')
})

test('featured nominations are deduplicated, limited, and checked against final thread assignments', () => {
    const raw = final()
    raw.result.evidence[2].descriptor_ids = ['ao4-thread-a', 'ao4-thread-b']
    raw.result.featured_evidence_by_thread = [
        { thread_id: 'ao4-thread-a', evidence_ids: ['e3', 'e3', 'e8', 'e9'] },
        { thread_id: 'ao4-thread-a', evidence_ids: ['e10'] },
        { thread_id: 'ao4-thread-b', evidence_ids: ['e1', 'unknown', 'e3'] },
        { thread_id: 'ao4-thread-c', evidence_ids: ['e1'] },
    ]

    const clean = sanitizeAIResult({ final_result: raw }).finalResult

    assert.equal(clean.status, 'complete')
    assert.deepEqual(clean.result.featuredEvidenceByThread, {
        'ao4-thread-a': ['e3', 'e8'],
        'ao4-thread-b': ['e3'],
    })
})

test('legacy final results without nominations still have an empty featured map', () => {
    const raw = final()
    delete raw.result.featured_evidence_by_thread

    const clean = sanitizeAIResult({ final_result: raw }).finalResult

    assert.equal(clean.status, 'complete')
    assert.deepEqual(clean.result.featuredEvidenceByThread, {})
})

test('final sanitiser excludes extra fields, including earlier segmentation output', () => {
    const raw = final()
    raw.result.unwanted = 'discard'
    raw.result.evidence[0].unwanted = 'discard'
    const clean = sanitizeAIResult({ final_result: raw, segmentation: { status: 'complete' } })
    assert.ok(!('segmentation' in clean))
    assert.ok(!('unwanted' in clean.finalResult.result))
    assert.ok(!('unwanted' in clean.finalResult.result.evidence[0]))
})

test('aggregation sanitiser preserves all evidence and descriptors without explanations', () => {
    const descriptorIds = Array.from({ length: 25 }, (_, index) => `ao4-${index + 1}a`)
    const evidence = Array.from({ length: 12 }, (_, index) => ({
        quote: ` Evidence ${index + 1}. `,
        descriptor_ids: descriptorIds,
        explanation: 'Obsolete aggregation explanation.',
        unwanted: 'discard',
    }))

    const clean = sanitizeAIResult({
        aggregation: { status: 'complete', result: { evidence } },
    }).aggregation

    assert.equal(clean.status, 'complete')
    assert.equal(clean.result.evidence.length, 12)
    assert.deepEqual(clean.result.evidence[0], {
        quote: 'Evidence 1.',
        descriptor_ids: descriptorIds,
    })
    assert.equal(clean.result.evidence[11].quote, 'Evidence 12.')
})
