import { randomUUID } from 'node:crypto'
import serviceBusClient from './index.js'
import { lessonDb, lessonUploadDb, markingDb, markingJobDb, markingOcrPageDb, modelMarkingJobDb } from './SQL/index.js'
import { findStudentUpload, downloadStudentWork } from './blob/index.js'
import {
    getMarkFromAIWithSchemeText,
    getStudentOcrPdf,
} from './services/aiService.js'
import {
    checkStudentFile, checkUploadedSize, StudentFileValidationError,
} from './security/fileSecurity.js'
import { validateStudentFile } from './security/validateFile.js'
import { buildOcrPdfChunks, pageResultsForChunk } from './utils/pdfBatch.js'
import { sanitizeAIResult } from './utils/sanitize.js'
import { cleanStudentOcr } from './security/ocrText.js'
import { resolveScheme, resolveThreadExtraction } from './utils/markingContext.js'
import { sendModelMarkingRequest } from './postOcrMarking.js'
import {
    logInfo,
    logMarkStart,
    logBlobRetrieved,
    logMarkAiDispatched,
    logMarkAiReturned,
    logMarkStored,
    logMarkFailed,
} from './logging/workerLogger.js'
import {
    MARKING_HEARTBEAT_MS,
    MARKING_LOCK_RENEWAL_MS,
    MARKING_MAX_ATTEMPTS,
    MARKING_MAX_CONCURRENT,
    MARKING_TIMEOUT_MS,
    MARKING_OCR_BATCH_SIZE,
    MARKING_OCR_BATCH_CONCURRENCY,
    MARKING_BATCH_TIMEOUT_MS,
    MARKING_MODEL_CONCURRENCY,
    OCR_RETRY_ENABLED,
} from './config/markingProcessing.js'

const QUEUE_NAME = 'student-marking'
const OCR_RETRY_QUEUE_NAME = 'student-ocr-retry'
const WORKER_ID = randomUUID()

function throwIfAborted(signal) {
    if (signal.aborted) throw signal.reason ?? new Error('Student marking attempt stopped')
}

async function uploadedWorkFor(job) {
    const saved = await lessonUploadDb.findForStudent(job.lessonId, job.studentId, job.teacherId)
    if (saved) return {
        blobName: saved.blob_name,
        fileName: saved.blob_name.split('/').pop(),
        sourceName: saved.file_name,
        mimeType: saved.mime_type,
        size: saved.size_bytes,
    }
    // Jobs submitted before the session migration have no upload receipt.
    return findStudentUpload(job.teacherId, job.lessonId, job.studentId)
}

export async function processMarkingRequest(job, attemptId, deadlineAt, signal) {
    const { jobId, teacherId, lessonId, studentId } = job ?? {}
    logMarkStart(job)
    throwIfAborted(signal)

    // This is the worker's sole SQL read: retrieve the already-authorised
    // lesson's stored mark scheme. Student/teacher validation remains in the
    // backend before the message is published.
    const ocrRow = await lessonDb.getOcrText(lessonId, teacherId)
    if (!ocrRow) throw new Error('Stored mark scheme not found')
    throwIfAborted(signal)

    const upload = await uploadedWorkFor(job)
    if (!upload) throw new Error('No uploaded work found for queued student')
    throwIfAborted(signal)

    checkUploadedSize(upload.size)
    const fileBuffer = await downloadStudentWork(upload.blobName, signal)
    logBlobRetrieved(job, upload.fileName, fileBuffer.length)
    throwIfAborted(signal)

    const file = await validateStudentFile(await checkStudentFile({
        buffer: fileBuffer,
        originalname: upload.fileName,
        mimetype: upload.mimeType,
    }))
    if (upload.sourceName) file.sourceName = upload.sourceName

    const scheme = resolveScheme(ocrRow)
    const threadExtraction = resolveThreadExtraction(ocrRow)

    await markingJobDb.markMarking(
        jobId,
        attemptId,
        teacherId,
        lessonId,
        studentId
    )

    logMarkAiDispatched(job)
    const aiStart = Date.now()
    const aiResult = await getMarkFromAIWithSchemeText(
        file,
        scheme,
        threadExtraction,
        {
            questionText: ocrRow.confirmed_question_text ?? '',
            fullSchemeOcrText: ocrRow.ocr_text ?? '',
            signal, deadlineAt, jobId, attemptId,
        }
    )
    logMarkAiReturned(job, Date.now() - aiStart)
    throwIfAborted(signal)

    await saveMarkingResult(job, attemptId, file, aiResult)
}

