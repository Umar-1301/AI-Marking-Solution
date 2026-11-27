import { useState, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useParams, useNavigate } from 'react-router-dom'
import {
  getLesson,
  getStudents,
  getLessonScheme,
  getLessonUploads,
  getResultPresence,
  getMarkingJobStatuses,
  getUploadUrl,
  confirmStudentUpload,
  getReviewSummary,
  uploadToBlob,
  markStudentsWork,
  getStudentUpload,
  deleteStudentUpload,
} from '../services/api'
import { prepareCameraUpload, prepareStudentUpload, readSavedWork, sourceForAddedPage } from '../utils/studentPhotoPdf'
import MobileCamera from '../components/MobileCamera'
import useCompactView from '../hooks/useCompactView'

const CIRCUMFERENCE = 2 * Math.PI * 26
const ACTIVE_JOB_STATUSES = new Set(['queued', 'processing', 'marking_queued', 'marking'])
const LOCAL_PRE_JOB_STATUSES = new Set(['uploading', 'uploaded', 'queueing', 'uploadError'])

const jobStatusToUiStatus = status =>
  status === 'complete' ? 'marked' : status

function mergeJobStatuses(previous, jobs) {
  const next = { ...previous }
  let changed = false

  for (const job of jobs) {
    const current = next[job.studentId]

    // An upload or queue request started in this tab is newer than a
    // historical job returned by an overlapping status request.
    if (LOCAL_PRE_JOB_STATUSES.has(current?.status)) continue
    if (current?.jobId && current.jobId !== job.jobId) continue

    const nextStatus = jobStatusToUiStatus(job.status)
    if (current?.status === nextStatus && current?.jobId === job.jobId) continue

    next[job.studentId] = {
      status: nextStatus,
      jobId: job.jobId,
      error: job.status === 'failed' ? (job.error || 'Marking failed after retries') : null,
    }
    changed = true
  }

  return changed ? next : previous
}

function ProgressRing({ marked, total }) {
  const progress = total > 0
    ? (marked / total) * CIRCUMFERENCE
    : 0

  return (
    <div className="progress-ring">
      <svg viewBox="0 0 60 60" className="progress-ring-svg">
        <circle
          cx="30"
          cy="30"
          r="26"
          fill="none"
          stroke="var(--border)"
          strokeWidth="4"
        />
        <circle
          cx="30"
          cy="30"
          r="26"
          fill="none"
          stroke="var(--accent)"
          strokeWidth="4"
          strokeLinecap="round"
          strokeDasharray={`${progress} ${CIRCUMFERENCE}`}
          transform="rotate(-90 30 30)"
        />
      </svg>

      <div className="progress-ring-label">
        <span className="progress-ring-count">{marked}</span>
        <span className="progress-ring-sep">/</span>
        <span className="progress-ring-total">{total}</span>
      </div>
    </div>
  )
}

