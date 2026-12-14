import test from 'node:test'
import assert from 'node:assert/strict'
import { teacherFacingEnvelope, teacherFacingResult, teacherText } from '../src/services/teacherFacing.js'

// Made-up sentences, not real student work.
test('teacherText drops sentences with level lines, codes or engine words', () => {
    assert.equal(
        teacherText('The answer explains the storm. This meets the requirement for Level 2. It links ao4-3a to panic.'),
        'The answer explains the storm.'
    )
    assert.equal(teacherText('Ideas about the sea.: Level 2 Judgement.: Level 1'), '')
    assert.equal(teacherText('Marked by independent specialists, one per thread: Level 1.'), '')
    assert.equal(teacherText('Uses the quote well (matches: appropriate and relevant).'), 'Uses the quote well.')
    assert.equal(teacherText('A clear "personal" view! Calibrated score 2.4.'), 'A clear "personal" view!')
    assert.equal(teacherText(undefined), '')
})

test('teacherFacingResult keeps the overall level and quotes, drops codes', () => {
    const result = teacherFacingResult({
        score: 5, maxScore: 15,
        summary: 'Combined by a calibrated score: Level 2.',
        featuredEvidenceByThread: { a: ['e1'] },
        breakdown: [{
            section: 'AO4', awardedBand: 'Level 2', marks: 5, maxMarks: 15, summary: 'Skill one.: Level 2',
            reason: 'Needs more detail. Level 3 needs analysis.',
            evidenceSupportingAwardedBand: [{ descriptorId: 'ao4-2a', judgement: 'Meets Level 2.' }],
            nextBandRequirementNotMet: [{ descriptorId: 'ao4-3a' }],
        }],
        evidence: [{ evidenceId: 'e1', quote: 'the waves rose', descriptorIds: ['ao4-2a'], summary: 'Describes the sea. Meets Level 2.', explanation: 'Describes the sea.' }],
        actionableSteps: ['Add a quotation.', 'Reach Level 3 by analysing.'],
        studentOcrText: 'kept',
    })
    assert.equal(result.summary, '')
    assert.equal('featuredEvidenceByThread' in result, false)
    assert.deepEqual(result.breakdown[0], { section: 'AO4', awardedBand: 'Level 2', marks: 5, maxMarks: 15, summary: '', reason: 'Needs more detail.' })
    assert.deepEqual(result.evidence[0], { evidenceId: 'e1', quote: 'the waves rose', summary: 'Describes the sea.', explanation: 'Describes the sea.' })
    assert.deepEqual(result.actionableSteps, ['Add a quotation.'])
    assert.equal(result.studentOcrText, 'kept')
})

test('teacherFacingEnvelope also strips engine internals, and passes failures through', () => {
    const envelope = teacherFacingEnvelope({ status: 'complete', result: { engine: { level: 2, fineScore: 2.2, schemeKey: 'x', threads: [] }, evidence: [] } })
    assert.deepEqual(envelope.result.engine, { level: 2, threads: [] })
    assert.deepEqual(
        teacherFacingEnvelope({ status: 'invalid', reason: 'Using specialist marking for AO4', modelResult: { evidence: [] } }),
        { status: 'invalid' }
    )
    assert.equal(teacherFacingEnvelope(null), null)
    assert.equal(teacherFacingResult(null), null)
})

test('teacher-facing quote feedback stays separate from the marked evidence', () => {
    const result = teacherFacingEnvelope({
        status: 'complete',
        result: { score: 5, evidence: [{ evidenceId: 'a-1', quote: 'The path is hidden.', summary: 'Original.', explanation: 'Original.' }] },
        quoteFeedback: [{
            evidenceIds: ['a-1'], quote: 'The path is hidden.',
            summary: 'Danger is clearer',
            explanation: 'The hidden path makes the risk concrete. Level 2 was awarded.',
        }],
        threadComments: [
            { threadKey: 'a', label: 'Ideas', relativePosition: 'strongest',
              comment: 'Your ideas are the strongest part of this response.' },
            { threadKey: 'b', label: 'Judgement', relativePosition: 'weakest',
              comment: 'Your judgement needs more detail. Level 2 was awarded.' },
        ],
        levelSummary: 'Your ideas are strongest, while limited judgement holds this response back.',
    })
    assert.equal(result.result.score, 5)
    assert.equal(result.result.evidence[0].explanation, 'Original.')
    assert.equal(result.quoteFeedback[0].explanation, 'The hidden path makes the risk concrete.')
    assert.equal(result.levelSummary, 'Your ideas are strongest, while limited judgement holds this response back.')
    assert.deepEqual(result.threadComments, [
        { label: 'Ideas', relativePosition: 'strongest',
          comment: 'Your ideas are the strongest part of this response.' },
        { label: 'Judgement', relativePosition: 'weakest',
          comment: 'Your judgement needs more detail.' },
    ])
})

