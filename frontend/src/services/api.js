// Relative path — resolves against whatever origin served the frontend.
// In dev, Vite's server.proxy forwards /api to the backend (see vite.config.js).
// In production, the gateway/nginx routes /api to the backend container.
const API_BASE = '/api'

export async function getClasses() {
    const response = await fetch(`${API_BASE}/classes`, { credentials: 'include' })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to fetch classes')
    return data
}

export async function getStudents(classId) {
    const response = await fetch(`${API_BASE}/classes/${classId}/students`, { credentials: 'include' })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to fetch students')
    return data
}

export async function getLessons() {
    const response = await fetch(`${API_BASE}/lessons`, { credentials: 'include' })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to fetch lessons')
    return data
}

export async function getLessonUploads(lessonId) {
    const response = await fetch(`${API_BASE}/lessons/${lessonId}/uploads`, { credentials: 'include' })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to load saved uploads')
    return data
}

export async function getLesson(lessonId) {
    const response = await fetch(`${API_BASE}/lessons/${lessonId}`, { credentials: 'include' })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Lesson not found')
    return data
}

// Returns { scheme: {...}, descriptorThreads: { [descriptorId]: threadId } }
// for the lesson's selected question. The full thread extraction stays server-side.
// Falls back to { scheme: null, ocr_text } when there's no usable
// structured_scheme yet.
export async function getLessonScheme(lessonId) {
    const response = await fetch(`${API_BASE}/lessons/${lessonId}/ocr`, { credentials: 'include' })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to load mark scheme')
    return data
}

export async function getLessonQuestions(lessonId) {
    const response = await fetch(`${API_BASE}/lessons/${lessonId}/questions`, { credentials: 'include' })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to load questions')
    return data
}

// onEvent(event) fires for each streamed progress event:
//   { type: 'security_pass' }
//   { type: 'ai_dispatched' }
//   { type: 'ocr_file_type', fileType, pageCount }
//   { type: 'ocr_page', index, totalPages }
//   { type: 'done', data: { id, class_id, class_name, paper_type, questions } }
//   { type: 'error', message, detail, code, status }
export async function createLesson(classId, markSchemeFile, onEvent = () => { }) {
    const formData = new FormData()
    formData.append('markScheme', markSchemeFile)
    formData.append('classId', classId)

    const response = await fetch(`${API_BASE}/lessons`, {
        method: 'POST',
        credentials: 'include',
        body: formData,
    })

    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.includes('ndjson')) {
        if (contentType.includes('json')) {
            const data = await response.json()
            throw new Error(data.error || 'Failed to create lesson')
        }
        throw new Error(`Server error (${response.status}) — is the backend running?`)
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let result = null

    while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop()

        for (const line of lines) {
            if (!line.trim()) continue
            const event = JSON.parse(line)
            onEvent(event)
            if (event.type === 'done') result = event.data
            if (event.type === 'error') throw new Error(event.message)
        }
    }

    if (!result) throw new Error('Lesson creation did not complete')
    return result
}

export async function createMarkSchemeJob(classId, file) {
    const response = await fetch(`${API_BASE}/lessons/mark-scheme-jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ classId, fileName: file.name, mimeType: file.type }),
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to prepare mark scheme upload')
    return data
}

export async function queueMarkSchemeJob(jobId) {
    const response = await fetch(`${API_BASE}/lessons/mark-scheme-jobs/${jobId}/queue`, {
        method: 'POST',
        credentials: 'include',
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to queue mark scheme')
    return data
}

export async function getMarkSchemeJob(jobId) {
    const response = await fetch(`${API_BASE}/lessons/mark-scheme-jobs/${jobId}`, {
        credentials: 'include',
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to check mark scheme status')
    return data
}

// Clones a previous lesson's already-extracted mark scheme into a new lesson
// for the given class — no re-OCR. Returns the same shape createLesson's
// streamed 'done' event does, so callers can branch on has_multiple_questions
// identically either way.
export async function reuseMarkScheme(sourceLessonId, classId) {
    const response = await fetch(`${API_BASE}/lessons/${sourceLessonId}/reuse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ classId }),
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to reuse mark scheme')
    return data
}

export async function selectQuestion(lessonId, selectedQuestionIndex, questionText) {
    const response = await fetch(`${API_BASE}/lessons/${lessonId}/select-question`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ selectedQuestionIndex, questionText }),
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to select question')
    return data
}

