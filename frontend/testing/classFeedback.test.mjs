// Run with: node --test frontend/testing/classFeedback.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CLASS_FEEDBACK_CHECK_MS, classFeedbackCheckDelay, classFeedbackSummary, classPointsView, classSkillsList,
} from '../src/utils/classFeedback.js'

// Made-up wording, not real student work.
test('each class point carries its example as a word diff, drawn like the improvements tab', () => {
  const [point, plain] = classPointsView([
    { title: "Points aren't developed", count: 18,
      example: { original: 'The verb tilted shows danger.', improved: 'The verb tilted shows danger, as if the boat could capsize.' },
      questions: ['What does your quotation show?', 'Which word does the most work?'] },
    { title: 'Quotes', count: 2, example: null },
  ])
  assert.equal(point.title, "Points aren't developed")
  assert.deepEqual(point.questions, ['What does your quotation show?', 'Which word does the most work?'])
  assert.deepEqual(plain.questions, [])
  assert.deepEqual(point.diff, [
    { type: 'same', text: 'The verb tilted shows danger' },
    { type: 'add', text: ', as if the boat could capsize' },
    { type: 'same', text: '.' },
  ])
  assert.equal(plain.diff, null)
  assert.deepEqual(classPointsView(undefined), [])
})

test('the skills card lists the skills as sent, strongest first; anything unusable is left out', () => {
  const skills = [
    { key: 'a', label: 'Ideas', summary: 'Most students pick out the main ideas.' },
    { key: 'b', label: 'Judgement', summary: 'Judgements are stated rather than argued.' },
  ]
  assert.deepEqual(classSkillsList(skills), skills)
  assert.deepEqual(classSkillsList([...skills, { key: 'c', label: 'References' }, null, { label: 'x', summary: 'y' }]),
    skills)
  for (const value of [undefined, null, 'skills', {}]) assert.deepEqual(classSkillsList(value), [])
})

test('the panel asks again only while the takeaway is being prepared', () => {
  assert.equal(CLASS_FEEDBACK_CHECK_MS, 4000)
  assert.equal(classFeedbackCheckDelay('preparing'), 4000)
  // Done, failed or limited (Try again asks), or nothing to do until the
  // page changes.
  for (const status of ['complete', 'failed', 'limited', 'insufficient', 'waiting', undefined, 'unknown']) {
    assert.equal(classFeedbackCheckDelay(status), null, status)
  }
})

function row(studentId, score, level, comments = []) {
  const result = {
    score, maxScore: 15,
    breakdown: [{ section: 'AO4', awardedBand: `Level ${level}` }],
  }
  return {
    studentId, result,
    finalResult: { status: 'complete', result, threadComments: comments },
  }
}

test('a saved teacher mark moves a Luna script to its chosen level', () => {
  const ordinary = row(1, 5, 2, [
    { label: 'Ideas', relativePosition: 'strongest' },
    { label: 'Judgement', relativePosition: 'weakest' },
  ])
  const luna = row(2, 6, 2, [
    { label: 'Ideas', relativePosition: 'weakest' },
    { label: 'Judgement', relativePosition: 'strongest' },
  ])
  luna.finalResult.markingRoute = 'luna'
  luna.finalResult.luna = {
    lowMark: 5, midMark: 6, highMark: 7, maxMark: 15,
    markOptions: [{ mark: 5, level: 2 }, { mark: 6, level: 2 }, { mark: 7, level: 3 }],
  }

  const summary = classFeedbackSummary([ordinary, luna], {
    2: { level: 3, mark: 7, maxMark: 15, suggested: { level: 2, mark: 6 } },
  })
  assert.deepEqual(summary.distribution, {
    mode: 'levels', count: 2,
    bars: [{ label: 'Level 2', count: 1 }, { label: 'Level 3', count: 1 }],
  })
})

test('mixed assessment objectives use score bands and omit unscored rows', () => {
  const multi = row(1, 10, 2)
  multi.result = {
    score: 25, maxScore: 40,
    breakdown: [
      { section: 'AO5', awardedBand: 'Level 3' },
      { section: 'AO6', awardedBand: 'Level 2' },
    ],
  }
  multi.finalResult.result = multi.result
  const unscored = row(2, null, 1)
  unscored.result.score = null

  const summary = classFeedbackSummary([multi, unscored])
  assert.equal(summary.distribution.mode, 'scores')
  assert.equal(summary.distribution.count, 1)
  assert.deepEqual(summary.distribution.bars.map(item => item.count), [0, 0, 1, 0])
})

test('a normal teacher check replaces the suggested level, including no credit', () => {
  const summary = classFeedbackSummary([row(1, 2, 1)], {
    1: { level: 0, mark: 0, maxMark: 15, suggested: { level: 1, mark: 2 } },
  })
  assert.deepEqual(summary.distribution.bars, [{ label: 'No credit', count: 1 }])
})
