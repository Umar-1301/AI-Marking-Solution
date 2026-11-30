import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { photoPreviews } from '../utils/studentPhotoPdf'

// Ticking a photo keeps it in the camera only. Submit (top right) saves every
// student's ticked photos and deletions, then returns to the upload page.
// × Exit leaves straight away when nothing is staged, and otherwise asks
// before discarding this visit's changes. Saved work stays as it was.

const MAX_CAMERA_PAGES = 5
// Work already handed in for marking can be viewed but not changed here.
const LOCKED_STATUSES = new Set(['uploading', 'queueing', 'queued', 'processing', 'marking_queued', 'marking', 'marked'])

let lastPhotoId = 0
const nextPhotoId = () => `camera-photo-${++lastPhotoId}`

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`
const tickedIn = tray => tray?.photos.filter(photo => photo.state === 'ticked').length ?? 0
const savedIn = tray => tray?.photos.filter(photo => photo.state === 'saved').length ?? 0
const removedIn = tray => tray?.removed.length ?? 0
const changesIn = tray => tickedIn(tray) + removedIn(tray)

function changeSummary(ticked, removed) {
  return [
    ticked ? plural(ticked, 'ticked photo', 'ticked photos') : '',
    removed ? plural(removed, 'deletion', 'deletions') : '',
  ].filter(Boolean).join(' and ')
}

function trayStatus(tray) {
  const saved = savedIn(tray)
  const ticked = tickedIn(tray)
  const removed = removedIn(tray)
  return [
    saved ? `${saved} saved` : '',
    ticked ? `${ticked} ticked, not saved` : '',
    removed ? `${removed} deleted, not saved` : '',
  ].filter(Boolean).join(' · ')
}

function questionLabel(number) {
  if (number == null || number === '') return 'Question'
  const label = String(number)
  return /^q(?:uestion)?(?:\b|\d)/i.test(label) ? label : `Question ${label}`
}

async function capturePhoto(video, stream) {
  const track = stream?.getVideoTracks()[0]
  if (track && typeof window.ImageCapture === 'function') {
    try {
      return await new window.ImageCapture(track).takePhoto()
    } catch {
      // Some browsers expose ImageCapture but cannot take a still on this device.
    }
  }

  const canvas = document.createElement('canvas')
  canvas.width = video.videoWidth
  canvas.height = video.videoHeight
  if (!canvas.width || !canvas.height) throw new Error('The camera is still starting. Try again.')
  canvas.getContext('2d').drawImage(video, 0, 0)
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92))
  if (!blob) throw new Error('Could not capture a photo. Try again.')
  return blob
}

// The on-screen rectangle of an object-fit: contain image.
function containedRect(img) {
  const box = img.getBoundingClientRect()
  const { naturalWidth: width, naturalHeight: height } = img
  if (!width || !height || !box.width || !box.height) return null
  const scale = Math.min(box.width / width, box.height / height)
  return {
    left: box.left + (box.width - width * scale) / 2,
    top: box.top + (box.height - height * scale) / 2,
    width: width * scale,
    height: height * scale,
  }
}

const prefersReducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

const ICON_PATHS = {
  close: <path d="M6 6l12 12M18 6L6 18" />,
  tick: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  redo: <><path d="M20 12a8 8 0 1 1-2.34-5.66" /><path d="M20 4v4.5h-4.5" /></>,
  gallery: <><rect x="3" y="4" width="18" height="16" rx="3" /><circle cx="9" cy="10" r="1.8" /><path d="M4.5 18.5l5-5 3.5 3.5 2.5-2.5 4 4" /></>,
  flip: <><path d="M3.5 8.5h3.2L8.4 6h7.2l1.7 2.5h3.2v11h-17z" /><path d="M9 13.2a3 3 0 0 1 5.4-1.6" /><path d="M15 14.2a3 3 0 0 1-5.4 1.6" /><path d="M14.6 9.8v1.9h-1.9M9.4 17.6v-1.9h1.9" /></>,
  trash: <><path d="M4 7h16" /><path d="M9.5 7V4.5h5V7" /><path d="M6.5 7l1 12.5h9l1-12.5" /><path d="M10 11v5M14 11v5" /></>,
}

function Icon({ name }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={name === 'tick' ? 3 : 2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICON_PATHS[name]}
    </svg>
  )
}

export default function MobileCamera({
  className,
  students,
  studentIndex,
  onStudentChange,
  markStates,
  questions,
  selectedQuestionId,
  onQuestionChange,
  loadSavedWork,
  onSaveStudent,
  onClose,
}) {
  const rootRef = useRef(null)
  const videoRef = useRef(null)
  const streamRef = useRef(null)
  const fxRef = useRef(null)
  const previewImageRef = useRef(null)
  const galleryInputRef = useRef(null)
  const exitButtonRef = useRef(null)
  const flyFrom = useRef(null)
  const swipeStart = useRef(null)
  const swiped = useRef(false)
  const loadingIds = useRef(new Set())
  const galleryRunRef = useRef(null)
  const lastGalleryRun = useRef(null)
  const galleryPicked = useRef(false)

  const [facingMode, setFacingMode] = useState('environment')
  const [cameraReady, setCameraReady] = useState(false)
  const [cameraError, setCameraError] = useState('')
  const [captureError, setCaptureError] = useState('')
  const [submitError, setSubmitError] = useState('')
  const [notice, setNotice] = useState('')
  // studentId -> { status: 'loading' | 'ready' | 'error', photos, removed, error }
  // photo: { id, state: 'saved' | 'ticked', source, preview, thumb, replaced }
  const [trays, setTrays] = useState({})
  const [preview, setPreview] = useState(null)
  const [queue, setQueue] = useState([])
  const [redo, setRedo] = useState(null)
  const [galleryRun, setGalleryRun] = useState(null)
  const [panel, setPanel] = useState(null)
  const [capturing, setCapturing] = useState(false)
  const [opening, setOpening] = useState(false)
  const [saving, setSaving] = useState(false)
  const [arriving, setArriving] = useState(null)
  const [justTicked, setJustTicked] = useState(null)

  const student = students[studentIndex]
  const studentId = student?.id
  const tray = trays[studentId]
  const locked = LOCKED_STATUSES.has(markStates[studentId]?.status)
  const editable = tray?.status === 'ready' && !locked
  const photoCount = tray?.photos.length ?? 0
  const redoIndex = redo && redo.studentId === studentId
    ? tray?.photos.findIndex(photo => photo.id === redo.photoId) ?? -1
    : -1
  const queuedForStudent = queue.filter(item => item.studentId === studentId).length
  const full = redoIndex < 0 && photoCount + queuedForStudent >= MAX_CAMERA_PAGES
  const totalTicked = students.reduce((count, item) => count + tickedIn(trays[item.id]), 0)
  const totalRemoved = students.reduce((count, item) => count + removedIn(trays[item.id]), 0)
  const totalChanges = totalTicked + totalRemoved
  const busy = saving
  const currentQuestion = questions.find(question => question.id === selectedQuestionId) ?? questions[0]

  const updateTray = useCallback((id, update) => {
    setTrays(previous => ({ ...previous, [id]: update(previous[id]) }))
  }, [])

  const setRun = run => {
    galleryRunRef.current = run
    if (run) lastGalleryRun.current = run
    setGalleryRun(run)
  }

  useEffect(() => {
    const priorOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    exitButtonRef.current?.focus()
    return () => { document.body.style.overflow = priorOverflow }
  }, [])

  // Load each student's saved work from the server the first time they are
  // shown. This always asks the server rather than trusting the page's upload
  // statuses, which may still be loading; an empty tray that hid saved work
  // would let Submit overwrite it.
  useEffect(() => {
    if (studentId == null || trays[studentId] || loadingIds.current.has(studentId)) return
    loadingIds.current.add(studentId)
    updateTray(studentId, () => ({ status: 'loading', photos: [], removed: [] }))
    loadSavedWork(studentId)
      .then(pages => updateTray(studentId, () => ({
        status: 'ready',
        removed: [],
        photos: pages.map(page => ({ id: nextPhotoId(), state: 'saved', replaced: null, ...page })),
      })))
      .catch(error => updateTray(studentId, () => ({
        status: 'error', photos: [], removed: [], error: error.message,
      })))
      .finally(() => loadingIds.current.delete(studentId))
  }, [studentId, trays, loadSavedWork, updateTray])

  useEffect(() => {
    let cancelled = false
    let localStream
    const video = videoRef.current
    setCameraReady(false)
    setCameraError('')

    async function start() {
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraError('Camera access is unavailable here. Open the site in a normal browser tab, or choose photos from your gallery.')
        return
      }
      try {
        localStream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: facingMode },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
        })
        if (cancelled) {
          localStream.getTracks().forEach(track => track.stop())
          return
        }
        streamRef.current = localStream
        if (video) {
          video.srcObject = localStream
          await video.play()
        }
        if (!cancelled) setCameraReady(true)
      } catch (error) {
        localStream?.getTracks().forEach(track => track.stop())
        if (streamRef.current === localStream) streamRef.current = null
        if (video) video.srcObject = null
        if (!cancelled) {
          setCameraError(error.name === 'NotAllowedError'
            ? 'Camera permission was denied. Allow camera access in your browser, or choose photos from your gallery.'
            : 'Could not start the camera. You can still choose photos from your gallery.')
        }
      }
    }

    start()
    return () => {
      cancelled = true
      localStream?.getTracks().forEach(track => track.stop())
      if (streamRef.current === localStream) streamRef.current = null
      if (video) video.srcObject = null
    }
  }, [facingMode])

  // Gallery photos wait in a queue and are previewed one at a time. A gallery
  // retake holds the queue until its replacement arrives, so page order stays.
  useEffect(() => {
    if (preview || arriving || galleryRun || !queue.length) return
    const [next, ...rest] = queue
    setQueue(rest)
    setPreview(next)
    const index = students.findIndex(item => item.id === next.studentId)
    if (index >= 0 && index !== studentIndex) onStudentChange(index)
  }, [preview, arriving, galleryRun, queue, students, studentIndex, onStudentChange])

  // After Tick, the photo shrinks into its square at the top, then the square
  // gets its tick badge.
  useLayoutEffect(() => {
    if (!arriving) return undefined
    const photoId = arriving
    const from = flyFrom.current
    flyFrom.current = null
    let cancelled = false
    const land = () => {
      if (cancelled) return
      setArriving(null)
      setJustTicked(photoId)
    }
    const slot = rootRef.current?.querySelector(`[data-slot="${photoId}"]`)
    if (!from || !slot || !fxRef.current || prefersReducedMotion() || typeof slot.animate !== 'function') {
      land()
      return () => { cancelled = true }
    }
    slot.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const root = rootRef.current.getBoundingClientRect()
    const to = slot.getBoundingClientRect()
    const img = document.createElement('img')
    img.src = from.src
    img.alt = ''
    img.className = 'mobile-camera-fly'
    const start = { left: `${from.left - root.left}px`, top: `${from.top - root.top}px`, width: `${from.width}px`, height: `${from.height}px`, borderRadius: '2px' }
    const end = { left: `${to.left - root.left}px`, top: `${to.top - root.top}px`, width: `${to.width}px`, height: `${to.height}px`, borderRadius: '10px' }
    Object.assign(img.style, start)
    fxRef.current.appendChild(img)
    const animation = img.animate([start, end], { duration: 460, easing: 'cubic-bezier(.22,.8,.24,1)', fill: 'forwards' })
    animation.finished.catch(() => {}).then(() => {
      img.remove()
      land()
    })
    return () => {
      cancelled = true
      animation.cancel()
      img.remove()
    }
  }, [arriving])

  useEffect(() => {
    if (!justTicked) return undefined
    const timer = window.setTimeout(() => setJustTicked(null), 450)
    return () => window.clearTimeout(timer)
  }, [justTicked])

  useEffect(() => {
    if (!notice) return undefined
    const timer = window.setTimeout(() => setNotice(''), 3800)
    return () => window.clearTimeout(timer)
  }, [notice])

  // The picker's cancel event, with a focus fallback for browsers without it.
  useEffect(() => {
    const input = galleryInputRef.current
    if (!input) return undefined
    const onCancel = () => setRun(null)
    input.addEventListener('cancel', onCancel)
    return () => input.removeEventListener('cancel', onCancel)
  }, [])

  useEffect(() => {
    if (!galleryRun) return undefined
    let timer
    const onFocus = () => {
      timer = window.setTimeout(() => {
        if (!galleryPicked.current && galleryRunRef.current === galleryRun) setRun(null)
      }, 4000)
    }
    window.addEventListener('focus', onFocus, { once: true })
    return () => {
      window.removeEventListener('focus', onFocus)
      window.clearTimeout(timer)
    }
  }, [galleryRun])

  const flash = () => {
    if (!fxRef.current || prefersReducedMotion()) return
    const layer = document.createElement('div')
    layer.className = 'mobile-camera-flash'
    fxRef.current.appendChild(layer)
    if (typeof layer.animate !== 'function') { layer.remove(); return }
    layer.animate([{ opacity: 0.8 }, { opacity: 0 }], { duration: 220, easing: 'ease-out' })
      .finished.catch(() => {}).then(() => layer.remove())
  }

  const requestExit = () => {
    if (busy) return
    if (totalChanges > 0) {
      setPanel('confirmExit')
      return
    }
    onClose()
  }

  const closeExistingPreview = () => setPreview(null)

  useEffect(() => {
    const onKeyDown = event => {
      if (event.key !== 'Escape') return
      if (panel) setPanel(null)
      else if (preview?.kind === 'existing') {
        if (preview.confirmDelete) setPreview({ ...preview, confirmDelete: false })
        else setPreview(null)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [panel, preview])

  const changeStudent = index => {
    if (busy || preview) return
    onStudentChange((index + students.length) % students.length)
    setPanel(null)
    setRedo(null)
    setCaptureError('')
  }

  const retryTray = () => {
    setTrays(previous => {
      const next = { ...previous }
      delete next[studentId]
      return next
    })
  }

  const takePhoto = async () => {
    if (!student || !cameraReady || capturing || opening || busy || preview || !editable || full) return
    setCapturing(true)
    setCaptureError('')
    flash()
    try {
      const blob = await capturePhoto(videoRef.current, streamRef.current)
      const extension = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'jpg'
      const file = new File([blob], `student-${student.id}-${Date.now()}.${extension}`, {
        type: blob.type || 'image/jpeg',
      })
      const previews = await photoPreviews(file)
      setPreview({
        kind: 'new',
        origin: 'camera',
        studentId: student.id,
        replaceId: redoIndex >= 0 ? redo.photoId : null,
        photo: { id: nextPhotoId(), state: 'ticked', replaced: null, source: { type: 'file', file }, ...previews },
      })
    } catch (error) {
      setCaptureError(error.message || 'Could not take a photo. Try again.')
    } finally {
      setCapturing(false)
    }
  }

  const openGallery = (options = {}) => {
    if (busy || !editable || !student) return
    const replaceId = 'replaceId' in options ? options.replaceId : (redoIndex >= 0 ? redo.photoId : null)
    const room = replaceId != null ? 1 : MAX_CAMERA_PAGES - photoCount - queuedForStudent
    const limit = options.single ? Math.min(1, room) : room
    if (limit <= 0) {
      setNotice(`${student.student_name} already has ${MAX_CAMERA_PAGES} photos. Tap one to redo or delete it.`)
      return
    }
    const input = galleryInputRef.current
    if (!input) return
    setPanel(null)
    setCaptureError('')
    galleryPicked.current = false
    setRun({ limit, replaceId, front: Boolean(options.front), studentId: student.id })
    // Browsers cannot cap how many photos the picker returns; validate the
    // selection when it comes back.
    input.multiple = limit > 1
    input.value = ''
    input.click()
  }

  const handleGalleryFiles = async event => {
    galleryPicked.current = true
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    const run = galleryRunRef.current ?? lastGalleryRun.current
    if (!run) return
    if (!files.length) {
      setRun(null)
      return
    }
    const name = students.find(item => item.id === run.studentId)?.student_name ?? 'this student'
    if (files.length > run.limit) {
      setCaptureError(run.limit === 1
        ? `Only one more photo fits for ${name}. Choose one photo.`
        : `Only ${run.limit} more photos fit for ${name}. Choose fewer photos.`)
      setRun(null)
      return
    }
    setOpening(true)
    const items = []
    let failed = 0
    for (const file of files) {
      try {
        const previews = await photoPreviews(file)
        items.push({
          kind: 'new',
          origin: 'gallery',
          studentId: run.studentId,
          replaceId: run.replaceId,
          photo: { id: nextPhotoId(), state: 'ticked', replaced: null, source: { type: 'file', file }, ...previews },
        })
      } catch {
        failed++
      }
    }
    items.forEach((item, index) => { item.queuePosition = index + 1; item.queueTotal = items.length })
    setOpening(false)
    if (failed) setCaptureError(`Couldn’t open ${plural(failed, 'photo', 'photos')}. Choose JPEG or PNG photos.`)
    setQueue(previous => run.front ? [...items, ...previous] : [...previous, ...items])
    setRun(null)
  }

  const tickPreview = () => {
    if (preview?.kind !== 'new') return
    const { studentId: id, replaceId, photo } = preview
    const rect = previewImageRef.current ? containedRect(previewImageRef.current) : null
    flyFrom.current = rect && photo.preview ? { ...rect, src: photo.preview } : null
    updateTray(id, current => {
      const photos = [...current.photos]
      const index = replaceId != null ? photos.findIndex(item => item.id === replaceId) : -1
      if (index >= 0) {
        const old = photos[index]
        // Remember the saved photo this replaces, so deleting the replacement
        // later counts as deleting saved work.
        photos[index] = { ...photo, state: 'ticked', replaced: old.state === 'saved' ? old : old.replaced }
      } else {
        photos.push({ ...photo, state: 'ticked' })
      }
      return { ...current, photos }
    })
    if (replaceId != null) setRedo(null)
    setPreview(null)
    setArriving(photo.id)
  }

  const cancelPreview = () => {
    if (preview?.kind !== 'new') return
    if (preview.replaceId != null) {
      const index = tray?.photos.findIndex(item => item.id === preview.replaceId) ?? -1
      setRedo(null)
      if (index >= 0) setNotice(`Kept the original photo ${index + 1}.`)
    }
    setPreview(null)
  }

  const retakePreview = () => {
    if (preview?.kind !== 'new') return
    const { origin, replaceId } = preview
    setPreview(null)
    if (origin === 'gallery') openGallery({ single: true, replaceId, front: true })
  }

  const openExisting = photo => {
    if (busy) return
    setPanel(null)
    setPreview({ kind: 'existing', studentId, photoId: photo.id, confirmDelete: false })
  }

  const startRedo = () => {
    if (preview?.kind !== 'existing') return
    setRedo({ studentId: preview.studentId, photoId: preview.photoId })
    setPreview(null)
  }

  const deletePhoto = () => {
    if (preview?.kind !== 'existing') return
    const current = trays[preview.studentId]
    const index = current?.photos.findIndex(item => item.id === preview.photoId) ?? -1
    const photo = current?.photos[index]
    if (!photo) return
    const coversSavedWork = photo.state === 'saved' || Boolean(photo.replaced)
    if (coversSavedWork && !preview.confirmDelete) {
      setPreview({ ...preview, confirmDelete: true })
      return
    }
    updateTray(preview.studentId, state => ({
      ...state,
      photos: state.photos.filter(item => item.id !== photo.id),
      removed: photo.state === 'saved' ? [...state.removed, photo]
        : photo.replaced ? [...state.removed, photo.replaced]
        : state.removed,
    }))
    if (redo?.photoId === photo.id) setRedo(null)
    setPreview(null)
    setNotice(coversSavedWork
      ? `Photo ${index + 1} will be deleted when you tap Submit.`
      : `Deleted photo ${index + 1}.`)
  }

  const submit = async () => {
    if (busy || totalChanges === 0) return
    const changed = students.filter(item => changesIn(trays[item.id]) > 0)
    setSaving(true)
    setSubmitError('')
    setCaptureError('')
    setPanel(null)
    setRedo(null)
    let savedCount = 0
    for (const item of changed) {
      try {
        await onSaveStudent(item.id, trays[item.id].photos.map(photo => photo.source))
        savedCount++
        updateTray(item.id, state => ({
          ...state,
          removed: [],
          photos: state.photos.map(photo => ({ ...photo, state: 'saved', replaced: null })),
        }))
      } catch (error) {
        setSaving(false)
        setSubmitError(`${savedCount ? `Saved ${plural(savedCount, 'student', 'students')}. ` : ''}Couldn’t save ${item.student_name}’s photos: ${error.message || 'please try again'}. Your photos and ticks are still here. Tap Submit to try again.`)
        return
      }
    }
    setSaving(false)
    onClose()
  }

  const studentListStatus = item => {
    const itemTray = trays[item.id]
    const state = markStates[item.id]
    if (LOCKED_STATUSES.has(state?.status)) return 'Submitted for marking'
    if (itemTray?.status === 'ready') return trayStatus(itemTray)
    if (state?.status === 'uploaded') return `${state.pageCount ?? 1} saved`
    if (state?.status === 'uploadError' || state?.status === 'failed') return 'Needs attention'
    return ''
  }

  let statusText = ''
  if (locked) statusText = 'Submitted for marking. These photos can’t be changed.'
  else if (opening) statusText = 'Opening photos…'
  else if (editable && full) statusText = `${plural(photoCount, 'photo', 'photos')} · tap one to redo or delete it`
  else if (tray?.status === 'ready') statusText = trayStatus(tray)

  const error = submitError || captureError
  const submitLabel = saving ? 'Saving photos'
    : totalChanges ? `Submit ${changeSummary(totalTicked, totalRemoved)}`
    : 'Submit, available after you tick or delete a photo'

  let trayView = null
  if (tray?.status === 'loading') {
    trayView = <p className="mobile-camera-tray-note" role="status">Loading saved photos…</p>
  } else if (tray?.status === 'error') {
    trayView = (
      <div className="mobile-camera-tray-note" role="alert">
        <span>Couldn’t load saved photos.</span>
        <button type="button" onClick={retryTray} disabled={busy}>Try again</button>
      </div>
    )
  } else if (photoCount) {
    trayView = (
      <div className="mobile-camera-tray">
        <ul className="mobile-camera-squares" aria-label={`Photos for ${student.student_name}`}>
          {tray.photos.map((photo, index) => {
            const classes = ['mobile-camera-square', photo.state === 'saved' ? 'is-saved' : 'is-ticked']
            if (arriving === photo.id) classes.push('is-arriving')
            if (justTicked === photo.id) classes.push('is-just-ticked')
            if (redoIndex === index) classes.push('is-redo')
            return (
              <li key={photo.id}>
                <button
                  type="button"
                  className={classes.join(' ')}
                  data-slot={photo.id}
                  onClick={() => openExisting(photo)}
                  disabled={busy}
                  aria-label={`Photo ${index + 1}, ${photo.state === 'saved' ? 'saved' : 'ticked, not saved yet'}`}
                >
                  {photo.thumb ? <img src={photo.thumb} alt="" /> : <span className="mobile-camera-square-page">Page</span>}
                  <span className="mobile-camera-square-number" aria-hidden="true">{index + 1}</span>
                  <span className="mobile-camera-square-badge" aria-hidden="true"><Icon name="tick" /></span>
                </button>
              </li>
            )
          })}
        </ul>
        <span className="mobile-camera-tray-count">{photoCount <= MAX_CAMERA_PAGES ? `${photoCount}/${MAX_CAMERA_PAGES}` : plural(photoCount, 'page', 'pages')}</span>
      </div>
    )
  }

  let previewView = null
  if (preview) {
    const previewStudent = students.find(item => item.id === preview.studentId)
    const previewTray = trays[preview.studentId]
    const name = previewStudent?.student_name ?? 'Student'
    if (preview.kind === 'new') {
      const replaceIndex = preview.replaceId != null
        ? previewTray?.photos.findIndex(item => item.id === preview.replaceId) ?? -1
        : -1
      const where = replaceIndex >= 0
        ? `Replacing photo ${replaceIndex + 1}`
        : `New photo · ${(previewTray?.photos.length ?? 0) + 1} of ${MAX_CAMERA_PAGES}`
      const from = preview.origin === 'gallery'
        ? (preview.queueTotal > 1 ? ` · ${preview.queuePosition} of ${preview.queueTotal} from gallery` : ' · from gallery')
        : ''
      previewView = (
        <div className="mobile-camera-review" role="dialog" aria-modal="true" aria-label="Review new photo">
          <div className="mobile-camera-review-head">
            <strong>{name}</strong>
            <small>{where}{from}</small>
          </div>
          <div className="mobile-camera-review-stage">
            <img ref={previewImageRef} src={preview.photo.preview} alt={`New photo for ${name}`} />
          </div>
          <div className="mobile-camera-review-actions">
            <p className="mobile-camera-review-hint">Tick keeps this photo in the camera. Submit saves it.</p>
            <div className="mobile-camera-review-buttons">
              <button type="button" onClick={retakePreview}><Icon name="redo" />Retake</button>
              <button type="button" className="is-primary" onClick={tickPreview} autoFocus><Icon name="tick" />Tick</button>
              <button type="button" onClick={cancelPreview}><Icon name="close" />Cancel</button>
            </div>
          </div>
        </div>
      )
    } else {
      const index = previewTray?.photos.findIndex(item => item.id === preview.photoId) ?? -1
      const photo = previewTray?.photos[index]
      if (photo) {
        const saved = photo.state === 'saved'
        const canEdit = !LOCKED_STATUSES.has(markStates[preview.studentId]?.status)
        const hint = !canEdit ? 'This work has been submitted for marking.'
          : saved ? 'Saved by an earlier Submit. Redo and Delete only take effect when you tap Submit.'
          : photo.replaced ? 'Ticked during this visit. It replaces a saved photo. Submit saves it.'
          : 'Ticked during this visit. Submit saves it.'
        previewView = (
          <div className="mobile-camera-review" role="dialog" aria-modal="true" aria-label={`Photo ${index + 1} for ${name}`}>
            <div className="mobile-camera-review-head">
              <strong>{name}</strong>
              <small>Photo {index + 1} of {previewTray.photos.length}</small>
              <span className={`mobile-camera-review-chip ${saved ? 'is-saved' : 'is-ticked'}`}>
                <Icon name="tick" />{saved ? 'Saved' : 'Ticked · not saved yet'}
              </span>
            </div>
            <div className="mobile-camera-review-stage">
              {photo.preview
                ? <img src={photo.preview} alt={`Photo ${index + 1} for ${name}`} />
                : <p className="mobile-camera-review-placeholder">This page can’t be shown here. It is still saved.</p>}
            </div>
            <div className="mobile-camera-review-actions">
              {preview.confirmDelete ? (
                <>
                  <div className="mobile-camera-review-confirm" role="alertdialog" aria-labelledby="mobile-camera-delete-title" aria-describedby="mobile-camera-delete-text">
                    <strong id="mobile-camera-delete-title">Delete photo {index + 1}?</strong>
                    <p id="mobile-camera-delete-text">
                      {saved ? 'This photo was saved by an earlier Submit.' : 'This photo replaces one saved by an earlier Submit.'}
                      {' '}It is removed from {name}’s saved work when you tap Submit. Until then, × Exit can bring it back.
                    </p>
                  </div>
                  <div className="mobile-camera-review-buttons is-pair">
                    <button type="button" onClick={() => setPreview({ ...preview, confirmDelete: false })} autoFocus>Keep photo</button>
                    <button type="button" className="is-danger-solid" onClick={deletePhoto}><Icon name="trash" />Delete photo</button>
                  </div>
                </>
              ) : (
                <>
                  <p className="mobile-camera-review-hint">{hint}</p>
                  {canEdit ? (
                    <div className="mobile-camera-review-buttons">
                      <button type="button" onClick={closeExistingPreview} autoFocus><Icon name="close" />Cancel</button>
                      <button type="button" onClick={startRedo}><Icon name="redo" />Redo</button>
                      <button type="button" className="is-danger" onClick={deletePhoto}><Icon name="trash" />Delete</button>
                    </div>
                  ) : (
                    <div className="mobile-camera-review-buttons is-single">
                      <button type="button" onClick={closeExistingPreview} autoFocus><Icon name="close" />Close</button>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )
      }
    }
  }

  const changedStudentCount = students.filter(item => changesIn(trays[item.id]) > 0).length

  // The page renders inside .route-transition-target, whose
  // view-transition-name makes it a stacking context below the sticky header,
  // so the header covered the camera's top bar (× Exit and Submit). Rendering
  // into #root puts the camera in the same stacking context as the header and
  // the inactivity modal; its z-index in index.css sits between the two.
  const portalTarget = document.getElementById('root') ?? document.body

  return createPortal(
    <div ref={rootRef} className="mobile-camera" role="dialog" aria-modal="true" aria-label="Photograph student work">
      <video ref={videoRef} className="mobile-camera-video" autoPlay playsInline muted aria-hidden="true" />
      {!cameraReady && (
        <div className="mobile-camera-placeholder" role="status">
          {cameraError || 'Starting camera…'}
        </div>
      )}

      <div className="mobile-camera-guide" aria-hidden="true"><span>Keep the page inside the frame</span></div>

      <div className="mobile-camera-top">
        <div className="mobile-camera-bar">
          <button ref={exitButtonRef} type="button" className="mobile-camera-top-button" onClick={requestExit} disabled={busy} aria-label="Exit camera" title="Exit camera"><Icon name="close" /></button>
          <span className="mobile-camera-title">{saving ? 'Saving photos…' : className || 'Student work'}</span>
          <button type="button" className="mobile-camera-submit" onClick={submit} disabled={busy || totalChanges === 0} aria-label={submitLabel}>
            {saving
              ? <><span className="mobile-camera-spinner" aria-hidden="true" />Saving…</>
              : <>Submit{totalChanges > 0 && <span className="mobile-camera-submit-count" aria-hidden="true">{totalChanges}</span>}</>}
          </button>
        </div>
        {trayView}
        {redoIndex >= 0 && (
          <div className="mobile-camera-banner" role="status">
            <Icon name="redo" />
            <span>Replacing photo {redoIndex + 1}. Take a new photo or choose one.</span>
            <button type="button" onClick={() => setRedo(null)} disabled={busy}>Keep original</button>
          </div>
        )}
      </div>

      <div className="mobile-camera-bottom">
        {error && <p className="mobile-camera-error" role="alert">{error}</p>}
        <div className="mobile-camera-actions">
          <button type="button" className="mobile-camera-top-button" onClick={() => openGallery()} disabled={busy || !editable || full || opening} aria-label="Choose photos from your gallery" title="Gallery"><Icon name="gallery" /></button>
          <span className="mobile-camera-status" aria-live="polite">{statusText}</span>
          <button type="button" className="mobile-camera-top-button" onClick={() => setFacingMode(mode => mode === 'environment' ? 'user' : 'environment')} disabled={busy} aria-label="Switch camera" title="Switch camera"><Icon name="flip" /></button>
        </div>

        <div className="mobile-camera-controls">
          <div className="mobile-camera-student-control">
            <span className="mobile-camera-control-label">STUDENT</span>
            <div className="mobile-camera-student-row">
              <button type="button" aria-label="Previous student" onClick={() => changeStudent(studentIndex - 1)} disabled={students.length < 2 || busy}>‹</button>
              <button
                type="button"
                className="mobile-camera-student-current"
                onClick={() => {
                  if (swiped.current) { swiped.current = false; return }
                  setPanel(open => open === 'students' ? null : 'students')
                }}
                onTouchStart={event => { swipeStart.current = event.touches[0].clientX }}
                onTouchEnd={event => {
                  if (swipeStart.current === null) return
                  const distance = event.changedTouches[0].clientX - swipeStart.current
                  swipeStart.current = null
                  if (Math.abs(distance) > 35 && students.length > 1 && !busy) {
                    swiped.current = true
                    changeStudent(studentIndex + (distance < 0 ? 1 : -1))
                  }
                }}
                aria-expanded={panel === 'students'}
                disabled={busy}
              >
                <strong>{student?.student_name || 'Loading…'}</strong>
                <small>{students.length ? `${studentIndex + 1} / ${students.length}` : '—'}</small>
              </button>
              <button type="button" aria-label="Next student" onClick={() => changeStudent(studentIndex + 1)} disabled={students.length < 2 || busy}>›</button>
            </div>
            {panel === 'students' && (
              <div className="mobile-camera-student-list" role="listbox" aria-label="Choose student">
                {students.map((item, index) => {
                  const status = studentListStatus(item)
                  return (
                    <button key={item.id} type="button" role="option" aria-selected={index === studentIndex} onClick={() => changeStudent(index)} disabled={busy}>
                      <span>{item.student_name}</span>
                      {status && <small>{status}</small>}
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          <button type="button" className="mobile-camera-shutter" onClick={takePhoto} disabled={!cameraReady || capturing || opening || !student || busy || !editable || full} aria-label="Take photo"><span /></button>

          <div className="mobile-camera-question-control">
            <span className="mobile-camera-control-label">QUESTION</span>
            <button type="button" className="mobile-camera-question-current" onClick={() => setPanel(open => open === 'question' ? null : 'question')} aria-expanded={panel === 'question'}>
              <strong>{questionLabel(currentQuestion?.number)}</strong>
              <small>{currentQuestion?.marks != null ? `${currentQuestion.marks} marks` : 'View question'}</small>
            </button>
            {panel === 'question' && (
              <div className="mobile-camera-question-panel">
                <strong>{questionLabel(currentQuestion?.number)}</strong>
                <p>{currentQuestion?.text || 'The selected question wording is unavailable for this session.'}</p>
                {questions.length > 1 && onQuestionChange && questions.map(question => (
                  <button key={question.id} type="button" onClick={() => onQuestionChange(question.id)} aria-current={question.id === selectedQuestionId}>
                    {questionLabel(question.number)}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {notice && <div className="mobile-camera-notice" role="status">{notice}</div>}

      {panel === 'confirmExit' && (
        <>
          <div className="mobile-camera-scrim" />
          <div className="mobile-camera-confirm" role="alertdialog" aria-modal="true" aria-labelledby="mobile-camera-exit-title" aria-describedby="mobile-camera-exit-text">
            <h2 id="mobile-camera-exit-title">Discard unsaved changes?</h2>
            <p id="mobile-camera-exit-text">
              You have {changeSummary(totalTicked, totalRemoved)} for {plural(changedStudentCount, 'student', 'students')} that you haven’t submitted. Discarding them keeps your saved work as it was.
            </p>
            <div className="mobile-camera-confirm-buttons">
              <button type="button" onClick={() => setPanel(null)} autoFocus>Keep editing</button>
              <button type="button" className="is-danger" onClick={onClose}>Discard and exit</button>
            </div>
          </div>
        </>
      )}

      {previewView}

      <div ref={fxRef} className="mobile-camera-fx" aria-hidden="true" />
      <input ref={galleryInputRef} type="file" accept="image/*" multiple style={{ display: 'none' }} onChange={handleGalleryFiles} />
    </div>,
    portalTarget,
  )
}
