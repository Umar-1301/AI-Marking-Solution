import { Fragment } from 'react'
import { renderOcrText } from '../utils/renderOcrText'
import { skillNames } from '../utils/lunaView'
import { percentKept } from '../utils/wordDiff'

// Kept words plain, new words underlined (<ins>), removed words struck
// through (<del>): a shape difference as well as a colour one. Corrections
// of the student's own words (utils/wordDiff.js "fix": spelling,
// punctuation, capital letters, common mix-ups) are green with a dotted
// underline; everything added or reworded to improve the answer is orange
// with a solid one.
function DiffText({ diff }) {
  return diff.map((op, index) => {
    if (op.type === 'same') return <Fragment key={index}>{op.text}</Fragment>
    if (op.type === 'cut') return <del key={index} className="luna-cut">{op.text}</del>
    if (op.type === 'add') return <ins key={index} className="luna-add">{op.text}</ins>
    return (
      <Fragment key={index}>
        {op.from && <del className="luna-cut">{op.from}</del>}
        {op.to && <ins className="luna-fix">{op.to}</ins>}
      </Fragment>
    )
  })
}

// The essay with one level's improvements applied as additions, numbered in
// reading order, beside a list of the changes. improvements:
// utils/lunaView.js improvementsFor(); view: lunaView().
function LunaImprovements({ text, improvements, view }) {
  if (improvements.state === 'top') {
    return (
      <p role="status" className="feedback-notice luna-note">
        There's no band above Level {improvements.level}, so there are no improvements to show.
      </p>
    )
  }
  if (improvements.state === 'unavailable') {
    return <p role="status" className="feedback-notice luna-note">Improvements aren't available for this essay.</p>
  }

  const pieces = []
  let cursor = 0
  for (const change of improvements.changes) {
    if (change.start > cursor) pieces.push({ type: 'text', content: text.slice(cursor, change.start) })
    pieces.push({ type: 'change', change })
    cursor = change.end
  }
  if (cursor < text.length) pieces.push({ type: 'text', content: text.slice(cursor) })

  return (
    <div className="feedback-layout">
      <section className="feedback-essay" aria-label={`Student response improved to Level ${improvements.toLevel}`}>
        <h4 className="annotated-section-label">Improved to Level {improvements.toLevel}</h4>
        <div className="feedback-prose">
          {pieces.map((piece, index) => piece.type === 'text'
            ? <span key={index}>{renderOcrText(piece.content, `luna-text-${index}`)}</span>
            : (
              <Fragment key={index}>
                <span className="luna-change"><DiffText diff={piece.change.diff} /></span>
                <span className="luna-change-number" aria-label={`Change ${piece.change.number}`}>
                  {piece.change.number}
                </span>
              </Fragment>
            ))}
        </div>
      </section>

      <div className="feedback-panel">
        <p className="luna-change-summary">
          {improvements.count} {improvements.count === 1 ? 'change' : 'changes'} · {improvements.percent}% of the student's words kept
        </p>
        <ol className="feedback-step-list">
          {improvements.changes.map(change => (
            <li key={change.number} className="feedback-step luna-change-card">
              <span className="luna-change-number" aria-hidden="true">{change.number}</span>
              <p className="luna-change-skills">{skillNames(view, change.threadKeys).join(' · ')}</p>
              <p className="luna-change-diff"><DiffText diff={change.diff} /></p>
              <p className="luna-change-kept">Keeps {percentKept(change.words)}% of the student's words</p>
              {change.reason && <p className="luna-change-why">Why: {change.reason}</p>}
            </li>
          ))}
        </ol>
        {improvements.dropped > 0 && (
          <p className="feedback-footnote">
            <span>
              {improvements.dropped} suggested {improvements.dropped === 1 ? 'change was' : 'changes were'} left
              out because {improvements.dropped === 1 ? "it didn't" : "they didn't"} match the student's words.
            </span>
          </p>
        )}
        <p className="feedback-footnote"><span>AI-suggested. Check before sharing.</span></p>
      </div>
    </div>
  )
}

export default LunaImprovements
