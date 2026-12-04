import { levelName, markText } from './reviewText.js'

// What the Feedback page shows for one mark: the teacher's checked mark when
// there is one, otherwise the suggested mark. A checked mark is per-question,
// so it only replaces the suggestion on single-AO results.
// checked: { level, mark, markRange, maxMark, suggested: { level, mark } }.
export function scoreView(result, checked = null) {
  const breakdown = Array.isArray(result.breakdown) ? result.breakdown : []
  const singleAo = breakdown.length === 1
  const teacher = singleAo ? checked : null

  const teacherMark = teacher?.mark ?? (teacher?.markRange ? (teacher.markRange.min + teacher.markRange.max) / 2 : null)
  const percentage = teacherMark != null
    ? Math.round((teacherMark / teacher.maxMark) * 100)
    : result.percentage ?? Math.round((result.score / result.maxScore) * 100)
  const scoreText = !teacher ? result.score
    : teacher.mark ?? (teacher.markRange ? `${teacher.markRange.min}–${teacher.markRange.max}` : result.score)
  const teacherChanged = Boolean(teacher) && (
    teacher.level !== teacher.suggested?.level
    || (teacher.mark != null && teacher.mark !== teacher.suggested?.mark)
  )

  return {
    breakdown,
    singleAo,
    checkedByTeacher: Boolean(teacher),
    scoreText,
    maxScore: result.maxScore,
    // Colours the score only: the same thresholds the old result card used.
    tone: percentage >= 70 ? 'high' : percentage >= 50 ? 'mid' : 'low',
    // band: the scheme's band key, for looking up its descriptors.
    levels: breakdown
      .filter(item => item.awardedBand)
      .map(item => ({
        section: item.section,
        label: teacher ? levelName(teacher.level) : item.awardedBand,
        band: teacher ? `Level ${teacher.level}` : item.awardedBand,
      })),
    suggested: teacherChanged ? markText(teacher.suggested.level, teacher.suggested.mark, teacher.maxMark) : null,
  }
}
