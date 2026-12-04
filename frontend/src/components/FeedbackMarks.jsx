// The two marks the Feedback page's key shares with its next-step cards:
// a green tick for what works, an orange line for how to improve. Shape as
// well as colour, so the pair still reads with colour-vision deficiency.
export function WorksMark() {
  return (
    <svg className="feedback-mark feedback-mark--works" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function ImproveMark() {
  return <span className="feedback-mark feedback-mark--improve" aria-hidden="true" />
}
