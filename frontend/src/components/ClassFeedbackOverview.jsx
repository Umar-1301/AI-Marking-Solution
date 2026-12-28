import { useEffect, useMemo, useState } from 'react'
import DiffText from './DiffText'
import { getClassFeedback } from '../services/api'
import {
  classFeedbackCheckDelay, classFeedbackSummary, classPointsView, classSkillsList,
} from '../utils/classFeedback'

const studentsText = count => `${count} ${count === 1 ? 'student' : 'students'}`

function ClassFeedbackOverview({ lessonId, results, checked, checkCount, blindPendingCount }) {
  const summary = useMemo(() => classFeedbackSummary(results, checked), [results, checked])
  const { distribution } = summary
  const markScale = Math.max(1, ...distribution.bars.map(bar => bar.count))
  const [insight, setInsight] = useState({ status: 'preparing' })
  const points = useMemo(() => classPointsView(insight.points), [insight.points])
  const skills = useMemo(() => classSkillsList(insight.skills), [insight.skills])
  const ready = results.length >= 2 && insight.status === 'complete'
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

      {/* One row of cards that scrolls sideways: the marks chart, the skills
          strongest to weakest (when class feedback has them), then one card
          per class point (or one card saying where they stand). Focusable so
          the row can be scrolled from the keyboard. */}
      <div className="class-feedback-strip" role="region" aria-label="Class overview cards" tabIndex={0}>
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

        {/* The mark scheme's skills, strongest for the class first (ranked on
            the server from each essay's strongest and weakest skill), each
            with one sentence on how the class does in it. No numbers. */}
        {ready && skills.length > 0 && (
          <section className="class-feedback-card class-feedback-skills" aria-labelledby="class-skills-title">
            <div className="class-feedback-card-header">
              <h4 id="class-skills-title">Skills, strongest to weakest</h4>
            </div>
            <p className="class-feedback-point-label">Strongest</p>
            <ol className="class-feedback-skills-list">
              {skills.map(skill => (
                <li key={skill.key}>
                  <span className="class-feedback-skills-name">{skill.label}</span>
                  <span className="class-feedback-skills-summary">{skill.summary}</span>
                </li>
              ))}
            </ol>
            <p className="class-feedback-point-label">Weakest</p>
          </section>
        )}

        {ready ? points.map((point, index) => (
          // Short for the teacher: the point and how many essays show it,
          // then its example beside the questions to ask the class, in order.
          <section key={point.title} className="class-feedback-card class-feedback-card--point"
                   aria-labelledby={`class-point-${index}`}>
            <p className="class-feedback-point-label">Point {index + 1} of {points.length}</p>
            <div className="class-feedback-card-header">
              <h4 id={`class-point-${index}`}>{point.title}</h4>
              <span>{point.count} of {insight.analyzedCount} essays</span>
            </div>
            <div className="class-feedback-point-body">
              {point.diff && (
                <p className="class-feedback-point-example">
                  <span className="class-feedback-point-label">Example</span>
                  <DiffText diff={point.diff} />
                </p>
              )}
              <div className="class-feedback-point-question">
                <span className="class-feedback-point-label">Ask the class</span>
                <ol className="class-feedback-point-questions">
                  {point.questions.map(question => <li key={question}>{question}</li>)}
                </ol>
              </div>
            </div>
          </section>
        )) : (
          <section className="class-feedback-card class-feedback-card--point" aria-labelledby="class-insight-title">
            <div className="class-feedback-card-header">
              <h4 id="class-insight-title">What is holding the class back?</h4>
            </div>
            {results.length < 2 ? (
              <p className="class-feedback-empty">Available once at least two scripts have been marked.</p>
            ) : insight.status === 'waiting' ? (
              <p className="class-feedback-empty">Available when marking and blind checks finish. Refresh this page then.</p>
            ) : insight.status === 'insufficient' ? (
              <p className="class-feedback-empty">There aren't enough improved essays yet to find a shared pattern.</p>
            ) : insight.status === 'failed' || insight.status === 'limited' ? (
              // limited: the teacher's class feedback limit is reached; the
              // backend's message says when to try again.
              <div className="class-feedback-insight-retry">
                <p className="class-feedback-empty">
                  {insight.status === 'limited' && typeof insight.message === 'string'
                    ? insight.message : 'Class feedback is unavailable right now.'}
                </p>
                <button type="button" onClick={() => {
                  setInsight({ status: 'preparing' })
                  setAttempt(previous => ({ count: previous.count + 1, retry: true }))
                }}>Try again</button>
              </div>
            ) : <p className="class-feedback-empty" role="status">Preparing class feedback…</p>}
          </section>
        )}
        <p className="feedback-hidden" aria-live="polite">
          {insight.status === 'complete' && points.length > 0
            ? `${points.length} class ${points.length === 1 ? 'point' : 'points'} ready` : ''}
        </p>
      </div>
    </section>
  )
}

export default ClassFeedbackOverview
