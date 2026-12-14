import FormData from 'form-data'
import fetch from 'node-fetch'

// Below Starlette's 1 MB multipart field limit. An empty value makes the AI
// service skip the Luna range, so the essay keeps its holistic mark with the
// "Earlier mark" notice instead of the whole lesson failing.
export const MAX_FULL_SCHEME_OCR_BYTES = 900 * 1024

export function schemeTextForAi(text) {
    const value = text ?? ''
    return Buffer.byteLength(value, 'utf8') > MAX_FULL_SCHEME_OCR_BYTES ? '' : value
}

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://localhost:8000'

export async function getMarkFromAIWithSchemeText(
    studentWorkFile,
    schemeText,
    threadExtraction = '',
    // questionText: the wording the teacher confirmed for this lesson
    // (teacher_ocr.confirmed_question_text), or '' for lessons created before
    // confirmation existed -- the AI service then falls back to the scheme.
    { questionText = '', fullSchemeOcrText = '', signal, deadlineAt, jobId, attemptId } = {}
) {
    const form = new FormData()
    form.append('student_work', studentWorkFile.buffer, {
        filename: studentWorkFile.originalname,
        contentType: studentWorkFile.mimetype,
    })
    form.append('scheme_text', schemeText)
    // The lesson's whole saved mark-scheme OCR: the Luna range reads it.
    form.append('full_scheme_ocr_text', schemeTextForAi(fullSchemeOcrText))
    form.append('thread_extraction', threadExtraction)
    form.append('question_text', questionText ?? '')

    let response
    try {
        response = await fetch(`${AI_SERVICE_URL}/mark-with-scheme-text`, {
            method: 'POST',
            body: form,
            headers: {
                ...form.getHeaders(),
                ...(deadlineAt ? { 'X-Student-Marking-Deadline': new Date(deadlineAt).toISOString() } : {}),
                ...(jobId ? { 'X-Student-Marking-Job-Id': jobId } : {}),
                ...(attemptId ? { 'X-Student-Marking-Attempt-Id': attemptId } : {}),
            },
            signal,
        })
    } catch (fetchErr) {
        if (signal?.aborted) throw signal.reason ?? fetchErr
        const err = new Error('AI service unreachable')
        err.aiStatus = null
        err.aiErrorCode = fetchErr.code ?? 'FETCH_ERROR'
        err.aiBody = fetchErr.message
        throw err
    }

    if (!response.ok) {
        let body = ''
        try { body = await response.text() } catch (_) {}
        const err = new Error(`AI service returned HTTP ${response.status}`)
        err.aiStatus = response.status
        err.aiErrorCode = `HTTP_${response.status}`
        err.aiBody = body.slice(0, 300)
        throw err
    }

    return response.json()
}

async function postBatchForm(path, form, { signal, deadlineAt } = {}) {
    let response
    try {
        response = await fetch(`${AI_SERVICE_URL}${path}`, {
            method: 'POST', body: form,
            headers: {
                ...form.getHeaders(),
                ...(deadlineAt ? {
                    'X-Student-Marking-Deadline': new Date(deadlineAt).toISOString(),
                } : {}),
            },
            signal,
        })
    } catch (err) {
        if (signal?.aborted) throw signal.reason ?? err
        throw new Error(`AI service request failed: ${err.message}`)
    }
    if (!response.ok) {
        const detail = (await response.text()).slice(0, 300)
        throw new Error(`AI service ${path} returned HTTP ${response.status}: ${detail}`)
    }
    return response.json()
}

export async function getStudentOcrBatch(entries, options = {}) {
    const form = new FormData()
    for (const { job, file } of entries) {
        form.append('student_works', file.buffer, {
            filename: file.originalname, contentType: file.mimetype,
        })
        form.append('slot_keys', job.jobId)
    }
    return postBatchForm('/student-ocr-batch', form, options)
}

export async function getStudentOcrPdf(chunk, options = {}) {
    const form = new FormData()
    form.append('batch_pdf', chunk.buffer, {
        filename: 'student-batch.pdf', contentType: 'application/pdf',
    })
    for (const page of chunk.pages) {
        form.append('page_keys', page.key)
        form.append('source_names', page.sourceName)
    }
    return postBatchForm('/student-ocr-pdf-batch', form, options)
}

// The batch path's marking call: same contract as getMarkFromAIWithSchemeText,
// including the confirmed question, but with the OCR text already extracted.
export async function getMarkFromOcrText(
    studentOcrText, schemeText, threadExtraction,
    { questionText = '', fullSchemeOcrText = '', ...options } = {}
) {
    const form = new FormData()
    form.append('student_ocr_text', studentOcrText)
    form.append('scheme_text', schemeText)
    form.append('full_scheme_ocr_text', schemeTextForAi(fullSchemeOcrText))
    form.append('thread_extraction', threadExtraction)
    form.append('question_text', questionText ?? '')
    return postBatchForm('/mark-with-ocr-text', form, options)
}
