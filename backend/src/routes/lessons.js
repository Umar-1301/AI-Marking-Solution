import express from 'express'
import { randomUUID } from 'node:crypto'
import multer from 'multer'
import { fileTypeFromBuffer } from 'file-type'
import heicConvert from 'heic-convert'
import sharp from 'sharp'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import config from '../config/index.js'
import { lessonDb, lessonUploadDb, markingDb, markingJobDb, classDb, reviewDb } from '../db/index.js'
import { resultsReview } from '../services/resultsReview.js'
import { classFeedbackRoute } from './classFeedback.js'
import { pickMarkRoute } from './pickMark.js'
import { retryMarkingRoute } from './retryMarking.js'
import { teacherJobError } from '../services/jobErrors.js'
import { teacherFacingEnvelope, teacherFacingResult } from '../services/teacherFacing.js'
import { makeFileSecurity, validateFilename } from '../middleware/fileSecurity.js'
import { makeValidateFile } from '../middleware/validateFile.js'
import { getOcrFromAI, getMarkFromAIWithSchemeText } from '../services/aiService.js'
import { sanitiseOcrText } from '../middleware/inputSecurity.js'
import {
    logOcrStart, logFileInfo, logAiDispatched,
    logOcrFileType, logOcrDims, logOcrPage,
    logOcrDone, logOcrFailed, logSchemeStored,
} from '../logging/ocrLogger.js'
import { generateRequestId } from '../logging/fileLogger.js'
import {
    logMarkStart, logBlobRetrieved, logMarkAiDispatched,
    logMarkAiReturned, logMarkStored, logMarkFailed,
} from '../logging/markingLogger.js'
import {
    deleteStudentWork,
    downloadStudentWork,
    generateUploadUrl,
    getStudentUploadProperties,
    studentUploadBlobName,
} from '../services/blobService.js'
import { sendStudentMarkingRequest } from '../services/queueService.js'
import { selectedDescriptorThreads } from '../services/descriptorThreadMap.js'
import { checkStudentUploadPages, FileRejectedError } from '../services/fileChecks.js'

const router = express.Router()

// TEMP DEBUG — ad-hoc inspection of the raw AI service response, before
// sanitizeAIResult() transforms anything. backend/.tmp/ is git-ignored.
// Remove this block (and its one call site below) once done inspecting.
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEBUG_DIR = path.join(__dirname, '..', '..', '.tmp')
function debugDumpAiResult(label, data) {
    try {
        if (!fs.existsSync(DEBUG_DIR)) fs.mkdirSync(DEBUG_DIR, { recursive: true })
        const file = path.join(DEBUG_DIR, `${label}-${Date.now()}.json`)
        fs.writeFileSync(file, JSON.stringify(data, null, 2))
        console.log(`[debug] raw AI result written to ${file}`)
    } catch (err) {
        console.error('[debug] failed to write AI result dump:', err.message)
    }
}

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
})

const SLOTS = [{ field: 'markScheme', label: 'Mark Scheme' }]
const STUDENT_MARK_SLOTS = [{ field: 'studentWork', label: 'Student Work' }]
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_STUDENT_UPLOAD_BYTES = 5 * 1024 * 1024
const HEIC_TYPES = new Set(['image/heic', 'image/heif'])

// Saved work is only ever served back as one of these types, and only when
// the bytes match. The stored mime type came from the browser's PUT, so it is
// not trusted on its own.
const SAVED_WORK_SIGNATURES = {
    'application/pdf': bytes => bytes.subarray(0, 5).toString('latin1') === '%PDF-',
    'image/jpeg': bytes => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
    'image/png': bytes => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    'image/webp': bytes => bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP',
}

function positiveIds(...values) {
    const ids = values.map(Number)
    return ids.every(id => Number.isSafeInteger(id) && id > 0) ? ids : null
}

// Parses structured_scheme and returns the Question object at
// selected_question_index (or the first question if none selected yet).
// Returns null if there's no usable structured_scheme at all — callers
// each decide their own fallback.
function getSelectedQuestion(ocrRow) {
    if (!ocrRow.structured_scheme) return null
    let parsed
    try { parsed = JSON.parse(ocrRow.structured_scheme) } catch { return null }

    const questions = parsed.questions
    if (!Array.isArray(questions) || questions.length === 0) return null

    const idx = ocrRow.selected_question_index ?? 0
    return questions[idx] ?? questions[0]
}

