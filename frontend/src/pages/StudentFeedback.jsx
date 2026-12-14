import { useState, useEffect, useMemo, useCallback } from 'react'
import { useParams, useNavigate, Link, Navigate } from 'react-router-dom'
import { getLesson, getStudents, getMarkingResults, getMarkingJobStatuses, pickMark, retryMarking } from '../services/api'
import ErrorBanner from '../components/ErrorBanner'
import ClassFeedbackOverview from '../components/ClassFeedbackOverview'
import FeedbackRow from '../components/FeedbackRow'
import FeedbackOverall from '../components/FeedbackOverall'
import FeedbackScript from '../components/FeedbackScript'
import LunaScript from '../components/LunaScript'
import RetryMarking from '../components/RetryMarking'
import { ImproveMark, WorksMark } from '../components/FeedbackMarks'
import WrongQuestionWarning from '../components/WrongQuestionWarning'
import { feedbackResult } from '../utils/feedbackResult'
import { whyThisLevel } from '../utils/levelSummary'
import { lunaView } from '../utils/lunaView'
import { canRetryMarking, runningRetries, updateRetries, withNewResult } from '../utils/retryMarking'
import { couldBeText } from '../utils/reviewText'
import { scoreView } from '../utils/scoreView'
import { feedbackBackPath, reviewPath } from '../utils/sessionRoutes'