async function saveMarkingResult(job, attemptId, file, aiResult) {
    const { jobId, teacherId, lessonId, studentId } = job
    const sanitized = sanitizeAIResult(aiResult)
    const { aggregation, finalResult, ...holisticGrade } = sanitized

    await markingDb.markStudent(
        jobId,
        attemptId,
        teacherId,
        studentId,
        lessonId,
        file.sourceName ?? file.originalname,
        file.mimetype,
        aiResult.student_ocr_text ?? '',
        JSON.stringify(holisticGrade),
        aggregation ? JSON.stringify(aggregation) : null,
        finalResult ? JSON.stringify(finalResult) : null
    )
    logMarkStored(job)
}

async function runBatchWork(batch, attemptId, deadlineAt, signal, pending) {
    const { teacherId, lessonId } = batch[0]
    const ocrRow = await lessonDb.getOcrText(lessonId, teacherId)
    if (!ocrRow) throw new Error('Stored mark scheme not found for marking batch')

    const prepared = await Promise.all(batch.map(async job => {
        try {
            throwIfAborted(signal)
            const upload = await uploadedWorkFor(job)
            if (!upload) throw new Error(`No uploaded work found for job ${job.jobId}`)
            checkUploadedSize(upload.size)
            const buffer = await downloadStudentWork(upload.blobName, signal)
            logBlobRetrieved(job, upload.fileName, buffer.length)
            const file = await validateStudentFile(await checkStudentFile({
                buffer, originalname: upload.fileName, mimetype: upload.mimeType,
            }))
            if (upload.sourceName) file.sourceName = upload.sourceName
            return { job, file, blobName: upload.blobName }
        } catch (err) {
            if (!(err instanceof StudentFileValidationError)) throw err
            await markingJobDb.rejectInvalidFile(job.jobId, attemptId, err.message)
            pending.delete(job.jobId)
            logInfo(`Rejected invalid student file for job ${job.jobId}: ${err.message}`)
            return null
        }
    }))
    const entries = prepared.filter(Boolean)
    throwIfAborted(signal)
    if (!entries.length) return { handedOff: 0, empty: 0, invalid: batch.length }

    for (const { job, file } of entries) {
        logInfo(`[STUDENT job=${job.jobId} attempt=${attemptId}] stage=ocr status=started pages=${file.pageCount}`)
    }

    for (const { job, file, blobName } of entries) {
        await markingOcrPageDb.ensure(job, attemptId, blobName, file.pageCount)
    }

    async function performChunk(chunk) {
        await markingOcrPageDb.beginChunk(chunk.pages, attemptId)
        let results
        try {
            const response = await getStudentOcrPdf(chunk, { signal, deadlineAt })
            results = pageResultsForChunk(chunk, response)
        } catch (err) {
            if (signal.aborted) throw err
            logInfo(`OCR request for ${chunk.pages.length} page(s) needs retry: ${err.message}`)
            results = chunk.pages.map(page => ({ ...page, error: err.message }))
        }
        await markingOcrPageDb.finishChunk(results, attemptId)
    }

    const initial = []
    for (const entry of entries) {
        const rows = await markingOcrPageDb.list(entry.job.jobId, attemptId)
        initial.push({ ...entry, pageIndexes: rows.filter(row =>
            row.status !== 'complete' && row.attempt_count < 3).map(row => row.page_index) })
    }
    const chunks = await buildOcrPdfChunks(initial)
    const ocrStarted = Date.now()
    for (const chunk of chunks) {
        throwIfAborted(signal)
        await performChunk(chunk)
    }

    // A retry request contains exactly one original page. Its key retains
    // the student's original page index even though the new PDF has one page.
    for (let round = 0; round < 2; round++) {
        const retryPages = []
        for (const entry of entries) {
            const rows = await markingOcrPageDb.list(entry.job.jobId, attemptId)
            for (const row of rows) {
                if (row.status !== 'complete' && row.attempt_count < 3) {
                    retryPages.push({ entry, pageIndex: row.page_index })
                }
            }
        }
        if (!retryPages.length) break
        for (const { entry, pageIndex } of retryPages) {
            throwIfAborted(signal)
            const [chunk] = await buildOcrPdfChunks([{ ...entry, pageIndexes: [pageIndex] }])
            await performChunk(chunk)
        }
    }
    const textByJob = new Map()
    let exhausted = 0
    throwIfAborted(signal)
    for (const { job, file } of entries) {
        const rows = await markingOcrPageDb.list(job.jobId, attemptId)
        if (rows.length !== file.pageCount) throw new Error('OCR page count changed')
        const missing = rows.filter(row => row.status !== 'complete' || !row.ocr_text)
        if (missing.length) {
            if (missing.some(row => row.attempt_count < 3)) {
                throw new Error('OCR page retry stopped before all attempts finished')
            }
            await markingJobDb.failOcrPages(job.jobId, attemptId, missing.map(row => row.page_index))
            pending.delete(job.jobId)
            exhausted++
            continue
        }
        textByJob.set(job.jobId, rows.map(row => row.ocr_text).join('\n\n'))
    }
    logInfo(`Batch OCR complete: ${chunks.length} initial requests, ${textByJob.size} student texts, ${exhausted} exhausted students in ${Date.now() - ocrStarted} ms`)

    const validEntries = entries.filter(({ job }) => textByJob.has(job.jobId))
    for (const { job, file } of validEntries) {
        throwIfAborted(signal)
        const ocrId = await modelMarkingJobDb.handoffOcr(
            job, attemptId, file, textByJob.get(job.jobId), true
        )
        pending.delete(job.jobId)
        logInfo(`[STUDENT job=${job.jobId} attempt=${attemptId}] stage=ocr_stored status=complete ocr_id=${ocrId} characters=${textByJob.get(job.jobId).length}`)
        try {
            await sendModelMarkingRequest(job.jobId, 0)
            await modelMarkingJobDb.markPublished(job.jobId)
            logInfo(`[STUDENT job=${job.jobId}] stage=marking_queue status=published`)
        } catch (err) {
            // SQL is already committed; the worker recovery scan will resend.
            logInfo(`[STUDENT job=${job.jobId}] stage=marking_queue status=publish_retry_pending error=${err.message}`)
        }
    }
    return { handedOff: validEntries.length, empty: exhausted,
        invalid: batch.length - entries.length }
}