// Picks out the question-specific slice of structured_scheme the teacher
// selected on the question-picker page, so only that question's AOs/bands go
// to the LLM — not the whole paper — for multi-question mark schemes. Falls
// back to the raw OCR text if there's no structured_scheme to parse at all.
function resolveScheme(ocrRow) {
    const question = getSelectedQuestion(ocrRow)
    return question ? JSON.stringify(question) : ocrRow.ocr_text
}

// GET /lessons — all lessons belonging to the logged-in teacher, newest first.
router.get('/', async (req, res, next) => {
    try {
        res.json(await lessonDb.listLessons(req.user.id))
    } catch (err) {
        next(err)
    }
})

// GET /lessons/:id — return lesson metadata (title, class_id, class_name) for a lesson
// owned by this teacher. Used by StudentMarking to bootstrap itself from the URL alone.
router.get('/:id', async (req, res, next) => {
    try {
        const lesson = await lessonDb.findLesson(req.params.id, req.user.id)
        if (!lesson) return res.status(404).json({ error: 'Lesson not found' })
        res.json(lesson)
    } catch (err) {
        next(err)
    }
})

router.get('/:id/uploads', async (req, res, next) => {
    try {
        const lesson = await lessonDb.findLesson(req.params.id, req.user.id)
        if (!lesson) return res.status(404).json({ error: 'Session not found' })
        const uploads = await lessonUploadDb.listForLesson(req.params.id, req.user.id)
        res.json(uploads.map(row => ({
            studentId: row.student_id,
            fileName: row.file_name,
            pageCount: row.page_count,
            uploadedAt: row.uploaded_at,
        })))
    } catch (err) {
        next(err)
    }
})

// GET /lessons/:id/ocr — return the selected question's extracted mark scheme
// and compact descriptor-to-thread map, not the full thread extraction.
// Falls back to { scheme: null, ocr_text } if there's no usable
// structured_scheme yet (an older lesson, or extraction found nothing).
router.get('/:id/ocr', async (req, res, next) => {
    try {
        const row = await lessonDb.getOcrText(req.params.id, req.user.id)
        if (!row) return res.status(404).json({ error: 'Lesson not found' })

        const question = getSelectedQuestion(row)
        const selectedQuestion = {
            id: String(row.selected_question_index ?? 0),
            number: question?.question_number ?? null,
            text: row.confirmed_question_text?.trim() || question?.description || null,
            marks: question?.marks ?? null,
        }
        if (!question) return res.json({ scheme: null, ocr_text: row.ocr_text, selectedQuestion })

        res.json({
            scheme: {
                question_number:       question.question_number,
                marks:                 question.marks,
                description:           question.description,
                assessment_objectives: question.assessment_objectives ?? [],
            },
            descriptorThreads: selectedDescriptorThreads(
                row.thread_extraction,
                question.question_number
            ),
            selectedQuestion,
        })
    } catch (err) {
        next(err)
    }
})

// GET /lessons/:id/questions — return the extracted {paper_type, questions[]} for
// a lesson owned by this teacher, read back from storage rather than trusting
// whatever was streamed at upload time. Backs the question-picker page so it
// works from a direct visit or a refresh, not just immediately after upload.
router.get('/:id/questions', async (req, res, next) => {
    try {
        const row = await lessonDb.getOcrText(req.params.id, req.user.id)
        if (!row) return res.status(404).json({ error: 'Lesson not found' })

        let parsedScheme = {}
        try { parsedScheme = row.structured_scheme ? JSON.parse(row.structured_scheme) : {} }
        catch { parsedScheme = {} }

        const paperType = parsedScheme.paper_type ?? 'single'
        const questionsList = (parsedScheme.questions ?? []).map(q => ({
            question_number: q.question_number,
            marks: q.marks,
            description: q.description,
            // The mark scheme's own printed wording, or null when it doesn't
            // print one -- the picker pre-fills the confirm box from this.
            question_text: typeof q.question_text === 'string'
                && q.question_text !== 'value not found' ? q.question_text : null,
        }))

        const skippedQuestions = (Array.isArray(parsedScheme.skipped_questions)
            ? parsedScheme.skipped_questions : [])
            .map(item => ({
                question_number: item?.question_number ?? null,
                reason: item?.reason ?? null,
            }))
        const possiblyMissing = (Array.isArray(parsedScheme.possibly_missing)
            ? parsedScheme.possibly_missing : [])
            .map(item => ({ name: item?.name ?? null, reason: item?.reason ?? null }))

        res.json({ paper_type: paperType, questions: questionsList,
            skipped_questions: skippedQuestions, possibly_missing: possiblyMissing })
    } catch (err) {
        next(err)
    }
})

