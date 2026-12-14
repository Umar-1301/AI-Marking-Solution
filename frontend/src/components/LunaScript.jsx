import { useMemo } from 'react'
import FeedbackScript from './FeedbackScript'
import LunaImprovements from './LunaImprovements'
import LunaOverview from './LunaOverview'
import { improvementsFor, lunaQuoteFeedback, skillNames } from '../utils/lunaView'

// One opened Luna row: the mark picker and why the range at the top, then
// "What went well" (the essay with its chosen quotes) or the improvements for
// the picked mark's level. luna: utils/lunaView.js lunaView().
function LunaScript({ luna, pickedMark, pickStatus, onPick, tab, onTab, threadComments,
                      studentText, evidenceResult, quoteFeedback, adjustTo }) {
  const improvements = improvementsFor(luna, pickedMark)
  const cardFeedback = useMemo(
    () => lunaQuoteFeedback(evidenceResult?.evidence, quoteFeedback),
    [evidenceResult, quoteFeedback],
  )
  return (
    <div className="luna-script">
      <LunaOverview view={luna} pickedMark={pickedMark} status={pickStatus} onPick={onPick}
                    threadComments={threadComments} adjustTo={adjustTo} />
      <div className="luna-views" role="group" aria-label="Feedback view">
        <button type="button" className="luna-view-tab" aria-pressed={tab === 'strengths'}
                onClick={() => onTab('strengths')}>
          What went well
        </button>
        <button type="button" className="luna-view-tab" aria-pressed={tab === 'improvements'}
                onClick={() => onTab('improvements')}>
          {improvements.state === 'ready' ? `Improvements to L${improvements.toLevel}` : 'Improvements'}
        </button>
      </div>
      {tab === 'improvements' ? (
        <LunaImprovements text={studentText} improvements={improvements} view={luna} />
      ) : (
        <>
          {!luna.quotesAvailable && (
            <p role="status" className="feedback-notice luna-note">Quotes aren't available for this essay.</p>
          )}
          {luna.quotesAvailable && !luna.feedbackAvailable && (
            <p role="status" className="feedback-notice luna-note">What works isn't available for this essay.</p>
          )}
          <FeedbackScript
            text={studentText}
            evidenceResult={evidenceResult}
            quoteFeedback={cardFeedback}
            overview={null}
            cardLabel={card => skillNames(luna, luna.quoteSkills[card.id]).join(' · ') || null}
          />
        </>
      )}
    </div>
  )
}

export default LunaScript
