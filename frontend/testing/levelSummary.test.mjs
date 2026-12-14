// Run with: node --test frontend/testing/levelSummary.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { whyThisLevel } from '../src/utils/levelSummary.js'
import { scoreView } from '../src/utils/scoreView.js'

const result = {
    score: 11, maxScore: 15,
    breakdown: [{ section: 'AO4', awardedBand: 'Level 4', marks: 11, maxMarks: 15 }],
}
const comments = [
    { label: 'Evaluation', relativePosition: 'strongest', comment: 'Your evaluation is the strongest skill.' },
    { label: 'Use of references', relativePosition: 'weakest', comment: 'References are the weakest skill.' },
]
const summary = 'Sharp evaluation of the writer\'s methods, held back by references that stay general.'

test("the marker's level summary is one line", () => {
    assert.deepEqual(
        whyThisLevel({ result, view: scoreView(result), levelSummary: summary, threadComments: comments }),
        [{ label: null, text: summary }]
    )
})

test('older results give the strongest and weakest skill as a line each', () => {
    assert.deepEqual(
        whyThisLevel({ result, view: scoreView(result), levelSummary: '', threadComments: comments }),
        [
            { label: 'Strongest', text: 'Evaluation' },
            { label: 'Weakest', text: 'Use of references' },
        ]
    )
})

test('without a strongest and weakest pair, the first skill comment is the line', () => {
    const similar = [{ label: 'Evaluation', relativePosition: 'similar', comment: 'Clear support for this skill was not identified.' }]
    assert.deepEqual(
        whyThisLevel({ result, view: scoreView(result), threadComments: similar }),
        [{ label: null, text: 'Clear support for this skill was not identified.' }]
    )
})

test('nothing to show gives no lines', () => {
    assert.deepEqual(whyThisLevel({ result, view: scoreView(result) }), [])
    assert.deepEqual(whyThisLevel({ result, view: scoreView(result), levelSummary: '', threadComments: null }), [])
})

test("it's hidden once the teacher has moved the band", () => {
    const view = scoreView(result, { level: 3, mark: 8, maxMark: 15, suggested: { level: 4, mark: 11 } })
    assert.deepEqual(whyThisLevel({ result, view, levelSummary: summary, threadComments: comments }), [])
})

test('it stays when the teacher kept the band and only changed the mark', () => {
    const view = scoreView(result, { level: 4, mark: 12, maxMark: 15, suggested: { level: 4, mark: 11 } })
    assert.deepEqual(whyThisLevel({ result, view, levelSummary: summary }), [{ label: null, text: summary }])
})

// Luna ranges across two levels carry a summary for each level in the range.
const lunaResult = {
    score: 6, maxScore: 15,
    breakdown: [{ section: 'AO4', awardedBand: 'Level 2', marks: 6, maxMarks: 15 }],
    engine: { level: 2, mark: 6 },
}
const LOWER = 'Clear comments on fear, but your judgements stay simple.'
const HIGHER = 'Your analysis of the verb lifts this into the higher band.'
const levelSummaries = [{ level: 2, summary: LOWER }, { level: 3, summary: HIGHER }]

test("with a summary for each level, the row explains the level it shows", () => {
    assert.deepEqual(
        whyThisLevel({ result: lunaResult, view: scoreView(lunaResult), levelSummary: summary,
            levelSummaries, level: 2 }),
        [{ label: null, text: LOWER }]
    )
})

test("after the teacher moves the level, it explains the teacher's level instead of hiding", () => {
    const view = scoreView(lunaResult, { level: 3, mark: 7, maxMark: 15, suggested: { level: 2, mark: 6 } })
    assert.deepEqual(
        whyThisLevel({ result: lunaResult, view, levelSummary: summary, levelSummaries, level: 3 }),
        [{ label: null, text: HIGHER }]
    )
})

test('a level with no summary of its own falls back to the old rules', () => {
    const view = scoreView(lunaResult, { level: 4, mark: 11, maxMark: 15, suggested: { level: 2, mark: 6 } })
    assert.deepEqual(whyThisLevel({ result: lunaResult, view, levelSummary: summary, levelSummaries, level: 4 }), [])
    assert.deepEqual(
        whyThisLevel({ result: lunaResult, view: scoreView(lunaResult), levelSummary: summary, level: 2 }),
        [{ label: null, text: summary }]
    )
})
