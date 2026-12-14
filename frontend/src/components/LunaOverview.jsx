import { Link } from 'react-router-dom'

// The top of an opened Luna row: the mark picker, why the range, and a comment
// on each skill. Picking a mark saves it (onPick). status: 'saving' | 'saved'
// | null. view: utils/lunaView.js lunaView(). adjustTo: the review screen for
// this essay, when teacher review is on.
function LunaOverview({ view, pickedMark, status, onPick, threadComments = [], adjustTo = null }) {
  return (
    <section className="feedback-overall luna-overview" aria-label="Mark">
      <div className="luna-picker" role="group" aria-label={`Mark out of ${view.maxMark}`}>
        {view.markOptions.map(option => (
          <button
            key={option.mark}
            type="button"
            className="luna-pick"
            aria-pressed={option.mark === pickedMark}
            aria-label={option.level === null ? `${option.mark} marks` : `${option.mark} marks, Level ${option.level}`}
            disabled={status === 'saving'}
            onClick={() => option.mark !== pickedMark && onPick(option.mark)}
          >
            <span className="luna-pick-mark">{option.mark}</span>
            {option.level !== null && <span className="luna-pick-level">L{option.level}</span>}
          </button>
        ))}
        <span className="luna-pick-status" role="status">
          {status === 'saving' ? 'Saving…' : status === 'saved' ? 'Saved' : ''}
        </span>
      </div>

      {view.rangeFeedback && (
        <div className="luna-why">
          <h4 className="annotated-section-label">Why {view.rangeText} marks</h4>
          <p className="feedback-overall-summary">{view.rangeFeedback}</p>
        </div>
      )}

      {threadComments.length > 0 && (
        <ul className="luna-skill-comments">
          {threadComments.map(item => (
            <li key={item.label}><strong>{item.label}</strong> {item.comment}</li>
          ))}
        </ul>
      )}

      {adjustTo && <Link className="feedback-overall-adjust" to={adjustTo}>Adjust mark</Link>}
    </section>
  )
}

export default LunaOverview
