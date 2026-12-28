import { randomUUID } from 'node:crypto'
import serviceBusClient from './index.js'
import { lessonDb, markingDb, modelMarkingJobDb } from './SQL/index.js'
import { getMarkFromOcrText } from './services/aiService.js'
import { sanitizeAIResult } from './utils/sanitize.js'
import { resolveScheme, resolveThreadExtraction } from './utils/markingContext.js'
import { logInfo } from './logging/workerLogger.js'
import { makeWorkScanner } from './utils/workScanner.js'
import {
    MARKING_MODEL_CONCURRENCY,
    MODEL_MARKING_CAPACITY_WAIT_MS,
    MODEL_MARKING_RECEIVER_CONCURRENCY,
    MODEL_MARKING_HEARTBEAT_MS,
    MODEL_MARKING_LOCK_RENEWAL_MS,
    MODEL_MARKING_MAX_ATTEMPTS,
    MODEL_MARKING_RECOVERY_SCAN_MS,
    MODEL_MARKING_TIMEOUT_MS,
} from './config/markingProcessing.js'

const QUEUE_NAME = 'student-model-marking'
const WORKER_ID = randomUUID()
const sender = serviceBusClient.createSender(QUEUE_NAME)

function trace(jobId, stage, status, extra = '') {
    logInfo(`[STUDENT job=${jobId}] stage=${stage} status=${status}${extra ? ` ${extra}` : ''}`)
}

export async function sendModelMarkingRequest(jobId, markingAttemptCount) {
    // Work handed on after OCR: its recovery should be running.
    recovery.wake()
    await sender.sendMessages({
        body: { jobId },
        contentType: 'application/json',
        subject: 'student-model-marking-request',
        messageId: `${jobId}:model:${markingAttemptCount}`,
    })
}

async function settle(receiver, message, action) {
    try {
        await receiver[action](message)
        return true
    } catch (err) {
        trace(message.body?.jobId ?? '?', 'marking_queue', 'settlement_failed',
            `action=${action} error=${err.message}`)
        return false
    }
}

async function deadLetter(receiver, message, jobId) {
    try {
        await receiver.deadLetterMessage(message, {
            deadLetterReason: 'ModelMarkingAttemptsExhausted',
            deadLetterErrorDescription: 'Three SQL-owned marking attempts failed',
        })
        await modelMarkingJobDb.acknowledgeDeadLetter(jobId)
        trace(jobId, 'marking_queue', 'dead_lettered')
    } catch (err) {
        // The SQL pending flag makes this recoverable if broker settlement or
        // the acknowledgement fails after the final model attempt.
        trace(jobId, 'marking_queue', 'dead_letter_pending', `error=${err.message}`)
    }
}