async function runOwnedBatch(batch, attemptId) {
    const controller = new AbortController()
    const pending = new Set(batch.map(job => job.jobId))
    const deadlineAt = batch[0].deadlineAt
    const remainingMs = Math.max(0, new Date(deadlineAt).getTime() - Date.now())
    const deadlineTimer = setTimeout(() => {
        controller.abort(new Error('Student marking batch timed out'))
    }, Math.min(remainingMs, MARKING_BATCH_TIMEOUT_MS))

    let stopped = false
    let heartbeatTimer
    const heartbeat = async () => {
        if (stopped || controller.signal.aborted) return
        try {
            const current = batch.filter(job => pending.has(job.jobId))
            const renewed = await Promise.all(current.map(job =>
                markingJobDb.heartbeat(job.jobId, attemptId)
            ))
            const notRenewed = current.filter((_, index) => !renewed[index])
            const states = await Promise.all(notRenewed.map(job =>
                markingJobDb.getProcessingState(job.jobId)
            ))
            if (states.some(state => state?.status !== 'complete')) {
                controller.abort(new Error('Student marking batch lost ownership'))
            }
        } catch (err) {
            controller.abort(err)
        } finally {
            if (!stopped && !controller.signal.aborted) {
                heartbeatTimer = setTimeout(heartbeat, MARKING_HEARTBEAT_MS)
            }
        }
    }
    heartbeatTimer = setTimeout(heartbeat, MARKING_HEARTBEAT_MS)
    try {
        return await runBatchWork(batch, attemptId, deadlineAt, controller.signal, pending)
    } finally {
        stopped = true
        clearTimeout(deadlineTimer)
        clearTimeout(heartbeatTimer)
    }
}