// PATCH /lessons/:id/select-question — store which question this lesson marks
// and the question wording the teacher confirmed for it. Ownership is enforced inside updateSelectedQuestion,
// via the same lessons -> classes -> teacher_id join every other lessonDb method uses.
router.patch('/:id/select-question', async (req, res, next) => {
    try {
        const lessonId = parseInt(req.params.id)
        const { selectedQuestionIndex, questionText } = req.body
        if (selectedQuestionIndex === undefined || selectedQuestionIndex === null) {
            return res.status(400).json({ error: 'selectedQuestionIndex is required' })
        }
        const trimmedQuestion = typeof questionText === 'string' ? questionText.trim() : ''
        if (!trimmedQuestion) {
            return res.status(400).json({ error: 'questionText is required' })
        }
        if (trimmedQuestion.length > 2000) {
            return res.status(400).json({ error: 'questionText must be 2000 characters or fewer' })
        }
        await lessonDb.updateSelectedQuestion(lessonId, req.user.id, selectedQuestionIndex, trimmedQuestion)
        res.json({ ok: true })
    } catch (err) {
        next(err)
    }
})

// POST /lessons/:sourceLessonId/reuse — clone a previous lesson's already-
// extracted mark scheme into a brand-new lesson for the given class. No
// getOcrFromAI() call — the text is read back from teacher_ocr rather than
// re-OCR'd. Only ever touches lessons/teacher_ocr (source lookup) and
// classes (ownership checks) — never students or marking_results, since
// this creates a new session rather than resuming the old one.
router.post('/:sourceLessonId/reuse', async (req, res, next) => {
    try {
        const classId = parseInt(req.body.classId)
        if (!classId) return res.status(400).json({ error: 'Class is required' })

        const cls = await lessonDb.findClass(classId, req.user.id)
        if (!cls) return res.status(404).json({ error: 'Class not found' })

        const source = await lessonDb.getSchemeForReuse(req.params.sourceLessonId, req.user.id)
        if (!source) return res.status(404).json({ error: 'Lesson not found' })

        const lessonId = await lessonDb.createLesson(
            source.lesson_title,
            classId,
            source.mark_scheme_file_name,
            source.mark_scheme_mime_type,
            source.ocr_text,
            source.structured_scheme,
            source.thread_extraction
        )

        // Same has_multiple_questions computation POST / uses, so the
        // frontend can branch on this response identically either way.
        let parsedScheme = {}
        try { parsedScheme = source.structured_scheme ? JSON.parse(source.structured_scheme) : {} }
        catch { parsedScheme = {} }
        const hasMultipleQuestions = parsedScheme.paper_type === 'multi'

        res.json({
            id: lessonId,
            class_id: classId,
            class_name: cls.class_name,
            has_multiple_questions: hasMultipleQuestions,
        })
    } catch (err) {
        next(err)
    }
})

