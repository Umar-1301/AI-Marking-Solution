// What the marking page (pages/StudentMarking.jsx) shows when "Submit N
// students" is refused. -> { states: { [studentId]: markState }, notice }
//
// 429: the teacher's marking limit is reached (backend config/limits.js,
//   10 submissions an hour). Nothing was queued, so every student stays
//   uploaded and the next Submit sends them; the message, which says when to
//   try again, shows once above the button rather than on every student.
// 400 naming a student: that student's upload is missing; the rest stay
//   uploaded.
// Anything else: every student failed, with the message.
export function afterSubmitError(err, studentIds) {
  const each = state => Object.fromEntries(studentIds.map(studentId => [studentId, state]))
  if (err.status === 429) return { states: each({ status: 'uploaded' }), notice: err.message }

  const rejected = Number(err.studentId)
  if (err.status === 400 && studentIds.includes(rejected)) {
    return {
      states: { ...each({ status: 'uploaded' }), [rejected]: { status: 'uploadError', error: err.message } },
      notice: null,
    }
  }
  return { states: each({ status: 'failed', error: err.message }), notice: null }
}