async function runOwnedAttempt(job, attemptId, deadlineAt) {
    const controller = new AbortController()
    const remainingMs = Math.max(0, new Date(deadlineAt).getTime() - Date.now())
    const deadlineTimer = setTimeout(() => {
        controller.abort(new Error('Student marking exceeded fifteen minutes'))
    }, Math.min(remainingMs, MARKING_TIMEOUT_MS))

    let stopped = false
    let heartbeatTimer
    const heartbeat = async () => {
        if (stopped || controller.signal.aborted) return
        try {
            const renewed = await markingJobDb.heartbeat(job.jobId, attemptId)
            if (!renewed) controller.abort(new Error('Student marking attempt lost ownership'))
        } catch (err) {
            controller.abort(err)
        } finally {
            if (!stopped && !controller.signal.aborted) {
                heartbeatTimer = setTimeout(heartbeat, MARKING_HEARTBEAT_MS)
            }
        }
    }
    heartbeatTimer = setTimeout(heartbeat, MARKING_HEARTBEAT_MS)

    try {
        await processMarkingRequest(job, attemptId, deadlineAt, controller.signal)
    } finally {
        stopped = true
        clearTimeout(deadlineTimer)
        clearTimeout(heartbeatTimer)
    }
}

async function settle(receiver, message, action) {
    try {
        await receiver[action](message)
    } catch (err) {
        logInfo(`Could not ${action} student marking job ${message.body?.jobId}: ${err.message}`)
    }
}

async function handleBatchMessage(receiver, message, retry = false) {
    const job = { ...message.body, retry }
    if (typeof job?.jobId !== 'string' ||
        ![job.teacherId, job.lessonId, job.studentId].every(Number.isSafeInteger)) {
        logInfo('Student marking batch message has invalid identifiers; settling it')
        await settle(receiver, message, 'completeMessage')
        return
    }

    const attemptId = randomUUID()
    const capacityDeadline = Date.now() + MARKING_BATCH_TIMEOUT_MS
    let batch = null
    while (!batch) {
        try {
            const claimed = await markingJobDb.claimBatch(
                job, WORKER_ID, attemptId, MARKING_OCR_BATCH_SIZE, true
            )
            if (claimed?.capacityBusy) {
                const state = await markingJobDb.getProcessingState(job.jobId)
                if (state?.status !== 'queued' || state.attempt_count >= MARKING_MAX_ATTEMPTS ||
                    Boolean(state.ocr_retry_pending) !== retry) {
                    await settle(receiver, message, 'completeMessage')
                    return
                }
                if (Date.now() >= capacityDeadline) {
                    await markingJobDb.scheduleRecovery(job.jobId)
                    await settle(receiver, message, 'completeMessage')
                    return
                }
                await new Promise(resolve => setTimeout(resolve, 1000))
                continue
            }
            batch = claimed
            if (batch) break
            const state = await markingJobDb.getProcessingState(job.jobId)
            if (state?.status !== 'queued' || state.attempt_count >= MARKING_MAX_ATTEMPTS ||
                Boolean(state.ocr_retry_pending) !== retry) {
                await settle(receiver, message, 'completeMessage')
                return
            }
            // A queued leader with eligible work should always form at least
            // a one-page batch. Let recovery republish unexpected races.
            await markingJobDb.scheduleRecovery(job.jobId)
            await settle(receiver, message, 'completeMessage')
            return
        } catch (err) {
            logMarkFailed(job, err)
            await settle(receiver, message, 'abandonMessage')
            return
        }
    }

    logInfo(`Claimed OCR batch of ${batch.length} students for teacher ${job.teacherId}, lesson ${job.lessonId}`)
    try {
        const result = await runOwnedBatch(batch, attemptId)
        logInfo(`Batch handed ${result.handedOff} cleaned OCR rows to model marking; ${result.empty} empty OCR jobs and ${result.invalid} invalid files isolated`)
        await settle(receiver, message, 'completeMessage')
    } catch (err) {
        logMarkFailed(job, err)
        // Keep other in-flight batches running. The existing recovery scan
        // republishes unfinished student jobs for another batch attempt.
        for (const member of batch) {
            try { await markingJobDb.finishAttemptWithError(member.jobId, attemptId) }
            catch (finishErr) { logMarkFailed(member, finishErr) }
        }
        await settle(receiver, message, 'completeMessage')
    }
}

