import { Fragment } from 'react'

// A change drawn word by word (utils/wordDiff.js): kept words plain, new
// words underlined (<ins>), removed words struck through (<del>), a shape
// difference as well as a colour one. Corrections of the student's own words
// ("fix": spelling, punctuation, capital letters, common mix-ups) are green
// with a dotted underline; everything added or reworded to improve the
// answer is orange with a solid one. Used by the improvements tab and the
// class points.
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

export default DiffText