// POST /lessons — security-check the mark scheme, OCR it, store the result.
// Streams newline-delimited JSON so the frontend can drive a progress bar.
router.post('/',
    upload.fields([{ name: 'markScheme', maxCount: 1 }]),
    makeFileSecurity(SLOTS),
    makeValidateFile(SLOTS),
    async (req, res) => {
        const classId = parseInt(req.body.classId)
        if (!classId) return res.status(400).json({ error: 'Class is required' })

        const cls = await lessonDb.findClass(classId, req.user.id)
        if (!cls) return res.status(404).json({ error: 'Class not found' })

        res.setHeader('Content-Type', 'application/x-ndjson')
        res.setHeader('Transfer-Encoding', 'chunked')
        res.setHeader('Cache-Control', 'no-cache')

        const emit = (obj) => res.write(JSON.stringify(obj) + '\n')
        const isDev = process.env.NODE_ENV !== 'production'

        if (isDev && req._securityLog?.length) {
            emit({ type: 'security', checks: req._securityLog })
        }

        const file = req.files.markScheme[0]
        const ocrStart = Date.now()

        logOcrStart(req)
        logFileInfo(req, 'SCHEME', file)
        emit({ type: 'security_pass' })

        try {
            logAiDispatched(req)
            emit({ type: 'ai_dispatched' })

            const ocrResult = await getOcrFromAI(file)

            const stages = ocrResult.stages ?? []
            const meta = ocrResult.meta

            if (meta) {
                logOcrFileType(req, meta)
                emit({ type: 'ocr_file_type', fileType: meta.file_type, pageCount: meta.page_count })
            }

            if (meta?.pages) {
                for (const pageMeta of meta.pages) {
                    logOcrDims(req, pageMeta)
                    const matchingStage = stages[pageMeta.index - 1]
                    if (matchingStage) logOcrPage(req, matchingStage, pageMeta)
                    emit({ type: 'ocr_page', index: pageMeta.index, totalPages: meta.page_count })
                }
            }

            logOcrDone(req, meta?.page_count ?? stages.length, meta?.total_chars ?? 0, Date.now() - ocrStart)

            const lessonTitle = file.originalname.replace(/\.[^.]+$/, '')
            const cleanOcrText = sanitiseOcrText(ocrResult.text ?? '')
            const structuredScheme = ocrResult.structured_scheme
                ? JSON.stringify(ocrResult.structured_scheme)
                : ''
            const threadExtraction = ocrResult.thread_scheme
                ? JSON.stringify(ocrResult.thread_scheme)
                : ''

            console.log(
                `[THREAD EXTRACTION][BACKEND] 3/5 Prepared thread extraction for SQL — characters=${threadExtraction.length}`
            )

            const lessonId = await lessonDb.createLesson(
                lessonTitle,
                classId,
                file.originalname,
                file.mimetype,
                cleanOcrText,
                structuredScheme,
                threadExtraction
            )
            logSchemeStored(req, lessonId)

            // Just enough to decide where Home.jsx navigates next — the full
            // question list itself lives in structured_scheme (already
            // persisted above) and is read back DB-side by SelectQuestion.jsx
            // via GET /:id/questions, not carried through this one-time stream.
            const parsedScheme = ocrResult.structured_scheme ?? {}
            const hasMultipleQuestions = parsedScheme.paper_type === 'multi'

            emit({
                type: 'done',
                data: {
                    id: lessonId,
                    class_id: classId,
                    class_name: cls.class_name,
                    has_multiple_questions: hasMultipleQuestions,
                },
            })
        } catch (err) {
            logOcrFailed(req, err)
            emit({
                type: 'error',
                message: 'An unexpected error occurred',
                detail: err.aiBody ?? err.message ?? null,
                code: err.aiErrorCode ?? null,
                status: err.aiStatus ?? null,
            })
        }

        res.end()
    }
)

// GET /lessons/:lessonId/results — all marking results for this lesson,
// scoped to the teacher's own classes via markingDb.getResults' join.
router.get('/:lessonId/results', async (req, res, next) => {
    try {
        const lessonId = parseInt(req.params.lessonId)
        const rows = await markingDb.getResults(lessonId, req.user.id)
        // With teacher review on, the blind checks are picked before any mark
        // is shown, and a blind-check essay is left out until the teacher has
        // reviewed it, so its mark can't be seen here first. checks says which
        // essays still need the teacher's eye, and why (reviewService.checkReasons).
        // The teacher's own marks (checked) are returned with review on or off.
        const { reviewAvailable, blindPending, checks, checked } = await resultsReview(
            { lessonDb, reviewDb, reviewEnabled: () => config.TEACHER_REVIEW_ENABLED },
            lessonId, req.user.id,
        )
        const results = rows
            .filter(r => !blindPending.includes(r.student_id))
            .map(r => ({
                studentId: r.student_id,
                markedAt: r.marked_at,
                result: teacherFacingResult(JSON.parse(r.student_grade)),
                aggregation: r.aggregation_result
                    ? teacherFacingEnvelope(JSON.parse(r.aggregation_result))
                    : null,
                finalResult: r.final_result
                    ? teacherFacingEnvelope(JSON.parse(r.final_result))
                    : null,
            }))
        res.json({ results, blindPendingStudentIds: blindPending, reviewAvailable, checks, checked })
    } catch (err) {
        next(err)
    }
})

