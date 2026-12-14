import test from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeAIResult } from '../utils/sanitize.js'

// Made-up text, not real student work.
const ESSAY = 'Yusuf is scared. The verb tilted shows danger. This is effective.'

function lunaRaw(edit = () => {}, essay = ESSAY) {
    const final = {
        status: 'complete', marking_route: 'luna',
        result: {
            score: 6, original_score: 6, delta: 0, max_score: 15, original_max_score: 15, max_score_delta: 0,
            summary: 'Marked by Luna: range 5–7, middle mark 6.',
            breakdown: [{ section: 'AO4', awarded_band: 'Level 2', marks: 6, max_marks: 15,
                summary: 'Level 2 for clear comments.' }],
            evidence: [{ evidence_id: 'e1', quote: 'The verb tilted shows danger.',
                summary: 'You pick out a precise verb.', explanation: 'Picks out a verb.',
                descriptor_ids: ['ao4-3a'] }],
            teacher_review_required: false, featured_evidence_by_thread: [],
            engine: { level: 2, mark: 6, max_mark: 15, combine_mode: null, runs_per_thread: null,
                fine_score: null, scheme_key: null, borderline: true, borderline_levels: [2, 3], threads: [] },
        },
        quote_feedback: [{ evidence_ids: ['e1'], quote: 'The verb tilted shows danger.',
            summary: 'You pick out a precise verb.' }],
        luna: {
            low_mark: 5, mid_mark: 6, high_mark: 7, max_mark: 15,
            mark_options: [{ mark: 5, level: 2 }, { mark: 6, level: 2 }, { mark: 7, level: 3 }],
            range_feedback: 'Level 2 for clear comments; Level 3 needs more analysis.',
            skills: [{ key: 'a', label: 'Ideas' }, { key: 'b', label: 'Judgement' }],
            quote_skills: [{ evidence_id: 'e1', thread_keys: ['a'] }],
            stages: { quotes: { status: 'complete' }, feedback: { status: 'complete' } },
            improvements: { status: 'complete', targets: [
                { from_level: 2, to_level: 3, marks: '5–6', status: 'complete', dropped: 0, changes: [
                    { start: 0, end: 16, original: 'Yusuf is scared.',
                        improved: 'Yusuf is terrified, as the sea overwhelms him.',
                        thread_keys: ['a'], reason: 'It explains the effect.' },
                ] },
                { from_level: 3, to_level: 4, marks: '7', status: 'failed', reason: 'HTTP 500' },
            ] },
        },
    }
    edit(final)
    return { score: 5, maxScore: 15, student_ocr_text: essay, final_result: final }
}

const INVALID = { status: 'failed', reason: 'Invalid final marking result' }

test('a valid Luna result keeps its range, quotes, skills and improvements', () => {
    const { finalResult } = sanitizeAIResult(lunaRaw())
    assert.equal(finalResult.status, 'complete')
    assert.equal(finalResult.markingRoute, 'luna')
    assert.equal(finalResult.result.score, 6)
    assert.deepEqual(finalResult.quoteFeedback, [{ evidenceIds: ['e1'],
        quote: 'The verb tilted shows danger.', summary: 'You pick out a precise verb.', explanation: '' }])
    const { luna } = finalResult
    assert.deepEqual([luna.lowMark, luna.midMark, luna.highMark, luna.maxMark], [5, 6, 7, 15])
    assert.deepEqual(luna.markOptions, [{ mark: 5, level: 2 }, { mark: 6, level: 2 }, { mark: 7, level: 3 }])
    assert.equal(luna.rangeFeedback, 'Level 2 for clear comments; Level 3 needs more analysis.')
    assert.deepEqual(luna.skills, [{ key: 'a', label: 'Ideas' }, { key: 'b', label: 'Judgement' }])
    assert.deepEqual(luna.quoteSkills, [{ evidenceId: 'e1', threadKeys: ['a'] }])
    assert.deepEqual(luna.stages, { quotes: { status: 'complete' }, feedback: { status: 'complete' } })
    assert.deepEqual(luna.improvements, { status: 'complete', targets: [
        { fromLevel: 2, toLevel: 3, marks: '5–6', status: 'complete', dropped: 0, changes: [
            { start: 0, end: 16, original: 'Yusuf is scared.',
                improved: 'Yusuf is terrified, as the sea overwhelms him.',
                threadKeys: ['a'], reason: 'It explains the effect.' },
        ] },
        { fromLevel: 3, toLevel: 4, marks: '7', status: 'failed', reason: 'HTTP 500' },
    ] })
})

test('a quote that is not in the essay invalidates the result', () => {
    const { finalResult } = sanitizeAIResult(lunaRaw(final => {
        final.result.evidence[0].quote = 'An invented sentence.'
        final.quote_feedback[0].quote = 'An invented sentence.'
    }))
    assert.deepEqual(finalResult, INVALID)
})