async function runAttempt(job, attemptId, deadlineAt) {
    const { jobId, teacherId, lessonId, studentId, ocrId } = job
    const controller = new AbortController()
    const remaining = Math.max(0, new Date(deadlineAt).getTime() - Date.now())
    const deadlineTimer = setTimeout(() => {
        controller.abort(new Error('Model marking exceeded fifteen minutes'))
    }, Math.min(remaining, MODEL_MARKING_TIMEOUT_MS))

    let stopped = false
    let heartbeatTimer
    const heartbeat = async () => {
        if (stopped || controller.signal.aborted) return
        try {
            const renewed = await modelMarkingJobDb.heartbeat(jobId, attemptId)
            if (!renewed) controller.abort(new Error('Model marking lost SQL ownership'))
            else trace(jobId, 'marking_lease', 'heartbeat', `attempt=${attemptId}`)
        } catch (err) {
            controller.abort(err)
        } finally {
            if (!stopped && !controller.signal.aborted) {
                heartbeatTimer = setTimeout(heartbeat, MODEL_MARKING_HEARTBEAT_MS)
            }
        }
    }
    heartbeatTimer = setTimeout(heartbeat, MODEL_MARKING_HEARTBEAT_MS)

    try {
        const input = await modelMarkingJobDb.getInput(jobId, attemptId)
        if (!input || !input.ocr_text?.trim()) {
            throw new Error('Stored cleaned OCR not found for marking job')
        }
        trace(jobId, 'marking_input', 'loaded',
            `attempt=${attemptId} ocr_id=${ocrId} characters=${input.ocr_text.length}`)
        const schemeRow = await lessonDb.getOcrText(lessonId, teacherId)
        if (!schemeRow) throw new Error('Stored mark scheme not found for marking job')

        const started = Date.now()
        trace(jobId, 'marking_ai', 'started', `attempt=${attemptId}`)
        let result
        try {
            result = await getMarkFromOcrText(
                input.ocr_text,
                resolveScheme(schemeRow),
                resolveThreadExtraction(schemeRow),
                { questionText: schemeRow.confirmed_question_text ?? '',
                    fullSchemeOcrText: schemeRow.ocr_text ?? '',
                    signal: controller.signal, deadlineAt }
            )
        } catch (err) {
            trace(jobId, 'marking_ai', 'failed',
                `attempt=${attemptId} error=${String(err.message).slice(0, 250)}`)
            throw err
        }
        trace(jobId, 'marking_ai', 'returned',
            `attempt=${attemptId} duration_ms=${Date.now() - started}`)
        if (controller.signal.aborted) throw controller.signal.reason
        if (result.student_ocr_text !== input.ocr_text) {
            throw new Error('AI service changed the stored cleaned OCR text')
        }

        const sanitized = sanitizeAIResult(result)
        const { aggregation, finalResult, ...holisticGrade } = sanitized
        try {
            await markingDb.markStudent(
                jobId, attemptId, teacherId, studentId, lessonId,
                input.file_name, input.mime_type, input.ocr_text,
                JSON.stringify(holisticGrade),
                aggregation ? JSON.stringify(aggregation) : null,
                finalResult ? JSON.stringify(finalResult) : null,
                ocrId
            )
        } catch (err) {
            trace(jobId, 'marking_result', 'save_failed',
                `attempt=${attemptId} error=${String(err.message).slice(0, 250)}`)
            throw err
        }
        trace(jobId, 'marking_result', 'stored_complete', `attempt=${attemptId}`)
    } finally {
        stopped = true
        clearTimeout(deadlineTimer)
        clearTimeout(heartbeatTimer)
    }
}

async function handleMessage(receiver, message) {
    recovery.wake()
    const jobId = message.body?.jobId
    if (typeof jobId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) {
        await receiver.deadLetterMessage(message, {
            deadLetterReason: 'InvalidModelMarkingMessage',
        })
        return
    }

    trace(jobId, 'marking_queue', 'received', `delivery=${message.deliveryCount}`)
    const attemptId = randomUUID()
    const capacityDeadline = Date.now() + MODEL_MARKING_CAPACITY_WAIT_MS
    let claim
    let capacityWaitLogged = false
    while (true) {
        try {
            const candidate = await modelMarkingJobDb.claim(jobId, WORKER_ID, attemptId)
            if (candidate && !candidate.capacityBusy) {
                claim = candidate
                break
            }
            if (candidate?.capacityBusy && !capacityWaitLogged) {
                trace(jobId, 'marking_queue', 'waiting_for_capacity',
                    `teacher=${candidate.teacherId}`)
                capacityWaitLogged = true
            }

            const state = await modelMarkingJobDb.getState(jobId)
            if (!state || state.status === 'complete' ||
                (state.status === 'failed' && !state.marking_dlq_pending) ||
                state.status === 'marking') {
                trace(jobId, 'marking_queue', 'duplicate_settled',
                    `sql_status=${state?.status ?? 'missing'}`)
                await settle(receiver, message, 'completeMessage')
                return
            }
            if (state.status === 'failed' && state.marking_dlq_pending) {
                await deadLetter(receiver, message, jobId)
                return
            }
            if (state.status === 'marking_queued' &&
                state.marking_attempt_count >= MODEL_MARKING_MAX_ATTEMPTS) {
                await modelMarkingJobDb.markExhausted(jobId)
                await deadLetter(receiver, message, jobId)
                return
            }
            if (state.status !== 'marking_queued') {
                await settle(receiver, message, 'completeMessage')
                return
            }
            if (Date.now() >= capacityDeadline) {
                trace(jobId, 'marking_queue', 'capacity_wait_expired')
                // SQL remains marking_queued and its recovery scan will send
                // another message without consuming a model attempt.
                await modelMarkingJobDb.scheduleRecovery(jobId)
                await settle(receiver, message, 'completeMessage')
                return
            }
            await new Promise(resolve => setTimeout(resolve, 1000))
        } catch (err) {
            trace(jobId, 'marking_queue', 'claim_failed', `error=${err.message}`)
            await settle(receiver, message, 'abandonMessage')
            return
        }
    }

    const job = {
        jobId,
        teacherId: claim.teacher_id,
        lessonId: claim.lesson_id,
        studentId: claim.student_id,
        ocrId: claim.ocr_id,
    }
    trace(jobId, 'marking_claim', 'claimed',
        `teacher=${job.teacherId} attempt=${attemptId} try=${claim.marking_attempt_count}/${MODEL_MARKING_MAX_ATTEMPTS}`)
    try {
        await runAttempt(job, attemptId, claim.attempt_deadline_at)
        if (await settle(receiver, message, 'completeMessage')) {
            trace(jobId, 'marking_queue', 'completed', `attempt=${attemptId}`)
        }
    } catch (err) {
        trace(jobId, 'marking_attempt', 'failed',
            `attempt=${attemptId} error=${String(err.message).slice(0, 250)}`)
        try {
            const failed = await modelMarkingJobDb.failAttempt(jobId, attemptId, err.message)
            if (!failed) {
                // The SQL attempt already expired or was recovered; only its
                // current owner may save or transition the job.
                await settle(receiver, message, 'completeMessage')
            } else if (failed.marking_attempt_count >= MODEL_MARKING_MAX_ATTEMPTS) {
                await modelMarkingJobDb.markExhausted(jobId)
                await deadLetter(receiver, message, jobId)
            } else {
                trace(jobId, 'marking_queue', 'retry_front',
                    `completed_tries=${failed.marking_attempt_count}`)
                if (await settle(receiver, message, 'abandonMessage')) {
                    try { await modelMarkingJobDb.markPublished(jobId) }
                    catch (publishErr) {
                        trace(jobId, 'marking_recovery', 'pending',
                            `error=${publishErr.message}`)
                    }
                }
            }
        } catch (dbErr) {
            trace(jobId, 'marking_queue', 'retry_transition_failed', `error=${dbErr.message}`)
            await settle(receiver, message, 'abandonMessage')
        }
    }
}

