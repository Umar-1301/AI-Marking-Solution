// Run with: node --test frontend/testing/lunaView.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { improvementsFor, levelOf, lunaQuoteFeedback, lunaView, skillNames } from '../src/utils/lunaView.js'

const luna = (overrides = {}) => ({
    lowMark: 5, midMark: 6, highMark: 7, maxMark: 15,
    markOptions: [{ mark: 5, level: 2 }, { mark: 6, level: 2 }, { mark: 7, level: 3 }],
    rangeFeedback: 'Level 2 for clear comments.',
    skills: [{ key: 'a', label: 'Ideas' }, { key: 'b', label: 'Judgement' }],
    quoteSkills: [{ evidenceId: 'e1', threadKeys: ['b', 'a'] }],
    stages: { quotes: { status: 'complete' }, feedback: { status: 'complete' } },
    improvements: { status: 'complete', targets: [
        { fromLevel: 2, toLevel: 3, marks: '5–6', status: 'complete', dropped: 1, changes: [
            { start: 0, end: 16, original: 'Yusuf is scared.',
                improved: 'Yusuf is terrified, as the sea overwhelms him.', threadKeys: ['a'], reason: 'Explains.' },
        ] },
        { fromLevel: 3, toLevel: 4, marks: '7', status: 'failed', dropped: 0, changes: [] },
    ] },
    ...overrides,
})
const row = (block = luna(), evidence = [{ evidenceId: 'e1', quote: 'q1' }]) => ({
    studentId: 3,
    finalResult: { status: 'complete', markingRoute: 'luna', luna: block, result: { evidence } },
})

test('rows not marked by Luna have no Luna view', () => {
    assert.equal(lunaView({ finalResult: { status: 'complete', result: {} } }), null)
    assert.equal(lunaView({ finalResult: { status: 'failed', reason: 'x' } }), null)
    assert.equal(lunaView({ finalResult: null }), null)
})

test("the picked mark is the teacher's saved mark inside the range, else the middle mark", () => {
    assert.equal(lunaView(row()).pickedMark, 6)
    assert.equal(lunaView(row(), { mark: 7 }).pickedMark, 7)
    assert.equal(lunaView(row(), { mark: 12 }).pickedMark, 6)
    assert.equal(lunaView(row()).rangeText, '5–7')
    assert.equal(lunaView(row(luna({ lowMark: 15, midMark: 15, highMark: 15 }))).rangeText, '15')
})

test('levels and skill names come from the range and the scheme order', () => {
    const view = lunaView(row())
    assert.equal(levelOf(view, 7), 3)
    assert.deepEqual(skillNames(view, view.quoteSkills.e1), ['Ideas', 'Judgement'])
    assert.deepEqual(skillNames(view, undefined), [])
})

test("a mark's level picks its improvements, with the share of words kept", () => {
    const ready = improvementsFor(lunaView(row()), 6)
    assert.equal(ready.state, 'ready')
    assert.equal(ready.toLevel, 3)
    assert.equal(ready.count, 1)
    assert.equal(ready.percent, 67)
    assert.equal(ready.dropped, 1)
    assert.equal(ready.changes[0].number, 1)
    assert.deepEqual(ready.changes[0].diff[0], { type: 'same', text: 'Yusuf is ' })
})

test('a failed level, failed improvements and the top band each say so', () => {
    assert.deepEqual(improvementsFor(lunaView(row()), 7), { state: 'unavailable', level: 3 })
    assert.deepEqual(improvementsFor(lunaView(row(luna({ improvements: { status: 'failed', targets: [] } }))), 6),
        { state: 'unavailable', level: 2 })
    const top = luna({ lowMark: 13, midMark: 14, highMark: 15,
        markOptions: [{ mark: 13, level: 5 }, { mark: 14, level: 5 }, { mark: 15, level: 5 }],
        improvements: { status: 'complete', targets: [] } })
    assert.deepEqual(improvementsFor(lunaView(row(top)), 14), { state: 'top', level: 5 })
})

test('quote and feedback availability flags', () => {
    const view = lunaView(row())
    assert.equal(view.quotesAvailable, true)
    assert.equal(view.feedbackAvailable, true)
    const noFeedback = lunaView(row(luna({ stages: { quotes: { status: 'complete' }, feedback: { status: 'failed' } } })))
    assert.equal(noFeedback.quotesAvailable, true)
    assert.equal(noFeedback.feedbackAvailable, false)
    assert.equal(lunaView(row(luna(), [])).quotesAvailable, false)
})

test('evidence without quote feedback gets a placeholder, in evidence order, with no reason text', () => {
    const evidence = [
        { evidenceId: 'e1', quote: 'one', explanation: 'internal reason 1' },
        { evidenceId: 'e2', quote: 'two', explanation: 'internal reason 2' },
        { evidenceId: 'e3', quote: 'three', explanation: 'internal reason 3' },
    ]
    const feedback = [{ evidenceIds: ['e2'], quote: 'two', summary: 'S', explanation: 'E' }]
    const result = lunaQuoteFeedback(evidence, feedback)
    assert.deepEqual(result[0], feedback[0])
    assert.deepEqual(result.slice(1), [
        { evidenceIds: ['e1'], quote: 'one', summary: '', explanation: '' },
        { evidenceIds: ['e3'], quote: 'three', summary: '', explanation: '' },
    ])
    assert.ok(!JSON.stringify(result).includes('internal reason'))
    assert.deepEqual(lunaQuoteFeedback(evidence, null).length, 3)
    assert.deepEqual(lunaQuoteFeedback([], feedback), feedback)
})

test('the summary for each level in the range comes through, or none', () => {
    const levelSummaries = [{ level: 2, summary: 'Clear comments.' }, { level: 3, summary: 'Verb analysis.' }]
    assert.deepEqual(lunaView(row(luna({ levelSummaries }))).levelSummaries, levelSummaries)
    assert.deepEqual(lunaView(row()).levelSummaries, [])
})