test('a Luna result without quotes keeps its mark and range', () => {
    const { finalResult } = sanitizeAIResult(lunaRaw(final => {
        final.result.evidence = []
        delete final.quote_feedback
        final.luna.quote_skills = []
        final.luna.stages.quotes = { status: 'failed', reason: 'HTTP 500' }
    }))
    assert.equal(finalResult.status, 'complete')
    assert.equal(finalResult.result.score, 6)
    assert.deepEqual(finalResult.luna.stages.quotes, { status: 'failed', reason: 'HTTP 500' })
})

test('the range must hold together, or the result is invalid', () => {
    for (const edit of [
        final => { final.luna.mid_mark = 7 },
        final => { final.luna.low_mark = 3 },
        final => { final.luna.mark_options = final.luna.mark_options.slice(1) },
        final => { final.luna.max_mark = 20 },
        final => { final.result.engine.mark = 5 },
    ]) {
        assert.deepEqual(sanitizeAIResult(lunaRaw(edit)).finalResult, INVALID)
    }
})

test('a change that does not cut out its own words drops only the improvements', () => {
    const { finalResult } = sanitizeAIResult(lunaRaw(final => {
        final.luna.improvements.targets[0].changes[0].start = 1
    }))
    assert.equal(finalResult.result.score, 6)
    assert.deepEqual(finalResult.luna.improvements, { status: 'failed', reason: 'Invalid improvements' })
})

test('changes with unknown skills, overlaps or over-long wording drop the improvements', () => {
    for (const edit of [
        final => { final.luna.improvements.targets[0].changes[0].thread_keys = ['z'] },
        final => { final.luna.improvements.targets[0].changes.push({
            ...final.luna.improvements.targets[0].changes[0] }) },
        final => { final.luna.improvements.targets[0].changes[0].improved = 'x'.repeat(1501) },
        final => { final.luna.improvements.targets[0].to_level = 4 },
    ]) {
        assert.deepEqual(sanitizeAIResult(lunaRaw(edit)).finalResult.luna.improvements,
            { status: 'failed', reason: 'Invalid improvements' })
    }
})

test('positions shift back by the leading whitespace the stored essay loses', () => {
    const { finalResult } = sanitizeAIResult(lunaRaw(final => {
        Object.assign(final.luna.improvements.targets[0].changes[0], { start: 3, end: 19 })
    }, '\n  ' + ESSAY))
    const [change] = finalResult.luna.improvements.targets[0].changes
    assert.deepEqual([change.start, change.end], [0, 16])
})

test('quote skills for an unknown quote or skill are dropped', () => {
    const { finalResult } = sanitizeAIResult(lunaRaw(final => {
        final.luna.quote_skills.push({ evidence_id: 'nope', thread_keys: ['a'] },
            { evidence_id: 'e1', thread_keys: ['z'] })
    }))
    assert.deepEqual(finalResult.luna.quoteSkills, [{ evidenceId: 'e1', threadKeys: ['a'] }])
})

const SUMMARIES = [{ level: 2, summary: 'Clear comments on fear, but simple judgements.' },
    { level: 3, summary: 'Your analysis of the verb lifts this higher.' }]

test('a summary for each level in the range is kept', () => {
    const { finalResult } = sanitizeAIResult(lunaRaw(final => {
        final.luna.level_summaries = SUMMARIES.map(item => ({ ...item, summary: ` ${item.summary} ` }))
    }))
    assert.deepEqual(finalResult.luna.levelSummaries, SUMMARIES)
})

test('level summaries that do not cover exactly the range levels are dropped, the result kept', () => {
    for (const levelSummaries of [
        [SUMMARIES[0]],
        [...SUMMARIES, { level: 4, summary: 'Higher still.' }],
        [SUMMARIES[0], SUMMARIES[0]],
        [SUMMARIES[1], SUMMARIES[0]],
        [SUMMARIES[0], { level: 3, summary: '   ' }],
        [SUMMARIES[0], { level: 3, summary: 'x'.repeat(141) }],
        [SUMMARIES[0], { level: '3', summary: 'Lifted.' }],
        'Clear comments.',
    ]) {
        const { finalResult } = sanitizeAIResult(lunaRaw(final => { final.luna.level_summaries = levelSummaries }))
        assert.equal(finalResult.status, 'complete')
        assert.equal(finalResult.luna.levelSummaries, undefined)
    }
})

test('a range inside one level has no level summaries', () => {
    const { finalResult } = sanitizeAIResult(lunaRaw(final => {
        final.luna.mark_options = [{ mark: 5, level: 2 }, { mark: 6, level: 2 }, { mark: 7, level: 2 }]
        final.luna.level_summaries = [SUMMARIES[0]]
    }))
    assert.equal(finalResult.status, 'complete')
    assert.equal(finalResult.luna.levelSummaries, undefined)
})