// A cached, class-wide teaching takeaway. It reads stored marks and feedback
// on the server; the browser cannot supply or alter the source material.
// See routes/classFeedback.js.
router.post('/:lessonId/class-feedback', classFeedbackRoute({
    lessonDb, markingDb,
    blindPending: async (lessonId, teacherId) => (
        await resultsReview(
            { lessonDb, reviewDb, reviewEnabled: () => config.TEACHER_REVIEW_ENABLED },
            lessonId, teacherId,
        )
    ).blindPending,
}))

// PUT /lessons/:lessonId/results/:studentId/mark -- see routes/pickMark.js.
router.put('/:lessonId/results/:studentId/mark',
    pickMarkRoute({ lessonDb, reviewDb, reviewEnabled: () => config.TEACHER_REVIEW_ENABLED }))

// POST /lessons/:lessonId/results/:studentId/retry -- see routes/retryMarking.js.
router.post('/:lessonId/results/:studentId/retry',
    retryMarkingRoute({ lessonDb, markingJobDb, sendStudentMarkingRequest }))

// GET /lessons/:lessonId/result_presence/:studentId — true/false check for
// whether a marking result already exists for this student in this lesson.
// Deliberately returns presence only, never the result itself — kept
// separate from GET /results so pages that only need to restore tick state
// (e.g. StudentMarking on refresh) don't have to pull the full grade payload.
router.get('/:lessonId/result_presence/:studentId', async (req, res, next) => {
    try {
        const lessonId = parseInt(req.params.lessonId)
        const studentId = parseInt(req.params.studentId)
        const present = await markingDb.checkResultPresence(studentId, lessonId, req.user.id)
        res.json({ present })
    } catch (err) {
        next(err)
    }
})

// GET /lessons/:lessonId/job-status — latest asynchronous marking attempt for
// each student in this lesson. This is a short-lived authenticated status read;
// the frontend calls it periodically while one or more jobs are active.
router.get('/:lessonId/job-status', async (req, res, next) => {
    const lessonId = Number(req.params.lessonId)

    if (!Number.isSafeInteger(lessonId) || lessonId <= 0) {
        return res.status(400).json({ error: 'Valid lesson ID is required' })
    }

    try {
        const jobs = await markingJobDb.listLatestForLesson(lessonId, req.user.id)

        res.json({
            jobs: jobs.map(job => ({
                jobId: job.job_id,
                studentId: job.student_id,
                status: job.status,
                attemptCount: job.attempt_count,
                markingAttemptCount: job.marking_attempt_count,
                error: job.status === 'failed' ? teacherJobError(job.error_message) : null,
                queuedAt: job.queued_at,
                processingAt: job.processing_at,
                markingAt: job.marking_at,
                completedAt: job.completed_at,
            })),
        })
    } catch (err) {
        next(err)
    }
})

