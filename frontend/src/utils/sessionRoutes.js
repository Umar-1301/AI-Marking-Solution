export function feedbackPath(lessonId, fromSessions = false) {
  return fromSessions ? `/marking-sessions/${lessonId}` : `/student-feedback/${lessonId}`
}

export function reviewPath(lessonId, fromSessions = false, studentId = null) {
  const base = fromSessions ? `/marking-sessions/${lessonId}/review` : `/review/${lessonId}`
  return studentId === null ? base : `${base}/${studentId}`
}

// Back from the results: to the upload page when they were opened from it
// (/student-feedback), so failed work can be retried; to Sessions when they
// were opened there (/marking-sessions/:lessonId).
export function feedbackBackPath(lessonId, fromSessions = false) {
  return fromSessions ? '/marking-sessions' : `/student-marking/${lessonId}`
}

// Where the upload page sends a lesson instead of showing it, or null to
// show it. A marked session stays here: the results are one click away, and
// Back from them returns here.
export function uploadPageRedirect(lessonId, lesson) {
  if (!lesson.question_confirmed && !lesson.session_submitted_at) return `/select-question/${lessonId}`
  return null
}