// Recovery for marking after OCR: puts back attempts whose lease expired (the
// worker stopped mid-job, e.g. on a restart or deploy) and resends queue
// messages that were lost. -> true while unfinished after-OCR work remains.
async function scanRecovery() {
    const recovered = await modelMarkingJobDb.recoverExpired()
    if (recovered.rowsAffected[0]) {
        logInfo(`[STUDENT] stage=marking_recovery status=expired count=${recovered.rowsAffected[0]}`)
    }
    const rows = await modelMarkingJobDb.reserveRecovery()
    for (const row of rows) {
        try {
            await sendModelMarkingRequest(row.job_id, row.marking_attempt_count)
            await modelMarkingJobDb.markPublished(row.job_id)
            trace(row.job_id, 'marking_recovery', 'republished',
                `sql_status=${row.status} completed_tries=${row.marking_attempt_count}`)
        } catch (err) {
            trace(row.job_id, 'marking_recovery', 'publish_failed', `error=${err.message}`)
        }
    }
    return modelMarkingJobDb.hasUnfinishedJobs()
}

// The recovery runs only while there is unfinished work (utils/workScanner.js):
// it starts with the worker, when marking is handed on after OCR
// (sendModelMarkingRequest) and when a message arrives, and stops when no
// after-OCR job is unfinished, so an idle app sends SQL nothing and the
// database can pause.
const recovery = makeWorkScanner({
    scan: scanRecovery,
    intervalMs: MODEL_MARKING_RECOVERY_SCAN_MS,
    onError: err => logInfo(`[STUDENT] stage=marking_recovery status=scan_failed error=${err.message}`),
})

export function startPostOcrMarkingWorker() {
    const receiver = serviceBusClient.createReceiver(QUEUE_NAME, {
        maxAutoLockRenewalDurationInMs: MODEL_MARKING_LOCK_RENEWAL_MS,
    })
    receiver.subscribe({
        processMessage: message => handleMessage(receiver, message),
        processError: async args => {
            logInfo(`[STUDENT] stage=marking_queue status=receiver_error error=${args.error.message}`)
        },
    }, { autoCompleteMessages: false,
        maxConcurrentCalls: MODEL_MARKING_RECEIVER_CONCURRENCY })

    recovery.wake()
    logInfo(`[STUDENT] stage=marking_queue status=subscribed queue=${QUEUE_NAME} per_teacher_slots=${MARKING_MODEL_CONCURRENCY} receive_handlers=${MODEL_MARKING_RECEIVER_CONCURRENCY} max_tries=${MODEL_MARKING_MAX_ATTEMPTS}`)
    return receiver
}
