import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { getLessons } from '../services/api'
import { feedbackPath } from '../utils/sessionRoutes'
import useCompactView from '../hooks/useCompactView'

const SESSION_GROUPS = [
  { status: 'feedback_ready', title: 'Feedback ready' },
  { status: 'upload_needed', title: 'Upload needed' },
  { status: 'needs_attention', title: 'Needs attention' },
  { status: 'processing', title: 'Processing' },
]
const KNOWN_STATUSES = new Set(SESSION_GROUPS.map(group => group.status))
const MOBILE_STATUSES = new Set(['upload_needed', 'needs_attention'])

function PreviousSessions() {
  const [sessions, setSessions] = useState(null)
  const [error, setError] = useState(null)
  const isCompact = useCompactView()

  useEffect(() => {
    let cancelled = false
    let timerId
    const refresh = async () => {
      try {
        const lessons = await getLessons()
        if (!cancelled) {
          setSessions(lessons)
          setError(null)
        }
      } catch (err) {
        if (!cancelled) setError(err.message)
      } finally {
        if (!cancelled) timerId = window.setTimeout(refresh, 10000)
      }
    }
    refresh()
    return () => { cancelled = true; window.clearTimeout(timerId) }
  }, [])

  const visible = sessions?.filter(session => !isCompact || MOBILE_STATUSES.has(session.session_status))
  const groups = SESSION_GROUPS
    .filter(group => !isCompact || MOBILE_STATUSES.has(group.status))
    .map(group => ({ ...group, sessions: visible?.filter(session => session.session_status === group.status) ?? [] }))
    .filter(group => group.sessions.length > 0)
  if (!isCompact) {
    const otherSessions = visible?.filter(session => !KNOWN_STATUSES.has(session.session_status)) ?? []
    if (otherSessions.length) groups.push({ status: 'other', title: 'Other sessions', sessions: otherSessions })
  }
  const labelFor = status => ({
    upload_needed: 'Upload needed',
    processing: 'Processing',
    feedback_ready: 'Feedback ready',
    needs_attention: 'Needs attention',
  })[status] ?? 'Session'
  const pathFor = session => session.session_status === 'feedback_ready'
    ? feedbackPath(session.id, true)
    : !session.question_confirmed && !session.session_submitted_at
      ? `/select-question/${session.id}`
      : `/student-marking/${session.id}`

  return (
    <main className="sessions-page">
      <h1 className="sessions-title">Sessions</h1>
      {isCompact && <p className="sessions-intro">Sessions that need uploads or attention appear here. Feedback is available on desktop.</p>}
      {error && <p className="sessions-message" role="alert">Could not refresh sessions: {error}</p>}
      {sessions === null ? (
        <p className="sessions-message">Loading sessions…</p>
      ) : visible.length === 0 ? (
        <p className="sessions-message">{isCompact ? 'No sessions need uploads right now.' : 'No marking sessions yet.'}</p>
      ) : (
        <div className="sessions-sections">
          {groups.map(group => (
            <section key={group.status} className="sessions-section" aria-labelledby={`sessions-${group.status}`}>
              <div className="sessions-section-heading">
                <h2 id={`sessions-${group.status}`}>{group.title}</h2>
                <span>{group.sessions.length}</span>
              </div>
              <div className="sessions-grid">
                {group.sessions.map(session => (
                  <Link
                    key={session.id}
                    className={`sessions-card sessions-card--${session.session_status}`}
                    to={pathFor(session)}
                  >
                    <span className="sessions-card-title">{session.lesson_title}</span>
                    <span className="sessions-card-class">{session.class_name}</span>
                    <span className="sessions-card-status">{labelFor(session.session_status)}</span>
                    {session.session_status === 'upload_needed' && session.upload_count > 0 &&
                      <span className="sessions-card-count">{session.upload_count} saved {session.upload_count === 1 ? 'upload' : 'uploads'}</span>}
                  </Link>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </main>
  )
}

export default PreviousSessions
