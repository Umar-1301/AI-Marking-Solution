// Run with: node --test frontend/testing/scoreView.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { scoreView } from '../src/utils/scoreView.js'

const singleAo = {
    score: 11, maxScore: 15, percentage: 73,
    breakdown: [{ section: 'AO4', awardedBand: 'Level 4', marks: 11, maxMarks: 15 }],
}

test('shows the suggested mark when the teacher has not checked it', () => {
    const view = scoreView(singleAo)
    assert.equal(view.scoreText, 11)
    assert.equal(view.maxScore, 15)
    assert.equal(view.tone, 'high')
    assert.deepEqual(view.levels, [{ section: 'AO4', label: 'Level 4', band: 'Level 4' }])
    assert.equal(view.suggested, null)
})

test("the teacher's checked mark replaces the suggestion", () => {
    const checked = { level: 3, mark: 7, maxMark: 15, suggested: { level: 4, mark: 11 } }
    const view = scoreView(singleAo, checked)
    assert.equal(view.scoreText, 7)
    assert.equal(view.tone, 'low')
    assert.deepEqual(view.levels, [{ section: 'AO4', label: 'Level 3', band: 'Level 3' }])
    assert.equal(view.suggested, 'Level 4 · 11/15')
})

test('a checked level with a mark range shows the range', () => {
    const checked = { level: 2, mark: null, markRange: { min: 5, max: 8 }, maxMark: 15, suggested: { level: 2, mark: null } }
    const view = scoreView(singleAo, checked)
    assert.equal(view.scoreText, '5–8')
    assert.equal(view.tone, 'low')
    assert.equal(view.suggested, null)
})

test('No credit reads as words, not Level 0', () => {
    const checked = { level: 0, mark: 0, maxMark: 15, suggested: { level: 1, mark: 2 } }
    assert.equal(scoreView(singleAo, checked).levels[0].label, 'No credit')
})

test('multi-AO results ignore a single checked mark and list every AO', () => {
    const multi = {
        score: 24, maxScore: 40,
        breakdown: [
            { section: 'AO5', awardedBand: 'Level 3', marks: 15, maxMarks: 24 },
            { section: 'AO6', awardedBand: 'Level 3', marks: 9, maxMarks: 16 },
        ],
    }
    const view = scoreView(multi, { level: 4, mark: 30, maxMark: 40, suggested: { level: 3, mark: 24 } })
    assert.equal(view.scoreText, 24)
    assert.equal(view.tone, 'mid')
    assert.equal(view.singleAo, false)
    assert.deepEqual(view.levels.map(level => level.section), ['AO5', 'AO6'])
})

test('a result without a breakdown still has a score', () => {
    const view = scoreView({ score: 3, maxScore: 10 })
    assert.equal(view.scoreText, 3)
    assert.equal(view.tone, 'low')
    assert.deepEqual(view.levels, [])
})