// POST /lessons/:lessonId/students/:studentId/upload-url — mint a
// short-lived, write-only SAS URL scoped to exactly this student's blob
// path. The frontend PUTs the file straight to blob storage with it; the
// file bytes never pass through this server (see services/blobService.js).
router.post('/:lessonId/students/:studentId/upload-url', async (req, res, next) => {
    try {
        const lessonId = Number(req.params.lessonId)
        const studentId = Number(req.params.studentId)
        const fileName = req.body?.fileName

        if (!Number.isSafeInteger(lessonId) || lessonId <= 0 ||
            !Number.isSafeInteger(studentId) || studentId <= 0) {
            return res.status(400).json({ error: 'Valid lesson and student IDs are required' })
        }
        if (!fileName || typeof fileName !== 'string' || fileName.length > 255) {
            return res.status(400).json({ error: 'fileName is required' })
        }
        // The same filename rules as the upload middleware and the worker,
        // applied before the upload instead of after it: the name becomes
        // part of the Blob path and is checked again at marking.
        const fileNameError = validateFilename(fileName)
        if (fileNameError) return res.status(400).json({ error: fileNameError })

        const valid = await markingDb.validateStudent(studentId, lessonId, req.user.id)
        if (!valid) return res.status(404).json({ error: 'Student not found in this lesson' })

        const lesson = await lessonDb.findLesson(lessonId, req.user.id)
        if (lesson.session_submitted_at) {
            const jobs = await markingJobDb.listLatestForLesson(lessonId, req.user.id)
            if (!jobs.some(job => job.student_id === studentId && job.status === 'failed')) {
                return res.status(409).json({ error: 'This session has already been submitted' })
            }
        }

        const uploadId = randomUUID()
        const extension = fileName.split('.').pop().toLowerCase()
        const storageName = `${uploadId}.${extension}`
        const uploadUrl = await generateUploadUrl(req.user.id, lessonId, studentId, storageName)
        res.json({ uploadUrl, uploadId })
    } catch (err) {
        next(err)
    }
})

// The PUT goes straight to Blob Storage. Confirm its exact blob before
// recording a resumable upload; merely requesting a SAS URL is insufficient.
router.post('/:lessonId/students/:studentId/upload-complete', async (req, res, next) => {
    const lessonId = Number(req.params.lessonId)
    const studentId = Number(req.params.studentId)
    const { uploadId, fileName, pageCount } = req.body ?? {}
    if (!Number.isSafeInteger(lessonId) || lessonId <= 0 ||
        !Number.isSafeInteger(studentId) || studentId <= 0 ||
        typeof uploadId !== 'string' || !UPLOAD_ID.test(uploadId) ||
        typeof fileName !== 'string' || validateFilename(fileName) ||
        !Number.isSafeInteger(pageCount) || pageCount < 1 || pageCount > 5) {
        return res.status(400).json({ error: 'Invalid upload confirmation' })
    }
    try {
        const extension = fileName.split('.').pop().toLowerCase()
        const blobName = studentUploadBlobName(req.user.id, lessonId, studentId, uploadId, extension)
        const properties = await getStudentUploadProperties(blobName)
        if (!properties || !properties.sizeBytes || properties.sizeBytes > 5 * 1024 * 1024) {
            return res.status(400).json({ error: 'Student upload is missing or exceeds 5 MB' })
        }
        const bytes = await downloadStudentWork(blobName)
        if (!bytes.length || bytes.length > MAX_STUDENT_UPLOAD_BYTES) {
            return res.status(400).json({ error: 'Student upload is missing or exceeds 5 MB' })
        }
        await checkStudentUploadPages({ buffer: bytes, mimeType: properties.mimeType, pageCount })
        const previousBlobName = await lessonUploadDb.save(lessonId, studentId, req.user.id, {
            blobName, fileName, mimeType: properties.mimeType,
            sizeBytes: properties.sizeBytes, pageCount,
        })
        // A student's pages are one PDF Blob. Replacing it after deleting a
        // page must also remove the old PDF, or the deleted image remains in
        // storage even though the receipt points at the new one.
        if (previousBlobName && previousBlobName !== blobName) {
            await deleteStudentWork(previousBlobName)
        }
        res.status(201).json({ studentId, fileName, pageCount })
    } catch (err) {
        if (err instanceof FileRejectedError) return res.status(400).json({ error: err.message })
        if (err.status) return res.status(err.status).json({ error: err.message })
        next(err)
    }
})

