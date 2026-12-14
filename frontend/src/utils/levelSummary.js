// Results marked before level summaries existed: the strongest and weakest
// skills from the per-skill comments, a line each, or the only comment there is.
function fromThreadComments(threadComments) {
  const comments = threadComments ?? []
  const strongest = comments.find(item => item.relativePosition === 'strongest')
  const weakest = comments.find(item => item.relativePosition === 'weakest')
  if (strongest && weakest) {
    return [
      { label: 'Strongest', text: strongest.label },
      { label: 'Weakest', text: weakest.label },
    ]
  }
  return comments[0]?.comment ? [{ label: null, text: comments[0].comment }] : []
}

// The "why this level" shown beside a student's name on the Feedback page,
// as lines of { label, text } (each line starts on its own; [] when there's
// nothing to show). `view` is utils/scoreView.js; `level` is the level number
// the row shows (the teacher's once checked, otherwise the AI's).
// A Luna range across two levels has a summary for each level
// (levelSummaries), so the row explains whichever level it shows. Otherwise
// the summary explains the AI's awarded band, so once a teacher has moved the
// band it's hidden: it would justify a level the script no longer has.
export function whyThisLevel({ result, view, levelSummary = '', threadComments = [], levelSummaries = [], level = null }) {
  const forLevel = (levelSummaries ?? []).find(item => item.level === level)
  if (forLevel) return [{ label: null, text: forLevel.summary }]
  const bandChangedByTeacher = view.singleAo && view.checkedByTeacher
    && view.levels[0]?.band !== result.breakdown?.[0]?.awardedBand
  if (bandChangedByTeacher) return []
  if (levelSummary) return [{ label: null, text: levelSummary }]
  return fromThreadComments(threadComments)
}
