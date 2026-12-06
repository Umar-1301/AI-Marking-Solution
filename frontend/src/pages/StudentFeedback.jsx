import { useState, useEffect, useMemo } from 'react'
import { useParams, useNavigate, Link, Navigate } from 'react-router-dom'
import { getLesson, getStudents, getMarkingResults } from '../services/api'
import FeedbackRow from '../components/FeedbackRow'
import FeedbackOverall from '../components/FeedbackOverall'
import FeedbackScript from '../components/FeedbackScript'
import { ImproveMark, WorksMark } from '../components/FeedbackMarks'
import WrongQuestionWarning from '../components/WrongQuestionWarning'
import { feedbackResult } from '../utils/feedbackResult'
import { whyThisLevel } from '../utils/levelSummary'
import { couldBeText } from '../utils/reviewText'
import { scoreView } from '../utils/scoreView'
import { reviewPath } from '../utils/sessionRoutes'

function StudentFeedback({ fromSessions = false }) {
  const { lessonId } = useParams()
  const navigate      = useNavigate()
  const missingLessonPath = fromSessions ? '/marking-sessions' : '/'
  const backPath = fromSessions ? '/marking-sessions' : `/student-marking/${lessonId}`

  const [lesson,   setLesson]   = useState(null)
  const [students, setStudents] = useState([])
  const [results,        setResults]        = useState([])
  const [blindPendingIds, setBlindPendingIds] = useState([])
  const [reviewAvailable, setReviewAvailable] = useState(false)
  const [checks, setChecks] = useState(null)
  const [checked, setChecked] = useState({})
  const [resultsLoading, setResultsLoading] = useState(true)
  const [resultsError,   setResultsError]   = useState(null)
  const [notFound,       setNotFound]       = useState(false)
  const [openIds, setOpenIds] = useState({})

  // Same direct-visit/refresh pattern as StudentMarking: re-derive everything
  // from lessonId alone rather than trusting router state.
  useEffect(() => {
    if (!lessonId) return

    getLesson(lessonId)
      .then(l => {
        setLesson(l)
        return getStudents(l.class_id)
      })
      .then(setStudents)
      .catch(() => setNotFound(true))

    // /results only ever returns rows that have actually been marked — this
    // page shows exactly that set, nothing invented for unmarked students.
    // A fetch failure is surfaced explicitly rather than shown as "no
    // results" — those are different states and shouldn't look the same.
    getMarkingResults(lessonId)
      .then(data => {
        setResults(data.results)
        setBlindPendingIds(data.blindPendingStudentIds)
        setReviewAvailable(data.reviewAvailable)
        setChecks(data.checks)
        setChecked(data.checked)
      })
      .catch(err => setResultsError(err.message))
      .finally(() => setResultsLoading(false))
  }, [lessonId])

  // Every marked script, plus blind checks whose feedback is held back, in
  // class-list order so the marks can be skimmed down the page.
  const scripts = useMemo(() => {
    const classOrder = new Map(students.map((student, index) => [student.id, index]))
    const rank = script => classOrder.get(script.studentId) ?? Number.MAX_SAFE_INTEGER
    const markedIds = new Set(results.map(row => row.studentId))
    return [
      ...results.map(row => ({ studentId: row.studentId, row })),
      ...blindPendingIds.filter(id => !markedIds.has(id)).map(id => ({ studentId: id, row: null })),
    ].sort((left, right) => rank(left) - rank(right))
  }, [students, results, blindPendingIds])

  if (!lessonId || notFound) return <Navigate to={missingLessonPath} replace />

  const nameFor = (studentId) =>
    students.find(s => s.id === studentId)?.student_name ?? `Student #${studentId}`

  // Essays the teacher should look at (teacher review on): the warning shows
  // on any lesson; the count and links only where review is available.
  const wrongQuestionNote = (studentId) => checks?.wrongQuestion?.[studentId]
  const needsCheck = (studentId) => reviewAvailable && Boolean(checks?.byStudent?.[studentId])
  const checkCount = reviewAvailable ? checks?.count ?? 0 : 0

  // The key explains the marks on next-step cards, so it only shows when at
  // least one script has them.
  const hasQuoteFeedback = results.some(row => feedbackResult(row).quoteFeedback.length > 0)

  const toggle = (studentId) => setOpenIds(prev => ({ ...prev, [studentId]: !prev[studentId] }))

  const tagsFor = (studentId, view, finalUnavailable, offTask) => [
    wrongQuestionNote(studentId) !== undefined && { label: 'Different question?', tone: 'wrong' },
    offTask && { label: 'Off task', tone: 'wrong' },
    view?.checkedByTeacher
      ? { label: 'Checked by you', tone: 'checked' }
      : needsCheck(studentId) && { label: 'Needs your check', tone: 'check' },
    finalUnavailable && { label: 'Earlier mark', tone: 'muted' },
  ].filter(Boolean)

  return (
    <div className="page feedback-page">
      <div className="feedback-topbar">
        <button className="feedback-back" onClick={() => navigate(backPath)} aria-label="Back">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="15 18 9 12 15 6" />
          </svg>
          {lesson?.class_name ?? '…'}
        </button>

        <div className="feedback-title">
          <h2 className="feedback-heading">Feedback</h2>
          {scripts.length > 0 && (
            <p className="feedback-count">{scripts.length} {scripts.length === 1 ? 'script' : 'scripts'}</p>
          )}
        </div>

        <div className="feedback-topbar-end">
          {hasQuoteFeedback && (
            <ul className="feedback-legend" aria-label="Key">
              <li><WorksMark />What works</li>
              <li><ImproveMark />How to improve</li>
            </ul>
          )}
          {reviewAvailable && checkCount === 0 && (
            <Link className="review-entry-btn" to={reviewPath(lessonId, fromSessions)}>Review marks</Link>
          )}
        </div>
      </div>

      {resultsError ? (
        <p className="ms-ocr-error">{resultsError}</p>
      ) : resultsLoading ? (
        <p className="ms-ocr-loading">Loading results…</p>
      ) : scripts.length === 0 ? (
        <p className="student-marking-empty">No marked work yet.</p>
      ) : (
        <>
          {checkCount > 0 && (
            <div className="needs-check-banner feedback-banner" role="status">
              <p>
                <strong>{checkCount} {checkCount === 1 ? 'essay needs' : 'essays need'} your check</strong>
                <span>Borderline marks, blind checks and essays that may answer a different question.</span>
              </p>
              <Link className="review-entry-btn" to={reviewPath(lessonId, fromSessions)}>Review marks</Link>
            </div>
          )}

          <div className="feedback-list">
            {scripts.map(({ studentId, row }) => {
              if (!row) {
                // Blind checks: their feedback is held back until the teacher
                // has chosen a level, so the AI's mark can't sway them.
                return (
                  <article key={`blind-${studentId}`} className="feedback-row feedback-row--blind">
                    <div className="feedback-row-blind">
                      <span className="feedback-row-who">
                        <span className="feedback-row-name">{nameFor(studentId)}</span>
                        <span className="feedback-row-tags">
                          <span className="feedback-tag feedback-tag--check">Blind check</span>
                          {wrongQuestionNote(studentId) !== undefined && (
                            <span className="feedback-tag feedback-tag--wrong">Different question?</span>
                          )}
                        </span>
                      </span>
                      <Link className="review-entry-btn" to={reviewPath(lessonId, fromSessions, studentId)}>
                        Review this essay to see its feedback
                      </Link>
                    </div>
                  </article>
                )
              }

              const { result, evidenceResult, quoteFeedback, threadComments, levelSummary, studentText, finalUnavailable } = feedbackResult(row)
              const view = scoreView(result, checked[studentId] ?? null)
              const couldBe = reviewAvailable
                ? couldBeText(result.engine?.level, result.engine?.borderline ? result.engine?.borderlineLevels : null)
                : null

              return (
                <FeedbackRow
                  key={studentId}
                  name={nameFor(studentId)}
                  why={whyThisLevel({ result, view, levelSummary, threadComments })}
                  view={view}
                  couldBe={couldBe}
                  tags={tagsFor(studentId, view, finalUnavailable,
                    row.finalResult?.markingRoute === 'holistic_off_task')}
                  open={Boolean(openIds[studentId])}
                  onToggle={() => toggle(studentId)}
                >
                  {wrongQuestionNote(studentId) !== undefined && (
                    <WrongQuestionWarning reason={wrongQuestionNote(studentId)} />
                  )}
                  {finalUnavailable && (
                    <p role="status" className="feedback-notice feedback-row-notice">
                      Final marking is unavailable for this result. Showing the earlier mark and feedback.
                    </p>
                  )}
                  <FeedbackScript
                    text={studentText}
                    evidenceResult={evidenceResult}
                    quoteFeedback={quoteFeedback}
                    overview={
                      <FeedbackOverall
                        result={result}
                        view={view}
                        offTaskFeedback={row.finalResult?.markingRoute === 'holistic_off_task' ? {
                          reason: row.result.answerRelevanceReason || levelSummary,
                          nextStep: row.result.actionableSteps?.[0] ?? '',
                        } : null}
                        adjustTo={reviewAvailable ? reviewPath(lessonId, fromSessions, studentId) : null}
                      />
                    }
                  />
                </FeedbackRow>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
}

export default StudentFeedback
