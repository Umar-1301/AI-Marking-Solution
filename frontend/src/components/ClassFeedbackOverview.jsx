import { useEffect, useMemo, useState } from 'react'
import { getClassFeedback } from '../services/api'
import { classFeedbackCheckDelay, classFeedbackSummary } from '../utils/classFeedback'

const studentsText = count => `${count} ${count === 1 ? 'student' : 'students'}`

function ClassFeedbackOverview({ lessonId, results, checked, checkCount, blindPendingCount }) {
  const summary = useMemo(() => classFeedbackSummary(results, checked), [results, checked])
  const { distribution } = summary
  const markScale = Math.max(1, ...distribution.bars.map(bar => bar.count))
  const [insight, setInsight] = useState({ status: 'preparing' })
  // Bumped by Try again; its first request asks the backend to start again.
  const [attempt, setAttempt] = useState({ count: 0, retry: false })

  // The results show at once; this panel fills itself in. The backend never
  // waits for the model, so while it answers 'preparing' the panel asks again
  // every few seconds, and stops when the takeaway arrives, fails, or the
  // page changes.
  useEffect(() => {
    if (results.length < 2) return
    let cancelled = false
    let timer = null
    const check = retry => {
      getClassFeedback(lessonId, { retry })
        .then(data => {
          if (cancelled) return
          setInsight(data)
          const delay = classFeedbackCheckDelay(data.status)
          if (delay !== null) timer = setTimeout(() => check(false), delay)
        })
        .catch(() => { if (!cancelled) setInsight({ status: 'failed' }) })
    }
    check(attempt.retry)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [lessonId, results, attempt])

  return (
    <section className="class-feedback" aria-labelledby="class-feedback-title">
      <div className="class-feedback-header">
        <div>
          <p className="class-feedback-eyebrow">Class overview</p>
          <h3 id="class-feedback-title">At a glance</h3>
        </div>
        <div className="class-feedback-stats" aria-label="Class feedback status">
          <span><strong>{summary.markedCount}</strong> marked</span>
          {checkCount > 0 && <span><strong>{checkCount}</strong> need a check</span>}
          {blindPendingCount > 0 && <span><strong>{blindPendingCount}</strong> blind checks held</span>}
        </div>
      </div>

      <div className="class-feedback-grid">
        <section className="class-feedback-card" aria-labelledby="class-marks-title">
          <div className="class-feedback-card-header">
            <h4 id="class-marks-title">Where marks fall</h4>
            <span>{studentsText(distribution.count)}</span>
          </div>
          <p className="class-feedback-description">
            {distribution.mode === 'levels'
              ? 'Awarded levels represented in the marked work.'
              : 'Scores grouped by percentage of marks available.'}
          </p>
          {distribution.count > 0 ? (
            <ul className="class-feedback-bars" aria-label="Mark distribution">
              {distribution.bars.map(bar => (
                <li key={bar.label} className="class-feedback-bar-row">
                  <span className="class-feedback-bar-label">{bar.label}</span>
                  <span className="class-feedback-track" aria-hidden="true">
                    <span className="class-feedback-fill" style={{ width: `${bar.count / markScale * 100}%` }} />
                  </span>
                  <strong className="class-feedback-bar-count">{bar.count}</strong>
                </li>
              ))}
            </ul>
          ) : <p className="class-feedback-empty">No numeric marks are available yet.</p>}
        </section>

        <section className="class-feedback-card class-feedback-card--insight" aria-labelledby="class-insight-title">
          <div className="class-feedback-card-header">
            <h4 id="class-insight-title">What is holding the class back?</h4>
          </div>
          <p className="class-feedback-description">
            One shared teaching priority from {insight.analyzedCount
              ? studentsText(insight.analyzedCount) : 'the marked work'}.
          </p>
          {results.length < 2 ? (
            <p className="class-feedback-empty">Available once at least two scripts have been marked.</p>
          ) : insight.status === 'complete' ? (
            <p className="class-feedback-insight" aria-live="polite">{insight.summary}</p>
          ) : insight.status === 'waiting' ? (
            <p className="class-feedback-empty">Available when marking and blind checks finish. Refresh this page then.</p>
          ) : insight.status === 'insufficient' ? (
            <p className="class-feedback-empty">There is not enough written feedback yet to identify a shared pattern.</p>
          ) : insight.status === 'failed' ? (
            <div className="class-feedback-insight-retry">
              <p className="class-feedback-empty">Class feedback is unavailable right now.</p>
              <button type="button" onClick={() => {
                setInsight({ status: 'preparing' })
                setAttempt(previous => ({ count: previous.count + 1, retry: true }))
              }}>Try again</button>
            </div>
          ) : <p className="class-feedback-empty" role="status">Preparing class feedback…</p>}
        </section>
      </div>
    </section>
  )
}

export default ClassFeedbackOverview