// GET /lessons/:lessonId/students/:studentId/upload — return a student's saved
// work to the teacher who owns it, so the phone camera can show the saved
// pages again. "Not yours" and "nothing saved" are the same 404.
router.get('/:lessonId/students/:studentId/upload', async (req, res, next) => {
    const ids = positiveIds(req.params.lessonId, req.params.studentId)
    if (!ids) return res.status(400).json({ error: 'Valid lesson and student IDs are required' })
    const [lessonId, studentId] = ids
    try {
        const upload = await lessonUploadDb.findForStudent(lessonId, studentId, req.user.id)
        if (!upload) return res.status(404).json({ error: 'No saved work for this student' })

        let mimeType = String(upload.mime_type ?? '').split(';')[0].trim().toLowerCase()
        const matchesType = SAVED_WORK_SIGNATURES[mimeType]
        if ((!matchesType && !HEIC_TYPES.has(mimeType)) ||
            !upload.size_bytes || upload.size_bytes > MAX_STUDENT_UPLOAD_BYTES) {
            return res.status(415).json({ error: 'This saved work can’t be opened in the camera' })
        }

        // Check the blob's current size before buffering it: the browser
        // writes it directly, so the recorded size alone is not enough.
        const properties = await getStudentUploadProperties(upload.blob_name)
        if (!properties) return res.status(404).json({ error: 'No saved work for this student' })
        if (!properties.sizeBytes || properties.sizeBytes > MAX_STUDENT_UPLOAD_BYTES) {
            return res.status(415).json({ error: 'This saved work can’t be opened in the camera' })
        }

        let bytes
        try {
            bytes = await downloadStudentWork(upload.blob_name)
        } catch (err) {
            if (err.statusCode === 404) return res.status(404).json({ error: 'No saved work for this student' })
            throw err
        }
        if (bytes.length > MAX_STUDENT_UPLOAD_BYTES) {
            return res.status(415).json({ error: 'This saved work can’t be opened in the camera' })
        }
        if (HEIC_TYPES.has(mimeType)) {
            // The saved MIME came from a browser PUT, so verify the actual
            // format before decoding. Return JPEG for browsers that cannot
            // render HEIC directly; the original Blob is not changed here.
            const detected = await fileTypeFromBuffer(bytes)
            if (detected?.mime !== mimeType) {
                return res.status(415).json({ error: 'This saved work can’t be opened in the camera' })
            }
            try {
                const jpeg = await heicConvert({ buffer: bytes, format: 'JPEG', quality: 0.85 })
                bytes = await sharp(Buffer.from(jpeg)).rotate()
                    .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
                    .jpeg({ quality: 85 }).toBuffer()
            } catch {
                return res.status(415).json({ error: 'This saved work can’t be opened in the camera' })
            }
            mimeType = 'image/jpeg'
        } else if (!matchesType(bytes)) {
            return res.status(415).json({ error: 'This saved work can’t be opened in the camera' })
        }

        res.set({
            'Content-Type': mimeType,
            'Content-Length': String(bytes.length),
            'Content-Disposition': 'attachment; filename="student-work"',
            'Cache-Control': 'private, no-store',
        })
        res.send(bytes)
    } catch (err) {
        next(err)
    }
})

// DELETE /lessons/:lessonId/students/:studentId/upload — the teacher deleted
// every saved page in the camera and pressed Submit. Removes the saved-upload
// record so the student has no work to mark, and deletes its Blob.
router.delete('/:lessonId/students/:studentId/upload', async (req, res, next) => {
    const ids = positiveIds(req.params.lessonId, req.params.studentId)
    if (!ids) return res.status(400).json({ error: 'Valid lesson and student IDs are required' })
    const [lessonId, studentId] = ids
    try {
        const removed = await lessonUploadDb.remove(lessonId, studentId, req.user.id, deleteStudentWork)
        if (!removed) return res.status(404).json({ error: 'No saved work for this student' })
        res.status(204).end()
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message })
        next(err)
    }
})

