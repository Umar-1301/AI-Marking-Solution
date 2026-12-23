import { testFlowId, traceMarkScheme } from '../logging/markSchemeTrace.js'
import { LimitError } from '../services/limits.js'
import { sendLimit } from './rateLimit.js'

export function errorHandler(err, req, res, _next) {
    // A reached limit is an answer, not a failure: its message is written for
    // the teacher and says nothing internal (services/limits.js).
    if (err instanceof LimitError) return sendLimit(res, err)
    const flowId = testFlowId(req)
    if (flowId) {
        traceMarkScheme('http_error', {
            flow_id: flowId, job_id: req.markSchemeJobId ?? req.params?.jobId ?? null,
            error_type: err?.name ?? 'Error', status: err.status || 500,
        })
    }
    console.error(err.stack)
    res.status(err.status || 500).json({ error: 'An unexpected error occurred' })
}

// If anything crashes anywhere in the backend, this catches it and sends a clean error message back to the browser. 
// Without this, the browser would just hang or get a confusing raw crash message.
