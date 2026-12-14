// The retry control under an "Earlier mark" notice on the Feedback page:
// marks the essay again from its uploaded file (utils/retryMarking.js). Once
// the retry completes, the teacher brings in the new mark with a click, so
// nothing on the page changes behind them.
// state: undefined, { status: 'starting' | 'running' }, { status: 'failed', error }
// or { status: 'complete' | 'loading', error? }.
function RetryMarking({ state, onRetry, onShow }) {
  const status = state?.status
  if (status === 'complete' || status === 'loading') {
    return (
      <div className="feedback-retry">
        <button type="button" className="review-entry-btn feedback-retry-btn" onClick={onShow}
          disabled={status === 'loading'}>
          {status === 'loading' ? 'Loading…' : 'Show the new mark'}
        </button>
        <span className="feedback-retry-status" role="status">{state.error ?? 'Retry complete.'}</span>
      </div>
    )
  }
  const busy = status === 'starting' || status === 'running'
  const failed = status === 'failed'
  return (
    <div className="feedback-retry">
      <button type="button" className="review-entry-btn feedback-retry-btn" onClick={onRetry} disabled={busy}>
        {busy ? 'Retrying…' : failed ? 'Try again' : 'Retry marking'}
      </button>
      <span className="feedback-retry-status" role="status">
        {busy ? 'Marking this essay again. This can take a few minutes.' : failed ? state.error : ''}
      </span>
    </div>
  )
}

export default RetryMarking
