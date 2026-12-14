// Retrying an "Earlier mark" essay on the Feedback page: its final marking was
// unavailable, so only the holistic mark shows. A retry marks the same
// uploaded file again (backend routes/retryMarking.js). When the job
// completes the row says so, and the teacher brings in the new mark with a
// click, so nothing changes on the page behind them.
// retrying: { [studentId]: { status: 'starting' | 'running', jobId? }
//                         | { status: 'complete' | 'loading', error? }
//                         | { status: 'failed', error } }

const ACTIVE_JOB_STATUSES = new Set(['queued', 'processing', 'marking_queued', 'marking'])

// Offered only on an Earlier mark row the teacher hasn't checked: re-marking
// would replace the result a checked mark is attached to.
export function canRetryMarking(row, checked = null) {
  return Boolean(row?.finalResult) && row.finalResult.status !== 'complete' && !checked
}

// Moves each running retry on from its latest job (GET /job-status): still
// running while the job is queued or marking, failed with the job's error,
// or complete -- waiting for the teacher to show the new mark. A job other
// than the retry's own is ignored.
export function updateRetries(retrying, jobs) {
  const byStudent = new Map((jobs ?? []).map(job => [job.studentId, job]))
  const next = {}
  for (const [studentId, state] of Object.entries(retrying)) {
    const job = byStudent.get(Number(studentId))
    if (state.status !== 'running' || !job || job.jobId !== state.jobId || ACTIVE_JOB_STATUSES.has(job.status)) {
      next[studentId] = state
    } else if (job.status === 'failed') {
      next[studentId] = { status: 'failed', error: job.error || 'Marking failed. The earlier mark is unchanged.' }
    } else {
      next[studentId] = { status: 'complete' }
    }
  }
  return next
}

// The page's results with one student's row replaced by the freshly fetched
// one (GET /results), and that student's checked mark with it. Every other
// row is kept as it is. checks (which essays need the teacher's eye) comes
// from the fetch, as the new mark may need a check.
export function withNewResult(current, fetched, studentId) {
  const fresh = (fetched.results ?? []).find(row => row.studentId === studentId)
  if (!fresh) return { ...current, checks: fetched.checks ?? current.checks }
  const checked = { ...current.checked }
  if (fetched.checked?.[studentId]) checked[studentId] = fetched.checked[studentId]
  else delete checked[studentId]
  return {
    results: current.results.map(row => (row.studentId === studentId ? fresh : row)),
    checked,
    checks: fetched.checks ?? current.checks,
  }
}

// After a refresh: Earlier mark rows whose latest job is still active.
export function runningRetries(rows, jobs) {
  const earlier = new Set((rows ?? []).filter(row => canRetryMarking(row)).map(row => row.studentId))
  return Object.fromEntries((jobs ?? [])
    .filter(job => earlier.has(job.studentId) && ACTIVE_JOB_STATUSES.has(job.status))
    .map(job => [job.studentId, { status: 'running', jobId: job.jobId }]))
}