function lunaEnvelope() {
    return {
        status: 'complete', markingRoute: 'luna',
        result: {
            score: 6, maxScore: 15, summary: 'Marked by Luna: range 5–7, middle mark 6.',
            breakdown: [{ section: 'AO4', awardedBand: 'Level 2', marks: 6, maxMarks: 15,
                summary: 'Level 2 for clear comments. It matches ao4-2a.' }],
            evidence: [{ evidenceId: 'e1', quote: 'The verb tilted shows danger.',
                summary: 'You pick a precise verb.', explanation: 'Shows Level 3 analysis.' }],
            engine: { level: 2, mark: 6, maxMark: 15, fineScore: null, schemeKey: '0123456789abcdef',
                combineMode: null, runsPerThread: null, borderline: true, borderlineLevels: [2, 3], threads: [] },
        },
        quoteFeedback: [{ evidenceIds: ['e1'], quote: 'The verb tilted shows danger.',
            summary: 'You pick a precise verb.', explanation: '' }],
        levelSummary: 'Secure Level 2 with moments of Level 3.',
        luna: {
            lowMark: 5, midMark: 6, highMark: 7, maxMark: 15,
            markOptions: [{ mark: 5, level: 2 }, { mark: 6, level: 2 }, { mark: 7, level: 3 }],
            rangeFeedback: 'Level 2 for clear comments. The specialist agreed.',
            skills: [{ key: 'a', label: 'Ideas' }],
            quoteSkills: [{ evidenceId: 'e1', threadKeys: ['a'] }],
            stages: { quotes: { status: 'complete' }, feedback: { status: 'failed', reason: 'HTTP 500' } },
            improvements: { status: 'complete', targets: [
                { fromLevel: 2, toLevel: 3, marks: '5–6', status: 'complete', dropped: 0, changes: [
                    { start: 0, end: 16, original: 'Yusuf is scared.',
                        improved: 'Yusuf is scared. The thread of fear grows.', threadKeys: ['a'],
                        reason: 'Reaches Level 3 analysis. Uses thread a.' },
                ] },
                { fromLevel: 3, toLevel: 4, marks: '7', status: 'failed', reason: 'HTTP 500' },
            ] },
        },
    }
}

test('Luna results keep level sentences but still drop codes and engine words', () => {
    const envelope = teacherFacingEnvelope(lunaEnvelope())
    assert.equal(envelope.result.breakdown[0].summary, 'Level 2 for clear comments.')
    assert.equal(envelope.result.evidence[0].explanation, 'Shows Level 3 analysis.')
    assert.equal(envelope.levelSummary, 'Secure Level 2 with moments of Level 3.')
    assert.equal(envelope.luna.rangeFeedback, 'Level 2 for clear comments.')
    assert.equal(envelope.luna.improvements.targets[0].changes[0].reason, 'Reaches Level 3 analysis.')
    assert.equal('schemeKey' in envelope.result.engine, false)
})

test('Luna level summaries go out cleaned; one cleaned to nothing drops them all', () => {
    const send = levelSummaries => teacherFacingEnvelope({
        ...lunaEnvelope(), luna: { ...lunaEnvelope().luna, levelSummaries },
    }).luna
    assert.deepEqual(send([
        { level: 2, summary: 'Clear comments, but simple judgements.' },
        { level: 3, summary: 'Your verb analysis lifts this higher. It matches ao4-3a.' },
    ]).levelSummaries, [
        { level: 2, summary: 'Clear comments, but simple judgements.' },
        { level: 3, summary: 'Your verb analysis lifts this higher.' },
    ])
    assert.equal('levelSummaries' in send([
        { level: 2, summary: 'Matches ao4-2a.' },
        { level: 3, summary: 'Your verb analysis lifts this higher.' },
    ]), false)
    assert.equal('levelSummaries' in teacherFacingEnvelope(lunaEnvelope()).luna, false)
})

test('Luna quote cards need only what works, and essay text is never filtered', () => {
    const envelope = teacherFacingEnvelope(lunaEnvelope())
    assert.deepEqual(envelope.quoteFeedback, [{ evidenceIds: ['e1'], quote: 'The verb tilted shows danger.',
        summary: 'You pick a precise verb.', explanation: '' }])
    const [ready] = envelope.luna.improvements.targets
    assert.equal(ready.changes[0].improved, 'Yusuf is scared. The thread of fear grows.')
    assert.equal(ready.changes[0].original, 'Yusuf is scared.')
})

test('Luna stage and improvement failure reasons are not sent to the browser', () => {
    const { luna } = teacherFacingEnvelope(lunaEnvelope())
    assert.deepEqual(luna.stages, { quotes: { status: 'complete' }, feedback: { status: 'failed' } })
    assert.equal('reason' in luna.improvements.targets[1], false)
})

test('other results still drop level sentences and cards without an explanation', () => {
    const envelope = teacherFacingEnvelope({ ...lunaEnvelope(), markingRoute: undefined, luna: undefined })
    assert.equal(envelope.result.evidence[0].explanation, '')
    assert.equal(envelope.levelSummary, undefined)
    assert.equal(envelope.quoteFeedback, undefined)
    assert.equal(envelope.luna, undefined)
})

test('failure reasons stay on the server: the page needs only the status', () => {
    for (const reason of ['LUNA_GENERAL_API_KEY is not configured', 'HTTP 429', 'TokenMismatchError',
        'Aggregation requires an awarded rubric band']) {
        for (const status of ['failed', 'skipped']) {
            assert.deepEqual(teacherFacingEnvelope({ status, reason }), { status })
        }
    }
})
