import { Fragment, useMemo, useRef, useState } from 'react'
import { renderOcrText } from '../utils/renderOcrText'
import { buildEvidenceSegments } from '../utils/evidenceSegments'
import { buildEvidenceCards } from '../utils/evidenceFeedback'
import { feedbackParts } from '../utils/feedbackParts'
import { ImproveMark, WorksMark } from './FeedbackMarks'

// The sticky site header's height plus a little breathing room: a highlight
// above this line is hidden behind the header.
const HEADER_CLEARANCE = 72

// Each quote has its own colour (green, blue, yellow, orange, pink, light
// blue, white, then round again), shared by its underline, marker and card.
// The colours are the .feedback-quote--N classes in index.css.
const QUOTE_COLOURS = 7
const colourClass = number => `feedback-quote--${((number - 1) % QUOTE_COLOURS) + 1}`

function scrollBehaviour() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
}

// One student's script, shown when its row is opened: the essay with each
// quoted passage underlined and numbered, and beside it the overall comment
// and one card per quote. A card has two sections, what already works
// (tick) and how to improve (orange line), matching the page's key; see
// utils/feedbackParts.js for how they're drawn from the quote feedback.
function FeedbackScript({ text, evidenceResult, quoteFeedback, overview, cardLabel = null }) {
  const { steps, segments, numberFor } = useMemo(() => {
    const { cards, segments } = buildEvidenceSegments(
      text,
      buildEvidenceCards(evidenceResult?.evidence, quoteFeedback)
    )
    // Number quotes in reading order so the markers run 1, 2, 3 down the
    // essay; quotes that couldn't be found in the text go last.
    const at = card => (card.match ? card.match.position : Number.MAX_SAFE_INTEGER)
    const steps = [...cards].sort((left, right) => at(left) - at(right))
    const numbers = new Map(steps.map((card, index) => [card.id, index + 1]))
    return { steps, segments, numberFor: id => numbers.get(id) }
  }, [text, evidenceResult, quoteFeedback])

  const [activeId, setActiveId] = useState(null)
  const [previewId, setPreviewId] = useState(null)
  const highlightRefs = useRef(new Map())
  const stepRefs = useRef(new Map())
  const shownId = previewId ?? activeId
  const foundCount = steps.filter(card => card.match).length

  const selectFromEssay = (id) => {
    setActiveId(id)
    const step = stepRefs.current.get(id)
    step?.scrollIntoView({ block: 'nearest', behavior: scrollBehaviour() })
    step?.querySelector('.feedback-step-number')?.focus({ preventScroll: true })
  }

  const selectFromPanel = (id) => {
    const next = activeId === id ? null : id
    setActiveId(next)
    const highlight = next && highlightRefs.current.get(id)
    if (!highlight) return
    const box = highlight.getBoundingClientRect()
    if (box.top < HEADER_CLEARANCE || box.bottom > window.innerHeight) {
      highlight.scrollIntoView({ block: 'center', behavior: scrollBehaviour() })
    }
  }

  return (
    <div className="feedback-layout">
      <section className="feedback-essay" aria-label="Student response">
        <h4 className="annotated-section-label">Student response</h4>
        {text ? (
          <div className="feedback-prose">
            {segments.map((segment, index) => {
              if (segment.type === 'text') {
                return <span key={index}>{renderOcrText(segment.content, `text-${index}`)}</span>
              }
              // Overlapping quotes share one underline with a marker for each.
              const [first] = segment.cards
              const isShown = segment.cards.some(card => card.id === shownId)
              return (
                <Fragment key={first.id}>
                  <span
                    className={`feedback-highlight ${colourClass(numberFor(first.id))}${isShown ? ' is-shown' : ''}`}
                    ref={node => {
                      for (const card of segment.cards) {
                        if (node) highlightRefs.current.set(card.id, node)
                        else highlightRefs.current.delete(card.id)
                      }
                    }}
                  >
                    {renderOcrText(segment.content, `highlight-${first.id}`)}
                  </span>
                  {segment.cards.map(card => (
                    <button
                      key={card.id}
                      type="button"
                      className={`feedback-marker ${colourClass(numberFor(card.id))}${card.id === shownId ? ' is-shown' : ''}`}
                      aria-label={`Quote ${numberFor(card.id)} feedback`}
                      onClick={() => selectFromEssay(card.id)}
                      onMouseEnter={() => setPreviewId(card.id)}
                      onMouseLeave={() => setPreviewId(null)}
                    >
                      {numberFor(card.id)}
                    </button>
                  ))}
                </Fragment>
              )
            })}
          </div>
        ) : (
          <p className="feedback-empty">The student's response isn't available for this script.</p>
        )}
      </section>

      <div className="feedback-panel">
        {overview}

        {steps.length > 0 && (
          <section className="feedback-steps" aria-label="Next steps">
            <h4 className="annotated-section-label">Next steps</h4>
            <ol className="feedback-step-list">
              {steps.map(card => {
                const { works, improve } = feedbackParts(card)
                return (
                  <li
                    key={card.id}
                    ref={node => {
                      if (node) stepRefs.current.set(card.id, node)
                      else stepRefs.current.delete(card.id)
                    }}
                    className={`feedback-step ${colourClass(numberFor(card.id))}${card.id === shownId ? ' is-shown' : ''}`}
                    // Clicking anywhere on the card shows its quote; the
                    // number is the keyboard route to the same thing.
                    onClick={() => selectFromPanel(card.id)}
                    onMouseEnter={() => setPreviewId(card.id)}
                    onMouseLeave={() => setPreviewId(null)}
                  >
                    <button
                      type="button"
                      className="feedback-step-number"
                      aria-label={`Quote ${numberFor(card.id)}: show in the essay`}
                      aria-pressed={activeId === card.id}
                    >
                      {numberFor(card.id)}
                    </button>
                    {cardLabel?.(card) && <p className="luna-card-skills">{cardLabel(card)}</p>}
                    {works && (
                      <p className="feedback-step-line">
                        <WorksMark />
                        <span><span className="feedback-hidden">What works: </span>{works}</span>
                      </p>
                    )}
                    {improve && (
                      <p className="feedback-step-line">
                        <ImproveMark />
                        <span><span className="feedback-hidden">How to improve: </span>{improve}</span>
                      </p>
                    )}
                    {!card.match && (
                      <p className="feedback-step-missing">
                        Quote not found in the student's work: “{card.quote}”
                      </p>
                    )}
                    {/* Placeholders for choosing feedback to print; nothing
                        saves these choices yet. */}
                    <div className="feedback-step-actions" title="Coming soon">
                      <button type="button" className="feedback-step-action feedback-step-action--use" disabled>Use this</button>
                      <button type="button" className="feedback-step-action" disabled>Edit</button>
                      <button type="button" className="feedback-step-action" disabled>Not useful</button>
                    </div>
                  </li>
                )
              })}
            </ol>
          </section>
        )}

        {steps.length > 0 && (
          <p className="feedback-footnote">
            {/* No tick here: on this page a tick means "what works". */}
            <span>
              {foundCount === steps.length
                ? "All quotes found in the student's work."
                : `${foundCount} of ${steps.length} quotes found in the student's work.`}
            </span>
            <span>AI-suggested. Check before sharing.</span>
          </p>
        )}
      </div>
    </div>
  )
}

export default FeedbackScript