// Presence-only check — true/false, never the result content. Used to
// restore tick state on page load without pulling the full grade payload.
export async function getResultPresence(lessonId, studentId) {
    const response = await fetch(`${API_BASE}/lessons/${lessonId}/result_presence/${studentId}`, {
        credentials: 'include',
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to check result status')
    return data.present
}

// Returns the newest persisted marking job for each student in a lesson.
// The request itself is short-lived; StudentMarking repeats it only while at
// least one job is queued, processing, or marking.
export async function getMarkingJobStatuses(lessonId) {
    const response = await fetch(`${API_BASE}/lessons/${lessonId}/job-status`, {
        credentials: 'include',
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to check marking job status')
    return data.jobs
}

export async function getMarkingResults(lessonId) {
    const response = await fetch(`${API_BASE}/lessons/${lessonId}/results`, { credentials: 'include' })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to fetch results')
    // blindPendingStudentIds: blind-check essays left out of results until
    // the teacher has reviewed them. reviewAvailable: teacher review is on
    // and this lesson's question can be reviewed.
    // checks (teacher review on): { count, byStudent: { [id]: reasons },
    // wrongQuestion: { [id]: note } } -- essays that need the teacher's eye.
    return {
        results: data.results,
        blindPendingStudentIds: data.blindPendingStudentIds ?? [],
        reviewAvailable: Boolean(data.reviewAvailable),
        checks: data.checks ?? null,
        // checked: { [id]: { level, mark, markRange, maxMark, suggested } } once reviewed.
        checked: data.checked ?? {},
    }
}

// The class takeaway (backend routes/classFeedback.js). Answers at once with
// its status; while 'preparing', the panel asks again. retry: the panel's Try
// again, which is the only thing that starts a failed generation again. The
// JSON body is required: the route refuses anything a cross-site form could send.
export async function getClassFeedback(lessonId, { retry = false } = {}) {
    const response = await fetch(`${API_BASE}/lessons/${lessonId}/class-feedback`, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(retry ? { retry: true } : {}),
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(data.error || 'Could not generate class feedback')
    return data
}

// Teacher review (backend routes/review.js). The backend returns 404 while
// TEACHER_REVIEW_ENABLED is off; err.status lets pages tell that apart.
async function reviewRequest(path, options, fallbackMessage) {
    const response = await fetch(`${API_BASE}/lessons/${path}`, { credentials: 'include', ...options })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
        const error = new Error(data.error || fallbackMessage)
        error.status = response.status
        throw error
    }
    return data
}

// Returns { progress: { reviewed, total }, items: [...] }
export async function getReviewList(lessonId) {
    return reviewRequest(`${lessonId}/review`, {}, 'Failed to load essays to review')
}

// Returns { count } -- essays still needing the teacher's check.
export async function getReviewSummary(lessonId) {
    return reviewRequest(`${lessonId}/review/summary`, {}, 'Failed to load review summary')
}

export async function getReviewEssay(lessonId, studentId) {
    return reviewRequest(`${lessonId}/review/${studentId}`, {}, 'Failed to load essay')
}

// body: { teacherLevel, teacherMark?, reasonCodes?, secondsSpent? }
export async function saveReview(lessonId, studentId, body) {
    return reviewRequest(`${lessonId}/review/${studentId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    }, 'Failed to save review')
}

// The teacher's mark picked from a Luna range (backend routes/pickMark.js).
// Works with teacher review on or off. Returns { level, mark }.
export async function pickMark(lessonId, studentId, mark) {
    return reviewRequest(`${lessonId}/results/${studentId}/mark`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mark }),
    }, 'Failed to save the mark')
}

// Marks an "Earlier mark" essay again from its uploaded file (backend
// routes/retryMarking.js). Returns { jobId }; GET /job-status follows it.
// The empty JSON body is required: the route refuses anything a cross-site
// form could send.
export async function retryMarking(lessonId, studentId) {
    return reviewRequest(`${lessonId}/results/${studentId}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
    }, 'Could not retry marking')
}

// Requests a short-lived, write-only SAS URL and unique upload ID scoped to
// one student's blob path. The file bytes go directly to Blob Storage.
export async function getUploadUrl(lessonId, studentId, fileName) {
    const response = await fetch(`${API_BASE}/lessons/${lessonId}/students/${studentId}/upload-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ fileName }),
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to get upload URL')
    return data
}

export async function confirmStudentUpload(lessonId, studentId, uploadId, fileName, pageCount) {
    const response = await fetch(`${API_BASE}/lessons/${lessonId}/students/${studentId}/upload-complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ uploadId, fileName, pageCount }),
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to save uploaded work')
    return data
}

// The student's saved work (one PDF, or a single photo for older uploads) for
// the phone camera to reopen. Resolves to null when nothing is saved.
export async function getStudentUpload(lessonId, studentId) {
    const response = await fetch(`${API_BASE}/lessons/${lessonId}/students/${studentId}/upload`, {
        credentials: 'include',
    })
    if (response.status === 404) return null
    if (!response.ok) {
        const data = await response.json().catch(() => ({}))
        throw new Error(data.error || 'Could not load saved work')
    }
    return response.blob()
}

// Removes a student's saved work after every page was deleted in the camera.
// A 404 means there is nothing saved, which is the outcome the caller wants.
export async function deleteStudentUpload(lessonId, studentId) {
    const response = await fetch(`${API_BASE}/lessons/${lessonId}/students/${studentId}/upload`, {
        method: 'DELETE',
        credentials: 'include',
    })
    if (response.ok || response.status === 404) return
    const data = await response.json().catch(() => ({}))
    throw new Error(data.error || 'Could not delete saved work')
}

// PUTs straight to blob storage using the SAS URL above — bypasses our own
// backend entirely for the file bytes. Not our API, so no API_BASE and no
// credentials (auth is the SAS query string itself, not our session
// cookie). x-ms-blob-type is required by the Blob REST API for a block
// blob PUT.
export async function uploadToBlob(uploadUrl, file) {
    const response = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
            'x-ms-blob-type': 'BlockBlob',
            'Content-Type': file.type,
        },
        body: file,
    })
    if (!response.ok) throw new Error(`Blob upload failed (${response.status})`)

    // Browser-console only — there's no frontend logging pipeline in this
    // app, and this PUT goes straight to Azure, bypassing our backend
    // entirely, so no server-side log can see this event at all. If this
    // ever needs to be durable (queryable, retained), it'd need to be
    // reported back to the backend as its own call.
    console.info(`[blob] uploaded ${file.name} (${file.size} bytes)`)
}

