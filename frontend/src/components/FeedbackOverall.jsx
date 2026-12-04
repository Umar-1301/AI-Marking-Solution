import { Link } from 'react-router-dom'

// The overall comment on a script, shown when its row is opened. The mark
// and the one-line "why this level" sit in the row above (see
// utils/scoreView.js for `view`, utils/levelSummary.js for the line).
// adjustTo: the review screen for this essay, when teacher review is on.
function FeedbackOverall({ result, view, adjustTo = null }) {
  const showAos = !view.singleAo && view.breakdown.length > 0
  // No empty card: with no comment, AO list, suggestion or review link, the
  // panel goes straight to the next steps.
  if (!showAos && !view.suggested && !result.feedback && !adjustTo) return null

  return (
    <section className="feedback-overall" aria-label="Overall comment">
      {showAos && (
        <ul className="feedback-overall-aos">
          {view.breakdown.map(item => (
            <li key={item.section}>
              <span className="feedback-overall-ao">{item.section}</span>
              <span>{item.awardedBand}</span>
              <span className="feedback-overall-ao-marks">{item.marks} / {item.maxMarks}</span>
            </li>
          ))}
        </ul>
      )}

      {view.suggested && <p className="feedback-overall-note">Suggested: {view.suggested}</p>}

      {result.feedback && <p className="feedback-overall-summary">{result.feedback}</p>}

      {adjustTo && <Link className="feedback-overall-adjust" to={adjustTo}>Adjust mark</Link>}
    </section>
  )
}

export default FeedbackOverall
