export function feedbackPath(lessonId, fromSessions = false) {
  return fromSessions ? `/marking-sessions/${lessonId}` : `/student-feedback/${lessonId}`
}

export function reviewPath(lessonId, fromSessions = false, studentId = null) {
  const base = fromSessions ? `/marking-sessions/${lessonId}/review` : `/review/${lessonId}`
  return studentId === null ? base : `${base}/${studentId}`
}
