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