// The Mark button submits all uploaded students together, so the worker sees
// the complete queued set when it chooses OCR batch sizes. One student works
// through this same route.
router.post('/:lessonId/mark-students', async (req, res, next) => {
    const lessonId = Number(req.params.lessonId)
    const teacherId = req.user.id
    const studentIds = req.body?.studentIds
    if (!Number.isSafeInteger(lessonId) || lessonId <= 0 ||
        !Array.isArray(studentIds) || studentIds.length < 1 ||
        studentIds.length > 200 ||
        studentIds.some(id => !Number.isSafeInteger(id) || id <= 0) ||
        new Set(studentIds).size !== studentIds.length) {
        return res.status(400).json({ error: 'Provide 1 to 200 unique student IDs' })
    }

    try {
        const scheme = await lessonDb.getOcrText(lessonId, teacherId)
        if (!scheme) return res.status(404).json({ error: 'Lesson not found' })
        if (!scheme.confirmed_question_text?.trim()) {
            return res.status(409).json({ error: 'Confirm the question before submitting student work' })
        }

        const { jobs: rows, created } = await lessonDb.submitUploads(lessonId, teacherId, studentIds)
        if (rows.length !== studentIds.length) {
            throw new Error('Not all student marking jobs were created')
        }

        // Rows are already durable and recovery-eligible. If a send fails,
        // the recovery scanner publishes it; the client must not resubmit.
        for (const row of created ? rows : []) {
            try {
                await sendStudentMarkingRequest({
                    jobId: row.job_id, teacherId, lessonId,
                    studentId: row.student_id,
                })
                await markingJobDb.markPublished(row.job_id)
            } catch (err) {
                console.error(`Could not publish student marking job ${row.job_id}:`, err)
            }
        }

        res.status(202).json({
            ok: true,
            jobs: rows.map(row => ({ jobId: row.job_id, studentId: row.student_id })),
        })
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message, studentId: err.studentId })
        next(err)
    }
})

// POST /lessons/:lessonId/mark-student — verify the authenticated teacher,
// lesson, student and uploaded work, then hand the request to the marking
// worker through Service Bus. Marking is deliberately no longer performed by
// the HTTP request.
router.post('/:lessonId/mark-student', async (req, res, next) => {
    const lessonId = Number(req.params.lessonId)
    const studentId = Number(req.body.studentId)
    const teacherId = req.user.id

    if (!Number.isSafeInteger(lessonId) || lessonId <= 0) {
        return res.status(400).json({ error: 'Valid lesson ID is required' })
    }
    if (!Number.isSafeInteger(studentId) || studentId <= 0) {
        return res.status(400).json({ error: 'Valid student ID is required' })
    }

    // No fileSecurity middleware runs on this route anymore (no file in the
    // request body to check), so nothing else sets req._requestId — done
    // here instead, same generator every other route's logging uses.
    req._requestId = generateRequestId()
    logMarkStart(req, lessonId, studentId)

    // ownership of lesson id to teacher id is checked against db
    try {
        const ocrRow = await lessonDb.getOcrText(
            lessonId,
            teacherId
        )
        if (!ocrRow) {
            return res.status(404).json({
                error: 'Lesson not found'
            })
        }
        if (!ocrRow.confirmed_question_text?.trim()) {
            return res.status(409).json({ error: 'Confirm the question before submitting student work' })
        }

        const { jobs, created } = await lessonDb.submitUploads(lessonId, teacherId, [studentId])
        const job = jobs[0]

        if (created) {
            try {
                await sendStudentMarkingRequest({
                    jobId: job.job_id, teacherId, lessonId, studentId,
                })
                await markingJobDb.markPublished(job.job_id)
            } catch (err) {
                // The committed row is recovery-eligible if publication fails.
                console.error(`Could not publish student marking job ${job.job_id}:`, err)
            }
        }

        res.status(202).json({
            ok: true,
            queued: true,
            jobId: job.job_id,
            status: 'queued',
            requestId: req._requestId,
            studentId,
        })

    } catch (err) {
        logMarkFailed(req, err)
        if (err.status) return res.status(err.status).json({ error: err.message, studentId: err.studentId })

        // Preserve the structured error information supplied by aiService.
        if (
            err &&
            typeof err === 'object' &&
            ('aiStatus' in err || 'aiErrorCode' in err)
        ) {
            return res.status(err.aiStatus ?? 502).json({
                error: 'Marking failed',
                detail: err.aiBody ?? null,
                code: err.aiErrorCode ?? null,
            })
        }

        // Database and Blob infrastructure errors go through the central
        // handler, which logs them without exposing internals to the browser.
        next(err)
    }
})

export default router