function StudentFeedback({ fromSessions = false }) {
  const { lessonId } = useParams()
  const navigate      = useNavigate()
  const missingLessonPath = fromSessions ? '/marking-sessions' : '/'
  const backPath = feedbackBackPath(lessonId, fromSessions)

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
  // Luna rows: which view is open, and the mark being saved from the picker.
  const [lunaTabs, setLunaTabs] = useState({})
  const [picks, setPicks] = useState({})
  const [pickError, setPickError] = useState(null)
  // Earlier mark rows being marked again (utils/retryMarking.js).
  const [retrying, setRetrying] = useState({})

  const applyResults = useCallback(data => {
    setResults(data.results)
    setBlindPendingIds(data.blindPendingStudentIds)
    setReviewAvailable(data.reviewAvailable)
    setChecks(data.checks)
    setChecked(data.checked)
  }, [])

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
        applyResults(data)
        // A retry still running from before a refresh shows as retrying.
        if (data.results.some(row => canRetryMarking(row))) {
          getMarkingJobStatuses(lessonId)
            .then(jobs => setRetrying(runningRetries(data.results, jobs)))
            .catch(() => {})
        }
      })
      .catch(err => setResultsError(err.message))
      .finally(() => setResultsLoading(false))
  }, [lessonId, applyResults])

  // While a retry runs, check its job every few seconds, one request at a
  // time (as StudentMarking does). Only the retry's state changes here: a
  // finished retry waits for the teacher to show the new mark (showNewMark),
  // so nothing on the page changes behind them.
  const hasRunningRetry = Object.values(retrying).some(state => state.status === 'running')
  useEffect(() => {
    if (!lessonId || !hasRunningRetry) return

    let cancelled = false
    let timerId
    const poll = async () => {
      try {
        const jobs = await getMarkingJobStatuses(lessonId)
        if (!cancelled) setRetrying(previous => updateRetries(previous, jobs))
      } catch {
        // A failed status check keeps the last state; the next poll tries again.
      } finally {
        if (!cancelled) timerId = window.setTimeout(poll, 3000)
      }
    }
    timerId = window.setTimeout(poll, 3000)
    return () => {
      cancelled = true
      window.clearTimeout(timerId)
    }
  }, [lessonId, hasRunningRetry])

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

  // The key explains the marks on the quote cards, so it only shows when at
  // least one script has them. Luna cards say only what works.
  const hasQuoteFeedback = results.some(row => feedbackResult(row).quoteFeedback.length > 0)
  const hasImproveFeedback = results.some(row => !lunaView(row) && feedbackResult(row).quoteFeedback.length > 0)

  const toggle = (studentId) => setOpenIds(prev => ({ ...prev, [studentId]: !prev[studentId] }))

  // Saves a mark picked from a Luna range. The pick shows at once; if saving
  // fails it goes back to the previous mark and the error is shown.
  const pick = async (studentId, luna, suggestedLevel, mark) => {
    const previous = picks[studentId]?.mark ?? luna.pickedMark
    setPickError(null)
    setPicks(prev => ({ ...prev, [studentId]: { mark, status: 'saving' } }))
    try {
      const saved = await pickMark(lessonId, studentId, mark)
      setChecked(prev => ({ ...prev, [studentId]: {
        level: saved.level, mark: saved.mark, markRange: null, maxMark: luna.maxMark,
        suggested: { level: suggestedLevel, mark: luna.midMark },
      } }))
      setPicks(prev => ({ ...prev, [studentId]: { mark: saved.mark, status: 'saved' } }))
    } catch (err) {
      setPicks(prev => ({ ...prev, [studentId]: { mark: previous, status: null } }))
      setPickError(err.message)
    }
  }

  // Marks an Earlier mark essay again from its uploaded file.
  const retry = async (studentId) => {
    setRetrying(prev => ({ ...prev, [studentId]: { status: 'starting' } }))
    try {
      const { jobId } = await retryMarking(lessonId, studentId)
      setRetrying(prev => ({ ...prev, [studentId]: { status: 'running', jobId } }))
    } catch (err) {
      setRetrying(prev => ({ ...prev, [studentId]: { status: 'failed', error: err.message } }))
    }
  }

  // Brings in a finished retry's new mark for that student only. Other rows,
  // open rows and tabs stay as they are; the updates are functional so a
  // mark saved meanwhile on another row isn't lost.
  const showNewMark = async (studentId) => {
    setRetrying(prev => ({ ...prev, [studentId]: { status: 'loading' } }))
    try {
      const data = await getMarkingResults(lessonId)
      setResults(prev => withNewResult({ results: prev, checked: {}, checks: null }, data, studentId).results)
      setChecked(prev => withNewResult({ results: [], checked: prev, checks: null }, data, studentId).checked)
      setChecks(prev => data.checks ?? prev)
      setRetrying(prev => {
        const next = { ...prev }
        delete next[studentId]
        return next
      })
    } catch {
      setRetrying(prev => ({ ...prev, [studentId]: {
        status: 'complete', error: "Couldn't load the new mark. Try again.",
      } }))
    }
  }

  const retryTag = studentId => {
    const status = retrying[studentId]?.status
    if (status === 'starting' || status === 'running') return 'Retrying…'
    if (status === 'complete' || status === 'loading') return 'Retry complete'
    return 'Earlier mark'
  }

  const tagsFor = (studentId, view, finalUnavailable, offTask) => [
    wrongQuestionNote(studentId) !== undefined && { label: 'Different question?', tone: 'wrong' },
    offTask && { label: 'Off task', tone: 'wrong' },
    view?.checkedByTeacher
      ? { label: 'Checked by you', tone: 'checked' }
      : needsCheck(studentId) && { label: 'Needs your check', tone: 'check' },
    finalUnavailable && { label: retryTag(studentId), tone: 'muted' },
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
              {hasImproveFeedback && <li><ImproveMark />How to improve</li>}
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
          <ClassFeedbackOverview
            lessonId={lessonId}
            results={results}
            checked={checked}
            checkCount={checkCount}
            blindPendingCount={blindPendingIds.length}
          />
          {checkCount > 0 && (
            <div className="needs-check-banner feedback-banner" role="status">
              <p>
                <strong>{checkCount} {checkCount === 1 ? 'essay needs' : 'essays need'} your check</strong>
                <span>Borderline marks, blind checks and essays that may answer a different question.</span>
              </p>
              <Link className="review-entry-btn" to={reviewPath(lessonId, fromSessions)}>Review marks</Link>
            </div>
          )}

          {pickError && <ErrorBanner message={pickError} />}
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
              const luna = lunaView(row, checked[studentId] ?? null)
              const pickedMark = picks[studentId]?.mark ?? luna?.pickedMark
              const adjustTo = reviewAvailable ? reviewPath(lessonId, fromSessions, studentId) : null
              const couldBe = reviewAvailable
                ? couldBeText(result.engine?.level, result.engine?.borderline ? result.engine?.borderlineLevels : null)
                : null

              return (
                <FeedbackRow
                  key={studentId}
                  name={nameFor(studentId)}
                  why={whyThisLevel({
                    result, view, levelSummary, threadComments,
                    levelSummaries: luna?.levelSummaries ?? [],
                    level: checked[studentId]?.level ?? result.engine?.level ?? null,
                  })}
                  view={view}
                  couldBe={couldBe}
                  range={luna?.rangeText ?? null}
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
                  {canRetryMarking(row, checked[studentId] ?? null) && (
                    <RetryMarking state={retrying[studentId]} onRetry={() => retry(studentId)}
                      onShow={() => showNewMark(studentId)} />
                  )}
                  {luna ? (
                    <LunaScript
                      luna={luna}
                      pickedMark={pickedMark}
                      pickStatus={picks[studentId]?.status ?? null}
                      onPick={mark => pick(studentId, luna, result.engine?.level ?? null, mark)}
                      tab={lunaTabs[studentId] ?? 'strengths'}
                      onTab={next => setLunaTabs(prev => ({ ...prev, [studentId]: next }))}
                      threadComments={threadComments}
                      studentText={studentText}
                      evidenceResult={evidenceResult}
                      quoteFeedback={quoteFeedback}
                      adjustTo={adjustTo}
                    />
                  ) : (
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
                          adjustTo={adjustTo}
                        />
                      }
                    />
                  )}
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