async function handleMessage(receiver, message) {
    const job = message.body
    if (typeof job?.jobId !== 'string' ||
        ![job.teacherId, job.lessonId, job.studentId].every(Number.isSafeInteger)) {
        logInfo('Student marking message has invalid identifiers; settling it')
        await settle(receiver, message, 'completeMessage')
        return
    }

    const attemptId = randomUUID()
    const queueWaitDeadline = Date.now() + 14 * 60 * 1000
    let claim
    while (!claim) {
        try {
            claim = await markingJobDb.claimProcessing(
                job.jobId, WORKER_ID, attemptId,
                job.teacherId, job.lessonId, job.studentId
            )
            if (claim) break

            const state = await markingJobDb.getProcessingState(job.jobId)
            if (state?.status === 'queued' && state.attempt_count < MARKING_MAX_ATTEMPTS) {
                if (Date.now() >= queueWaitDeadline) {
                    // Keep the durable job queued without burning a broker
                    // delivery just because all three SQL slots were busy.
                    await markingJobDb.scheduleRecovery(job.jobId)
                    await settle(receiver, message, 'completeMessage')
                    return
                }
                await new Promise(resolve => setTimeout(resolve, 5000))
            } else {
                // Complete duplicate delivery; the active SQL owner or the
                // backend recovery scan is responsible for the job.
                await settle(receiver, message, 'completeMessage')
                return
            }
        } catch (err) {
            logMarkFailed(job, err)
            await settle(receiver, message, 'abandonMessage')
            return
        }
    }

    logInfo(`Claimed student marking job ${job.jobId}, attempt ${attemptId}, number ${claim.attempt_count}`)
    try {
        await runOwnedAttempt(job, attemptId, claim.attempt_deadline_at)
    } catch (err) {
        logMarkFailed(job, err)
        try {
            let status
            if (err instanceof StudentFileValidationError) {
                await markingJobDb.rejectInvalidFile(job.jobId, attemptId, err.message)
                status = 'failed'
            } else {
                status = await markingJobDb.finishAttemptWithError(job.jobId, attemptId)
            }
            await settle(receiver, message,
                status === 'queued' ? 'abandonMessage' : 'completeMessage')
        } catch (dbErr) {
            logMarkFailed(job, dbErr)
            await settle(receiver, message, 'abandonMessage')
        }
        return
    }

    // A lock-settlement error after SQL commit is not a failed marking job.
    await settle(receiver, message, 'completeMessage')
}

export function startMarkingWorker() {
    const receiver = serviceBusClient.createReceiver(QUEUE_NAME, {
        maxAutoLockRenewalDurationInMs: MARKING_BATCH_TIMEOUT_MS + 5 * 60 * 1000,
    })

    receiver.subscribe({
        // Even a one-student claim uses the page-aware OCR path, so a
        // multi-page PDF cannot bypass individual page retries.
        processMessage: message => handleBatchMessage(receiver, message),
        processError: async (args) => {
            logInfo(`Error receiving from "${QUEUE_NAME}": ${args.error.message}`)
        },
    // Concurrency and lock renewal stay with the SQL-owned attempt model:
    // MARKING_MAX_CONCURRENT global slots, MARKING_TIMEOUT_MS per attempt and
    // MARKING_LOCK_RENEWAL_MS renewal. The specialist branch's separate
    // MARKING_WORKER_CONCURRENCY and 30-minute renewal are not used; inside
    // each essay the AI service runs its specialist calls in parallel, capped
    // by its own OPENAI_MAX_IN_FLIGHT gate.
    }, { autoCompleteMessages: false,
        maxConcurrentCalls: MARKING_OCR_BATCH_CONCURRENCY })

    logInfo(`Subscribed to "${QUEUE_NAME}" — batch size ${MARKING_OCR_BATCH_SIZE}, OCR batch concurrency ${MARKING_OCR_BATCH_CONCURRENCY}, per-teacher model slots ${MARKING_MODEL_CONCURRENCY}.`)

    if (OCR_RETRY_ENABLED) {
        const retryReceiver = serviceBusClient.createReceiver(OCR_RETRY_QUEUE_NAME, {
            maxAutoLockRenewalDurationInMs: MARKING_BATCH_TIMEOUT_MS + 5 * 60 * 1000,
        })
        retryReceiver.subscribe({
            processMessage: message => handleBatchMessage(retryReceiver, message, true),
            processError: async (args) => {
                logInfo(`Error receiving from "${OCR_RETRY_QUEUE_NAME}": ${args.error.message}`)
            },
        }, { autoCompleteMessages: false,
            maxConcurrentCalls: MARKING_OCR_BATCH_CONCURRENCY })
        logInfo(`Subscribed to OCR retry queue "${OCR_RETRY_QUEUE_NAME}".`)
    }

    return receiver
}
