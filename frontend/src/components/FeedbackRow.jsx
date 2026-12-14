import { useId } from 'react'

// One student on the Feedback page: a full-width row with the name, the
// "why this level" (why: lines of { label, text } from utils/levelSummary.js),
// the level and the mark, so a teacher can skim a class down the page.
// Opening it shows the essay and next steps (children). tags: short status
// labels such as "Needs your check"; they're text, not links, since the row
// is a button.
function FeedbackRow({ name, why = [], view, couldBe = null, tags = [], range = null, open, onToggle, children }) {
  const bodyId = useId()

  return (
    <article className={`feedback-row${open ? ' is-open' : ''}`}>
      <h3 className="feedback-row-heading">
        <button
          type="button"
          className="feedback-row-toggle"
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
          onClick={onToggle}
        >
          <span className="feedback-row-who">
            <span className="feedback-row-name">{name}</span>
            {tags.length > 0 && (
              <span className="feedback-row-tags">
                {tags.map(tag => (
                  <span key={tag.label} className={`feedback-tag feedback-tag--${tag.tone}`}>{tag.label}</span>
                ))}
              </span>
            )}
          </span>
          {/* Always rendered, even empty, so every row keeps the same columns. */}
          <span className="feedback-row-why">
            {why.map(line => (
              <span key={line.label ?? line.text} className="feedback-row-why-line">
                {line.label && <span className="feedback-row-why-label">{line.label}: </span>}
                {line.text}
              </span>
            ))}
          </span>
          <span className="feedback-row-levels">
            {view.levels.map(level => (
              <span key={level.section} className="feedback-row-level">
                {level.section} · {level.label}
                {view.singleAo && !view.checkedByTeacher && couldBe ? ` (${couldBe})` : ''}
              </span>
            ))}
          </span>
          <span className={`feedback-row-score feedback-tone--${view.tone}`}>
            {view.scoreText}
            <span className="feedback-row-max"> / {view.maxScore}</span>
            {range && <span className="feedback-row-range">range {range}</span>}
          </span>
          <svg className="feedback-row-chevron" viewBox="0 0 24 24" aria-hidden="true">
            <polyline points="6 9 12 15 18 9" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </h3>
      {open && <div id={bodyId} className="feedback-row-body">{children}</div>}
    </article>
  )
}

export default FeedbackRow
