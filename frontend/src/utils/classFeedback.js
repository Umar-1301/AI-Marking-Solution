import { feedbackResult } from './feedbackResult.js'
import { levelOf, lunaView } from './lunaView.js'
import { scoreView } from './scoreView.js'
import { wordDiff } from './wordDiff.js'

// The class points (backend services/classFeedback.js) as the panel draws
// them: each example as a word diff, the same orange additions and green
// corrections as the improvements tab (null when a point has no example), and
// its linked questions in order.
export function classPointsView(points) {
  return (Array.isArray(points) ? points : []).map(point => ({
    ...point,
    questions: Array.isArray(point.questions) ? point.questions : [],
    diff: point.example ? wordDiff(point.example.original, point.example.improved) : null,
  }))
}

// The skills card's rows (backend services/classFeedback.js): each skill of
// the mark scheme with one sentence on how the class does in it, in the
// order sent, strongest first. Anything without a key, name and sentence is
// left out.
const isText = value => typeof value === 'string' && value.length > 0

export function classSkillsList(skills) {
  return (Array.isArray(skills) ? skills : [])
    .filter(skill => isText(skill?.key) && isText(skill.label) && isText(skill.summary))
    .map(({ key, label, summary }) => ({ key, label, summary }))
}

const SCORE_BANDS = ['0–24%', '25–49%', '50–74%', '75–100%']

// How often the class panel asks again while the backend prepares the
// takeaway (backend routes/classFeedback.js answers at once, never waiting
// for the model).
export const CLASS_FEEDBACK_CHECK_MS = 4000

// When to ask again after an answer with this status, or null to stop: done,
// failed (only Try again asks then), or nothing to do until the page changes.
export function classFeedbackCheckDelay(status) {
  return status === 'preparing' ? CLASS_FEEDBACK_CHECK_MS : null
}

function levelNumber(band) {
  if (band === 'No credit') return 0
  const match = /^Level\s+(\d+)$/i.exec(band ?? '')
  return match ? Number(match[1]) : null
}

function markFor(row, checked) {
  const { result } = feedbackResult(row)
  const view = scoreView(result, checked)
  const luna = lunaView(row, checked)
  const score = luna?.pickedMark ?? (typeof view.scoreText === 'number' ? view.scoreText : null)
  const level = luna
    ? levelOf(luna, luna.pickedMark)
    : view.singleAo ? levelNumber(view.levels[0]?.band) : null
  return { score, maxScore: view.maxScore, level, singleAo: view.singleAo }
}

// Only visible results reach this function. The backend holds blind-check
// results out of `results` until the teacher completes the check.
export function classFeedbackSummary(results, checked = {}) {
  const scripts = results.map(row => ({
    mark: markFor(row, checked[row.studentId] ?? null),
  }))

  const useLevels = scripts.length > 0 && scripts.every(({ mark }) => mark.singleAo && mark.level !== null)
  const distribution = useLevels
    ? [...new Set(scripts.map(({ mark }) => mark.level))].sort((a, b) => a - b).map(level => ({
        label: level === 0 ? 'No credit' : `Level ${level}`,
        count: scripts.filter(script => script.mark.level === level).length,
      }))
    : SCORE_BANDS.map((label, index) => ({
        label,
        count: scripts.filter(({ mark }) => {
          if (!Number.isFinite(mark.score) || !Number.isFinite(mark.maxScore) || mark.maxScore <= 0) return false
          const percent = Math.max(0, Math.min(100, mark.score / mark.maxScore * 100))
          return Math.min(3, Math.floor(percent / 25)) === index
        }).length,
      }))
  const distributionCount = distribution.reduce((sum, item) => sum + item.count, 0)

  return {
    markedCount: scripts.length,
    distribution: {
      mode: useLevels ? 'levels' : 'scores',
      count: distributionCount,
      bars: distribution,
    },
  }
}