function SavedWorkThumbnails({ lessonId, studentId, pageCount, studentName, onAddPage, onDeletePage, onReplacePage }) {
  const rootRef = useRef(null)
  const fileInputRef = useRef(null)
  const operationRef = useRef(false)
  const pickerActionRef = useRef(null)
  const [pages, setPages] = useState(null)
  const [selectedPage, setSelectedPage] = useState(null)
  const [working, setWorking] = useState(false)

  useEffect(() => {
    let active = true
    const load = async () => {
      try {
        const blob = await getStudentUpload(lessonId, studentId)
        const savedPages = blob ? await readSavedWork(blob) : []
        if (active) setPages(savedPages)
      } catch {
        if (active) setPages([])
      }
    }
    const node = rootRef.current
    if (!node || typeof IntersectionObserver === 'undefined') {
      load()
      return () => { active = false }
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect()
        load()
      }
    })
    observer.observe(node)
    return () => {
      active = false
      observer.disconnect()
    }
  }, [lessonId, studentId])

  useEffect(() => {
    if (selectedPage === null) return undefined
    const onKeyDown = event => {
      if (event.key === 'Escape') setSelectedPage(null)
      if (event.key === 'ArrowLeft') setSelectedPage(index => Math.max(0, index - 1))
      if (event.key === 'ArrowRight') setSelectedPage(index => Math.min((pages?.length ?? 1) - 1, index + 1))
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selectedPage, pages])

  const count = pages?.length || pageCount || 1
  const preview = selectedPage === null ? null : pages?.[selectedPage]?.preview

  const runOperation = async action => {
    if (operationRef.current || !pages?.length) return
    operationRef.current = true
    setWorking(true)
    try {
      await action()
    } finally {
      operationRef.current = false
      setWorking(false)
    }
  }

  const openPagePicker = (action, index = null) => {
    pickerActionRef.current = { action, index }
    fileInputRef.current.value = ''
    fileInputRef.current.click()
  }

  const handlePageFileSelected = event => {
    const file = event.target.files?.[0]
    event.target.value = ''
    const selection = pickerActionRef.current
    pickerActionRef.current = null
    if (!file || !selection) return
    if (selection.action === 'replace') {
      setSelectedPage(null)
      void runOperation(() => onReplacePage(pages, selection.index, file))
    } else {
      void runOperation(() => onAddPage(pages, file))
    }
  }

  return (
    <>
      <div ref={rootRef} className="student-upload-thumbnails" aria-label={`${studentName} saved pages`}>
        {Array.from({ length: count }, (_, index) => {
          const image = pages?.[index]?.thumb
          return (
            <div key={index} className={`student-upload-thumbnail${pages === null ? ' is-loading' : ''}`}>
              {pages?.length > 0 ? (
                <button type="button" className="student-upload-thumbnail-preview" onClick={() => setSelectedPage(index)} disabled={working} aria-label={`Preview page ${index + 1} for ${studentName}`}>
                  {image ? <><img src={image} alt="" /><span>{index + 1}</span></> : <span className="student-upload-thumbnail-empty"><strong>PDF</strong><small>{index + 1}</small></span>}
                </button>
              ) : (
                <span className="student-upload-thumbnail-empty" aria-label={`Loading page ${index + 1} preview`} />
              )}
              {pages?.length > 0 && (
                <button type="button" className="student-upload-thumbnail-delete" onClick={() => void runOperation(() => onDeletePage(pages, index))} disabled={working} aria-label={`Delete page ${index + 1} for ${studentName}`} title="Delete page">×</button>
              )}
            </div>
          )
        })}
        <button type="button" className="student-upload-add-page" onClick={() => openPagePicker('add')} disabled={working || !pages?.length || count >= 5} aria-label={`Add a page for ${studentName}`} title={count >= 5 ? 'Maximum 5 pages per student' : 'Add a page'}>+</button>
        <input ref={fileInputRef} type="file" accept="image/*,.heic,.heif,.pdf" style={{ display: 'none' }} onChange={handlePageFileSelected} />
      </div>
      {selectedPage !== null && createPortal(
        <div className="student-upload-preview-backdrop" onClick={() => setSelectedPage(null)}>
          <div className="student-upload-preview" role="dialog" aria-modal="true" aria-label={`${studentName} page ${selectedPage + 1}`} onClick={event => event.stopPropagation()}>
            <div className="student-upload-preview-header"><strong>{studentName}</strong><span>Page {selectedPage + 1} of {pages.length}</span></div>
            <button type="button" className="student-upload-preview-close" onClick={() => setSelectedPage(null)} aria-label="Close preview" autoFocus>×</button>
            <div className="student-upload-preview-stage">
              <button type="button" className="student-upload-preview-arrow" onClick={() => setSelectedPage(index => index - 1)} disabled={selectedPage === 0} aria-label="Previous page for this student">‹</button>
              {preview ? <img src={preview} alt={`${studentName} page ${selectedPage + 1}`} /> : <p className="student-upload-preview-unavailable">A preview of this PDF page is unavailable.</p>}
              <button type="button" className="student-upload-preview-arrow" onClick={() => setSelectedPage(index => index + 1)} disabled={selectedPage >= pages.length - 1} aria-label="Next page for this student">›</button>
            </div>
            <div className="student-upload-preview-actions">
              <button type="button" onClick={() => openPagePicker('replace', selectedPage)} disabled={working}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 7v5h-5"/><path d="M4 17v-5h5"/><path d="M5.5 9A7 7 0 0 1 18 7l2 5M4 12l2 5a7 7 0 0 0 12.5-2"/></svg>
                Replace
              </button>
              <button type="button" className="is-danger" onClick={() => { const index = selectedPage; setSelectedPage(null); void runOperation(() => onDeletePage(pages, index)) }} disabled={working}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>
                Delete
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}

function StudentMarking() {
  const { lessonId } = useParams()
  const navigate = useNavigate()

  const [lesson, setLesson] = useState(null)
  const [students, setStudents] = useState([])
  // { scheme, ocr_text } from the backend, or null while still loading.
  // scheme is the structured selected-question object in the normal case;
  // ocr_text is only present as a fallback when there's no usable
  // structured_scheme (kept null-vs-not-yet-loaded distinct from "no
  // scheme found", which is a real state the backend can return).
  const [schemeData, setSchemeData] = useState(null)
  const [schemeError, setSchemeError] = useState(null)
  const [notFound, setNotFound] = useState(false)
  // Single switch for every level's descriptor + marks pill across every
  // AO — universal, not per-level, per the design.
  const [levelsExpanded, setLevelsExpanded] = useState(true)

  // Per-student statuses:
  // uploading   — the browser is PUTting the file to Blob Storage
  // uploaded    — the Blob PUT succeeded; queueing has not started
  // queueing    — the backend is checking ownership/upload presence and publishing
  // queued      — the backend accepted the request into Service Bus
  // processing  — the worker received the request and is preparing the file
  // marking_queued — cleaned OCR is stored and waiting for a model slot
  // marking     — the worker dispatched the file to the AI service
  // marked      — the worker persisted the result and completed the job
  // uploadError — the direct Blob upload failed
  // failed      — the backend could not queue the request
  const [markStates, setMarkStates] = useState({})
  const [isMarkingRun, setIsMarkingRun] = useState(false)
  const [draftFiles, setDraftFiles] = useState({})
  const [uploadLoadError, setUploadLoadError] = useState(null)
  const [mobileSubmitted, setMobileSubmitted] = useState(false)
  const [confirmingSubmit, setConfirmingSubmit] = useState(false)
  const isCompact = useCompactView()
  const [cameraOpen, setCameraOpen] = useState(false)
  const [cameraStudentIndex, setCameraStudentIndex] = useState(0)

  const fileInputRef = useRef(null)
  const pendingStudent = useRef(null)
  const savingStudents = useRef(new Set())

  useEffect(() => {
    if (!lessonId) {
      navigate('/', { replace: true })
      return
    }

    getLesson(lessonId)
      .then(currentLesson => {
        if (!isCompact && currentLesson.session_status === 'feedback_ready') {
          navigate(`/marking-sessions/${lessonId}`, { replace: true })
          return null
        }
        if (!currentLesson.question_confirmed && !currentLesson.session_submitted_at) {
          navigate(`/select-question/${lessonId}`, { replace: true })
          return null
        }
        setLesson(currentLesson)
        return getStudents(currentLesson.class_id)
      })
      .then(loadedStudents => { if (loadedStudents) setStudents(loadedStudents) })
      .catch(() => setNotFound(true))

    getLessonScheme(lessonId)
      .then(setSchemeData)
      .catch(err => setSchemeError(err.message))
  }, [lessonId, navigate, isCompact])

  // Restore completed results through the existing presence check and restore
  // any persisted asynchronous job state through the new job table. An active
  // newest job takes precedence over an older result during a re-mark.
  useEffect(() => {
    if (!lessonId || students.length === 0) return

    let cancelled = false

    const presenceChecks = Promise.all(
      students.map(student => getResultPresence(lessonId, student.id)
        .then(present => ({ studentId: student.id, present }))
        .catch(() => ({ studentId: student.id, present: false })))
    )

    Promise.all([
      presenceChecks,
      getMarkingJobStatuses(lessonId).catch(() => []),
      getLessonUploads(lessonId),
    ]).then(([checks, jobs, uploads]) => {
      if (cancelled) return

      setMarkStates(previous => {
        const next = { ...mergeJobStatuses(previous, jobs) }

        for (const { studentId, present } of checks) {
          if (present && next[studentId] === undefined) {
            next[studentId] = { status: 'marked' }
          }
        }
        for (const upload of uploads) {
          if (next[upload.studentId] === undefined) {
            next[upload.studentId] = { status: 'uploaded', pageCount: upload.pageCount }
          }
        }
        return next
      })
    }).catch(err => { if (!cancelled) setUploadLoadError(err.message) })

    return () => {
      cancelled = true
    }
  }, [lessonId, students])

  const hasActiveJobs = Object.values(markStates)
    .some(state => ACTIVE_JOB_STATUSES.has(state.status))

  // Poll with separate short-lived requests while work is active. setTimeout
  // is scheduled only after the previous request settles, so slow responses
  // cannot create overlapping status checks.
  useEffect(() => {
    if (!lessonId || !hasActiveJobs) return

    let cancelled = false
    let timerId

    const poll = async () => {
      try {
        const jobs = await getMarkingJobStatuses(lessonId)
        if (!cancelled) {
          setMarkStates(previous => mergeJobStatuses(previous, jobs))
        }
      } catch {
        // A transient status-check failure must not discard the last durable
        // state shown to the teacher; the next scheduled poll tries again.
      } finally {
        if (!cancelled) timerId = window.setTimeout(poll, 2000)
      }
    }

    timerId = window.setTimeout(poll, 2000)

    return () => {
      cancelled = true
      window.clearTimeout(timerId)
    }
  }, [lessonId, hasActiveJobs])

  // Once marking has finished, how many essays need the teacher's check
  // (teacher review only; the request fails quietly when it is off).
  const finishedCount = Object.values(markStates).filter(state => state.status === 'marked').length
  const [checkCount, setCheckCount] = useState(null)
  useEffect(() => {
    if (!lessonId || hasActiveJobs || isMarkingRun || finishedCount === 0) return
    let cancelled = false
    getReviewSummary(lessonId)
      .then(data => { if (!cancelled) setCheckCount(data.count) })
      .catch(() => { if (!cancelled) setCheckCount(null) })
    return () => { cancelled = true }
  }, [lessonId, hasActiveJobs, isMarkingRun, finishedCount])

  if (notFound) {
    navigate('/', { replace: true })
    return null
  }

  const markedCount = Object.values(markStates)
    .filter(state => state.status === 'marked')
    .length

  const uploadedCount = Object.values(markStates)
    .filter(state => state.status === 'uploaded')
    .length

  const handleUploadClick = studentId => {
    const input = fileInputRef.current
    if (isMarkingRun || !input) return

    pendingStudent.current = studentId
    input.value = ''
    input.click()
  }

  const handleFileSelected = event => {
    const files = Array.from(event.target.files ?? [])
    const studentId = pendingStudent.current

    pendingStudent.current = null

    if (!files.length || !studentId) return
    const existing = draftFiles[studentId] ?? []
    const combined = !isCompact || [...files, ...existing].some(file => file.type === 'application/pdf' || /\.pdf$/i.test(file.name))
      ? files : [...existing, ...files]
    if (files.length > 5 || combined.length > 5) {
      setMarkStates(previous => ({
        ...previous,
        [studentId]: previous[studentId]?.status === 'uploaded'
          ? { ...previous[studentId], error: 'Choose no more than 5 photos for one student.' }
          : { status: 'uploadError', error: 'Choose no more than 5 photos for one student.' },
      }))
      return
    }
    if (!isCompact) {
      void handleSaveUpload(studentId, files)
      return
    }
    setDraftFiles(previous => ({ ...previous, [studentId]: combined }))
    setMarkStates(previous => {
      const state = previous[studentId]
      if (!state?.error) return previous
      if (state.status === 'uploadError') {
        const next = { ...previous }
        delete next[studentId]
        return next
      }
      return { ...previous, [studentId]: { ...state, error: null } }
    })
  }

  const handleSaveUpload = async (studentId, files = draftFiles[studentId] ?? []) => {
    if (!files.length || savingStudents.current.has(studentId)) return false
    savingStudents.current.add(studentId)
    const priorState = markStates[studentId]

    setMarkStates(previous => ({
      ...previous,
      [studentId]: { status: 'uploading' },
    }))

    try {
      const { file, pageCount } = await prepareStudentUpload(files)
      const { uploadUrl, uploadId } = await getUploadUrl(lessonId, studentId, file.name)
      await uploadToBlob(uploadUrl, file)
      await confirmStudentUpload(lessonId, studentId, uploadId, file.name, pageCount)
      setMarkStates(previous => ({
        ...previous,
        [studentId]: { status: 'uploaded', pageCount },
      }))
      setDraftFiles(previous => ({ ...previous, [studentId]: [] }))
      return true
    } catch (err) {
      setMarkStates(previous => ({
        ...previous,
        [studentId]: priorState?.status === 'uploaded'
          ? { ...priorState, error: `Replacement failed: ${err.message}` }
          : { status: 'uploadError', error: err.message },
      }))
      return false
    } finally {
      savingStudents.current.delete(studentId)
    }
  }

  const handleUpdateSavedPages = async (studentId, sources) => {
    if (isMarkingRun || savingStudents.current.has(studentId)) return false
    savingStudents.current.add(studentId)
    const priorState = markStates[studentId]
    setMarkStates(previous => ({ ...previous, [studentId]: { status: 'uploading' } }))
    try {
      if (sources.length === 0) {
        await deleteStudentUpload(lessonId, studentId)
        setMarkStates(previous => {
          const next = { ...previous }
          delete next[studentId]
          return next
        })
      } else {
        const { file, pageCount } = await prepareCameraUpload(sources)
        const { uploadUrl, uploadId } = await getUploadUrl(lessonId, studentId, file.name)
        await uploadToBlob(uploadUrl, file)
        await confirmStudentUpload(lessonId, studentId, uploadId, file.name, pageCount)
        setMarkStates(previous => ({ ...previous, [studentId]: { status: 'uploaded', pageCount } }))
      }
      return true
    } catch (err) {
      setMarkStates(previous => ({
        ...previous,
        [studentId]: { ...priorState, error: `Could not update pages: ${err.message}` },
      }))
      return false
    } finally {
      savingStudents.current.delete(studentId)
    }
  }

  const handleAddSavedPage = async (studentId, pages, file) => {
    try {
      if (pages.length >= 5) throw new Error('A student can have up to 5 pages.')
      const source = await sourceForAddedPage(file)
      return handleUpdateSavedPages(studentId, [...pages.map(page => page.source), source])
    } catch (err) {
      setMarkStates(previous => ({
        ...previous,
        [studentId]: { ...previous[studentId], error: err.message },
      }))
      return false
    }
  }

  const handleDeleteSavedPage = (studentId, pages, index) =>
    handleUpdateSavedPages(studentId, pages.filter((_, pageIndex) => pageIndex !== index).map(page => page.source))

  const handleReplaceSavedPage = async (studentId, pages, index, file) => {
    try {
      const source = await sourceForAddedPage(file)
      return handleUpdateSavedPages(studentId, pages.map((page, pageIndex) => pageIndex === index ? source : page.source))
    } catch (err) {
      setMarkStates(previous => ({
        ...previous,
        [studentId]: { ...previous[studentId], error: err.message },
      }))
      return false
    }
  }

  const openCameraForStudent = studentId => {
    const index = students.findIndex(student => student.id === studentId)
    if (index < 0 || isMarkingRun) return
    setCameraStudentIndex(index)
    setCameraOpen(true)
  }

  // The camera reopens each student's saved work as separate pages.
  const loadCameraWork = async studentId => {
    const blob = await getStudentUpload(lessonId, studentId)
    return blob ? readSavedWork(blob) : []
  }

  // Called by the camera's Submit for each student with changes, with their
  // pages in order. No pages left means every saved page was deleted.
  const saveCameraStudent = async (studentId, pages) => {
    if (pages.length === 0) {
      await deleteStudentUpload(lessonId, studentId)
      setMarkStates(previous => {
        const next = { ...previous }
        delete next[studentId]
        return next
      })
      return
    }
    const { file, pageCount } = await prepareCameraUpload(pages)
    const { uploadUrl, uploadId } = await getUploadUrl(lessonId, studentId, file.name)
    await uploadToBlob(uploadUrl, file)
    await confirmStudentUpload(lessonId, studentId, uploadId, file.name, pageCount)
    setMarkStates(previous => ({
      ...previous,
      [studentId]: { status: 'uploaded', pageCount },
    }))
  }

  // Submit closes the camera after saving; × Exit closes it without saving.
  const closeCamera = () => setCameraOpen(false)

  const handleSubmit = async () => {
    if (isMarkingRun || uploadLoadError) return

    // Capture only students that are uploaded at the moment Submit is
    // clicked. Later uploads are not included in this marking run.
    const studentIdsToMark = students
      .map(student => student.id)
      .filter(studentId =>
        markStates[studentId]?.status === 'uploaded'
      )

    if (studentIdsToMark.length === 0) return

    setIsMarkingRun(true)

    try {
      setMarkStates(previous => ({
        ...previous,
        ...Object.fromEntries(studentIdsToMark.map(studentId => [
          studentId, { status: 'queueing' },
        ])),
      }))
      const response = await markStudentsWork(lessonId, studentIdsToMark)
      const jobs = new Map(response.jobs.map(job => [job.studentId, job.jobId]))
      if (jobs.size !== studentIdsToMark.length ||
          studentIdsToMark.some(studentId => !jobs.has(studentId))) {
        throw new Error('The server did not return every student job')
      }
      setMarkStates(previous => ({
        ...previous,
        ...Object.fromEntries(studentIdsToMark.map(studentId => [
          studentId, { status: 'queued', jobId: jobs.get(studentId) },
        ])),
      }))
      setLesson(previous => ({ ...previous, session_status: 'processing', session_submitted_at: new Date().toISOString() }))
      if (isCompact) setMobileSubmitted(true)
    } catch (err) {
      const rejectedStudentId = Number(err.studentId)
      const missingUpload = err.status === 400 &&
        studentIdsToMark.includes(rejectedStudentId)
      const nextStates = Object.fromEntries(studentIdsToMark.map(studentId => [
        studentId, missingUpload
          ? { status: 'uploaded' }
          : { status: 'failed', error: err.message },
      ]))
      if (missingUpload) {
        nextStates[rejectedStudentId] = { status: 'uploadError', error: err.message }
      }
      setMarkStates(previous => ({
        ...previous,
        ...nextStates,
      }))
    } finally {
      setIsMarkingRun(false)
    }
  }

  const handleProceed = () => {
    if (isMarkingRun || markedCount === 0) return
    navigate(`/student-feedback/${lessonId}`)
  }

  if (isCompact && (mobileSubmitted || ['processing', 'feedback_ready'].includes(lesson?.session_status))) {
    return (
      <main className="mobile-submit-success" role="status">
        <span className="mobile-submit-success-icon" aria-hidden="true">✓</span>
        <h1>Work submitted</h1>
        <p>Your students’ work has been saved. Marking may take a little time. Open Sessions on your desktop to view feedback when it is ready.</p>
        <button type="button" className="marking-submit-btn" onClick={() => navigate('/marking-sessions')}>Back to Sessions</button>
      </main>
    )
  }

  return (
    <div className="page">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,.heic,.heif,.pdf"
        multiple
        style={{ display: 'none' }}
        onChange={handleFileSelected}
      />

      <div className="marking-header">
        <button
          className="back-btn"
          onClick={() => navigate(isCompact ? '/marking-sessions' : '/')}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <polyline points="15 18 9 12 15 6" />
          </svg>
          Back
        </button>

        <div className="marking-header-centre">
          <h2 className="marking-class-name">
            {lesson?.class_name ?? '…'}
          </h2>
        </div>

        <ProgressRing
          marked={markedCount}
          total={students.length}
        />
      </div>

      {isCompact && students.length > 0 && (
        <button type="button" className="mobile-camera-open" onClick={() => openCameraForStudent(students[cameraStudentIndex]?.id ?? students[0].id)} disabled={isMarkingRun}>
          Open camera <span aria-hidden="true">→</span>
        </button>
      )}

      <div className="ms-ocr-box">
        <h3 className="ms-ocr-title">Mark Scheme</h3>

        {schemeError ? (
          <p className="ms-ocr-error">{schemeError}</p>
        ) : schemeData === null ? (
          <p className="ms-ocr-loading">
            Loading mark scheme…
          </p>
        ) : schemeData.scheme ? (
          <div className="ms-scheme">
            <div className="ms-scheme-header">
              <span className="ms-scheme-question">
                {schemeData.scheme.question_number}
              </span>
              {(schemeData.scheme.assessment_objectives ?? []).map((ao, i) => (
                <span key={i} className="ms-scheme-ao-badge">{ao.ao}</span>
              ))}
              {schemeData.scheme.marks !== undefined && (
                <span className="ms-scheme-marks">
                  {schemeData.scheme.marks} marks
                </span>
              )}
            </div>

            {schemeData.scheme.description && (
              <p className="ms-scheme-desc">{schemeData.scheme.description}</p>
            )}

            <div className="ms-scheme-ao-list">
              {(schemeData.scheme.assessment_objectives ?? []).map((ao, i) => (
                <div key={i} className="ms-scheme-ao">
                  <div className="ms-scheme-ao-desc-row">
                    {ao.description && (
                      <p className="ms-scheme-ao-desc">{ao.description}</p>
                    )}
                    {i === 0 && (ao.bands ?? []).length > 0 && (
                      <button
                        type="button"
                        className={`ms-scheme-levels-toggle${levelsExpanded ? '' : ' is-collapsed'}`}
                        onClick={() => setLevelsExpanded(prev => !prev)}
                        aria-label={levelsExpanded ? 'Collapse levels' : 'Expand levels'}
                        title={levelsExpanded ? 'Collapse levels' : 'Expand levels'}
                      >
                        <svg
                          className="ms-scheme-levels-toggle-icon"
                          viewBox="0 0 24 24"
                          width="20"
                          height="20"
                          aria-hidden="true"
                        >
                          <polygon
                            points="7,4 20,12 7,20"
                            fill="currentColor"
                            stroke="currentColor"
                            strokeWidth="3"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </button>
                    )}
                  </div>

                  {(ao.bands ?? []).length > 0 && (
                    <ul className="ms-scheme-bands">
                      {ao.bands.map((band, j) => (
                        <li key={j} className="ms-scheme-band">
                          <div className="ms-scheme-band-level-row">
                            <div className="ms-scheme-band-level">{band.band}</div>
                            <div className={`ms-scheme-band-marks ms-scheme-band-marks--compact${levelsExpanded ? ' is-hidden' : ''}`}>
                              <span className="ms-scheme-band-marks-num">{band.marks}</span>
                            </div>
                          </div>
                          <div className={`ms-scheme-band-collapse${levelsExpanded ? ' is-expanded' : ''}`}>
                            <div className="ms-scheme-band-collapse-inner">
                              <div className="ms-scheme-band-row">
                                <p className="ms-scheme-band-desc">{band.descriptor}</p>
                                <div className="ms-scheme-band-marks">
                                  <span className="ms-scheme-band-marks-num">{band.marks}</span>
                                </div>
                              </div>
                            </div>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          </div>
        ) : (
          // Fallback only — no structured_scheme could be extracted for
          // this lesson, so there's nothing structured to show.
          <pre className="ms-ocr-text">{schemeData.ocr_text}</pre>
        )}
      </div>

      <div className="student-marking-list">
        {uploadLoadError && <p className="ms-ocr-error" role="alert">Could not restore saved uploads: {uploadLoadError}</p>}
        <div className="student-marking-header-row">
          <span>Student</span>
          <span>Result</span>
        </div>

        {students.length === 0 ? (
          <p className="student-marking-empty">
            Loading students…
          </p>
        ) : (
          students.map(student => {
            const state = markStates[student.id]
            const status = state?.status

            return (
              <div
                key={student.id}
                className="student-marking-row"
              >
                <span className="student-marking-name">
                  {student.student_name}
                </span>

                <div className="student-mark-actions">
                  {status === 'uploading' ? (
                    <span className="student-marking-feedback-placeholder">
                      Saving upload…
                    </span>
                  ) : status === 'queueing' ? (
                    <span className="student-marking-feedback-placeholder">
                      Queueing…
                    </span>
                  ) : status === 'queued' ? (
                    <span className="student-marking-feedback-placeholder">
                      Queued
                    </span>
                  ) : status === 'processing' ? (
                    <span className="student-marking-feedback-placeholder">
                      Processing…
                    </span>
                  ) : status === 'marking_queued' ? (
                    <span className="student-marking-feedback-placeholder">
                      Queued for marking…
                    </span>
                  ) : status === 'marking' ? (
                    <span className="student-marking-feedback-placeholder">
                      Marking…
                    </span>
                  ) : status === 'marked' ? (
                    <span className="student-marking-feedback-placeholder">
                      Result ready
                    </span>
                  ) : (
                    <div className="student-upload-controls">
                      {status === 'uploaded' && (
                        <div className="student-upload-saved-row">
                          <span className="student-upload-saved">✓ Saved · {state.pageCount ?? 1} {state.pageCount === 1 ? 'page' : 'pages'}</span>
                          {!isCompact && <SavedWorkThumbnails lessonId={lessonId} studentId={student.id} pageCount={state.pageCount} studentName={student.student_name} onAddPage={(pages, file) => handleAddSavedPage(student.id, pages, file)} onDeletePage={(pages, index) => handleDeleteSavedPage(student.id, pages, index)} onReplacePage={(pages, index, file) => handleReplaceSavedPage(student.id, pages, index, file)} />}
                        </div>
                      )}
                      {(state?.error || status === 'failed') && <span className="student-mark-error">{state.error || 'This upload needs attention'}</span>}
                      <div className="student-upload-buttons">
                        {isCompact && <button className="student-upload-btn" type="button" disabled={isMarkingRun} onClick={() => openCameraForStudent(student.id)}>{status === 'uploaded' ? 'Edit photos' : 'Take photo'}</button>}
                        <button className="student-upload-btn" type="button" disabled={isMarkingRun} onClick={() => handleUploadClick(student.id)}>{status === 'uploaded' ? 'Replace work' : 'Choose photos or PDF'}</button>
                      </div>
                      {isCompact && (draftFiles[student.id]?.length ?? 0) > 0 && (
                        <div className="student-upload-draft">
                          <span>{draftFiles[student.id].length} {draftFiles[student.id].length === 1 ? 'file' : 'photos'} selected</span>
                          {status === 'uploaded' && <span>Saving will replace all saved pages.</span>}
                          <button className="student-upload-btn" type="button" onClick={() => handleSaveUpload(student.id)}>Save upload</button>
                          <button className="student-upload-clear" type="button" onClick={() => setDraftFiles(previous => ({ ...previous, [student.id]: [] }))}>Clear</button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )
          })
        )}
      </div>

      <button
        className="marking-submit-btn"
        disabled={isMarkingRun || uploadedCount === 0 || Boolean(uploadLoadError)}
        onClick={() => {
          if (!lesson?.session_submitted_at && uploadedCount < students.length) setConfirmingSubmit(true)
          else handleSubmit()
        }}
      >
        {isMarkingRun ? 'Submitting…' : `Submit ${uploadedCount} ${uploadedCount === 1 ? 'student' : 'students'}`}
      </button>

      {confirmingSubmit && (
        <div className="marking-submit-confirm" role="group" aria-label="Confirm student submission">
          <p>You have saved work for {uploadedCount} of {students.length} students. Only those {uploadedCount} {uploadedCount === 1 ? 'student' : 'students'} will be marked in this session.</p>
          <div>
            <button type="button" className="student-upload-btn" onClick={() => setConfirmingSubmit(false)}>Keep uploading</button>
            <button type="button" className="student-upload-btn" onClick={() => { setConfirmingSubmit(false); handleSubmit() }}>Submit now</button>
          </div>
        </div>
      )}

      {!isMarkingRun && !hasActiveJobs && markedCount > 0 && checkCount > 0 && (
        <p className="marking-check-count" role="status">
          {checkCount} {checkCount === 1 ? 'essay needs' : 'essays need'} your check
        </p>
      )}
      {!isMarkingRun && markedCount > 0 && (
        <button
          className="marking-submit-btn marking-proceed-btn"
          type="button"
          onClick={handleProceed}
        >
          Proceed
        </button>
      )}
      {!isMarkingRun && markedCount > 0 && (
        <p className="marking-desktop-results-note" role="status">
          Results are available on desktop.
        </p>
      )}

      {isCompact && cameraOpen && students.length > 0 && (
        <MobileCamera
          className={lesson?.class_name}
          students={students}
          studentIndex={cameraStudentIndex}
          onStudentChange={setCameraStudentIndex}
          markStates={markStates}
          questions={schemeData?.selectedQuestion ? [schemeData.selectedQuestion] : []}
          selectedQuestionId={schemeData?.selectedQuestion?.id}
          loadSavedWork={loadCameraWork}
          onSaveStudent={saveCameraStudent}
          onClose={closeCamera}
        />
      )}
    </div>
  )
}

export default StudentMarking