// Queues a marking request for work already stored in Blob Storage.
// Only identifiers cross this request; teacherId comes from the JWT cookie.
export async function markStudentsWork(lessonId, studentIds) {
    const response = await fetch(`${API_BASE}/lessons/${lessonId}/mark-students`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ studentIds }),
    })
    if (response.status === 401) {
        throw new Error('Your session has expired. Please log in again.')
    }
    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.includes('json')) {
        throw new Error(`Server error (${response.status}) — is the backend running?`)
    }
    const data = await response.json()
    if (!response.ok) {
        const error = new Error(data.error || 'Failed to queue student work')
        error.status = response.status
        error.studentId = data.studentId
        throw error
    }
    return data
}

export async function markStudentWork(lessonId, studentId) {
    const response = await fetch(`${API_BASE}/lessons/${lessonId}/mark-student`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ studentId }),
    })

    if (response.status === 401) {
        throw new Error('Your session has expired. Please log in again.')
    }

    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.includes('json')) {
        throw new Error(`Server error (${response.status}) — is the backend running?`)
    }

    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to queue student work')
    return data
}

export async function createClass(className, students) {
    const response = await fetch(`${API_BASE}/classes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ className, students }),
    })
    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.includes('json')) {
        throw new Error(`Server error (${response.status}) — is the backend running?`)
    }
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to create class')
    return data
}

export async function renameClass(classId, className) {
    const response = await fetch(`${API_BASE}/classes/${classId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ class_name: className }),
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to rename class')
    return data
}

export async function addStudentToClass(classId, studentName) {
    const response = await fetch(`${API_BASE}/classes/${classId}/students`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ student_name: studentName }),
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to add student')
    return data
}

export async function renameStudent(classId, studentId, studentName) {
    const response = await fetch(`${API_BASE}/classes/${classId}/students/${studentId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ student_name: studentName }),
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to rename student')
    return data
}

export async function deleteStudent(classId, studentId) {
    const response = await fetch(`${API_BASE}/classes/${classId}/students/${studentId}`, {
        method: 'DELETE',
        credentials: 'include',
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Failed to delete student')
    return data
}

// credentials: 'include' is required on every request so the browser
// attaches the httpOnly aimira_token cookie automatically.
// The token never touches JavaScript — it is set and cleared by the backend.

export async function refreshSession() {
    const response = await fetch(`${API_BASE}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
    })
    if (!response.ok) return null
    return response.json()
}
