import { keptWords, percentKept, wordDiff } from './wordDiff.js'

// The Luna parts of one Feedback page row (finalResult.markingRoute 'luna'),
// or null for any other row. checked: the teacher's saved mark, if any
// (GET /results `checked`); a saved mark inside the range is the picked mark.
export function lunaView(row, checked = null) {
  const final = row?.finalResult
  const luna = final?.status === 'complete' && final.markingRoute === 'luna' ? final.luna : null
  if (!luna) return null
  const inRange = mark => Number.isInteger(mark) && mark >= luna.lowMark && mark <= luna.highMark
  return {
    lowMark: luna.lowMark,
    midMark: luna.midMark,
    highMark: luna.highMark,
    maxMark: luna.maxMark,
    rangeText: luna.lowMark === luna.highMark ? `${luna.lowMark}` : `${luna.lowMark}–${luna.highMark}`,
    markOptions: luna.markOptions ?? [],
    rangeFeedback: luna.rangeFeedback ?? '',
    // [{ level, summary }]: a "why this level" for each level in the range.
    levelSummaries: luna.levelSummaries ?? [],
    skills: luna.skills ?? [],
    quoteSkills: Object.fromEntries((luna.quoteSkills ?? []).map(item => [item.evidenceId, item.threadKeys])),
    quotesAvailable: luna.stages?.quotes?.status === 'complete'
      && (final.result?.evidence ?? []).length > 0,
    feedbackAvailable: luna.stages?.feedback?.status === 'complete',
    pickedMark: inRange(checked?.mark) ? checked.mark : luna.midMark,
    improvements: luna.improvements ?? null,
  }
}

// The quote feedback plus a bare placeholder for every chosen quote that has
// none (the what-went-well step failed or skipped it), so the quote still
// shows in the essay with its number and skill label. The evidence's own
// explanation is the internal reason the quote was chosen: never shown.
export function lunaQuoteFeedback(evidence = [], quoteFeedback = []) {
  const feedback = quoteFeedback ?? []
  const covered = new Set(feedback.flatMap(item => item.evidenceIds ?? []))
  const placeholders = []
  for (const [index, item] of (evidence ?? []).entries()) {
    const id = item.evidenceId ?? item.evidence_id ?? `aggregation-evidence-${index}`
    if (covered.has(id)) continue
    placeholders.push({ evidenceIds: [id], quote: item.quote, summary: '', explanation: '' })
  }
  return [...feedback, ...placeholders]
}

export function levelOf(view, mark) {
  return view.markOptions.find(option => option.mark === mark)?.level ?? null
}

// The names of the skills with these letters, in the scheme's order.
export function skillNames(view, keys = []) {
  const wanted = keys ?? []
  return view.skills.filter(skill => wanted.includes(skill.key)).map(skill => skill.label)
}

// The improvements to show for a picked mark:
//   { state: 'ready', level, toLevel, changes, count, percent, dropped }
//   { state: 'top', level }          -- no band above this level
//   { state: 'unavailable', level }  -- the improvements failed or were dropped
export function improvementsFor(view, mark) {
  const level = levelOf(view, mark)
  const block = view.improvements
  if (!block || block.status !== 'complete') return { state: 'unavailable', level }
  const target = (block.targets ?? []).find(item => item.fromLevel === level)
  if (!target) return { state: 'top', level }
  if (target.status !== 'complete') return { state: 'unavailable', level }
  const changes = target.changes.map((change, index) => {
    const diff = wordDiff(change.original, change.improved)
    return { ...change, number: index + 1, diff, words: keptWords(diff) }
  })
  const words = changes.reduce(
    (sum, change) => ({ kept: sum.kept + change.words.kept, total: sum.total + change.words.total }),
    { kept: 0, total: 0 },
  )
  return {
    state: 'ready', level, toLevel: target.toLevel, changes,
    count: changes.length, percent: percentKept(words), dropped: target.dropped ?? 0,
  }
}
