const MAX_BYTES = 5 * 1024 * 1024
const PHOTO_PDF_TARGET_BYTES = 4.5 * 1024 * 1024

async function loadImage(file) {
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    return { image, url }
  } catch (err) {
    URL.revokeObjectURL(url)
    throw err
  }
}

export async function prepareStudentUpload(files) {
  const { PDFDocument } = await import('pdf-lib')
  if (files.length < 1 || files.length > 5) {
    throw new Error('Choose up to 5 photos or one PDF.')
  }
  if (files.length === 1 && (files[0].type === 'application/pdf' || /\.pdf$/i.test(files[0].name))) {
    if (files[0].size > MAX_BYTES) throw new Error('The PDF must be 5 MB or smaller.')
    let pageCount
    try {
      pageCount = (await PDFDocument.load(await files[0].arrayBuffer())).getPageCount()
    } catch {
      throw new Error('This PDF could not be opened.')
    }
    if (pageCount < 1 || pageCount > 5) throw new Error('The PDF must contain 1 to 5 pages.')
    return { file: new File([files[0]], 'student-work.pdf', { type: 'application/pdf' }), pageCount }
  }
  if (files.some(file => !file.type.startsWith('image/') &&
    !/\.(heic|heif|jpe?g|png|webp)$/i.test(file.name))) {
    throw new Error('Choose photos together, or upload one PDF.')
  }

  const loaded = []
  try {
    for (const file of files) loaded.push(await loadImage(file))
    for (const { maxEdge, quality } of [
      { maxEdge: 1600, quality: 0.72 },
      { maxEdge: 1200, quality: 0.58 },
      { maxEdge: 900, quality: 0.46 },
    ]) {
      const pdf = await PDFDocument.create()
      for (const [index, { image }] of loaded.entries()) {
        const scale = Math.min(1, maxEdge / Math.max(image.naturalWidth, image.naturalHeight))
        const width = Math.max(1, Math.round(image.naturalWidth * scale))
        const height = Math.max(1, Math.round(image.naturalHeight * scale))
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        canvas.getContext('2d').drawImage(image, 0, 0, width, height)
        const jpeg = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
        if (!jpeg) throw new Error(`Could not read ${files[index].name}.`)
        const embedded = await pdf.embedJpg(await jpeg.arrayBuffer())
        const page = pdf.addPage([embedded.width, embedded.height])
        page.drawImage(embedded, { x: 0, y: 0, width: embedded.width, height: embedded.height })
      }
      const bytes = await pdf.save()
      if (bytes.length <= PHOTO_PDF_TARGET_BYTES) {
        return { file: new File([bytes], 'student-work.pdf', { type: 'application/pdf' }), pageCount: files.length }
      }
    }
  } finally {
    for (const { url } of loaded) URL.revokeObjectURL(url)
  }
  throw new Error('These photos are too large together. Try fewer pages or smaller photos.')
}

// ---------- Phone camera ----------
// The camera keeps every page as its own square. A page saved by an earlier
// Submit is a reference into that saved PDF ({ type: 'page', bytes,
// pageIndex }) and is copied across unchanged when the PDF is rebuilt. A new
// photo is an image file ({ type: 'file', file }).

const CAMERA_QUALITY_STEPS = [
  { maxEdge: 1600, quality: 0.72 },
  { maxEdge: 1200, quality: 0.58 },
  { maxEdge: 900, quality: 0.46 },
]

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(reader.error || new Error('Could not read this photo.'))
    reader.readAsDataURL(blob)
  })
}

// createImageBitmap decodes directly from a Blob. The data: fallback covers
// browsers without createImageBitmap support for Blobs.
async function decodeImage(blob) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob)
      return { image: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() }
    } catch {
      // Fall back to an <img> below.
    }
  }
  const image = new Image()
  image.src = await blobToDataUrl(blob)
  await image.decode()
  return { image, width: image.naturalWidth, height: image.naturalHeight, close: () => {} }
}

async function drawJpeg(decoded, maxEdge, quality) {
  const scale = Math.min(1, maxEdge / Math.max(decoded.width, decoded.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(decoded.width * scale))
  canvas.height = Math.max(1, Math.round(decoded.height * scale))
  canvas.getContext('2d').drawImage(decoded.image, 0, 0, canvas.width, canvas.height)
  const jpeg = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
  if (!jpeg) throw new Error('Could not read this photo.')
  return jpeg
}

// A full-screen preview and a small square thumbnail, both as data: URLs.
export async function photoPreviews(blob) {
  const decoded = await decodeImage(blob)
  try {
    const preview = await blobToDataUrl(await drawJpeg(decoded, 1600, 0.85))
    const thumb = await blobToDataUrl(await drawJpeg(decoded, 240, 0.7))
    return { preview, thumb }
  } finally {
    decoded.close()
  }
}

// Photo PDFs made by this app hold one JPEG per page. Returns the largest
// JPEG drawn on the page, or null for pages that are not a single photo
// (those still keep their place; they just show without a thumbnail).
function largestJpegOnPage(page, context, { PDFName, PDFDict, PDFRawStream, PDFArray }) {
  const xObjects = page.node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict)
  if (!xObjects) return null
  let best = null
  for (const [, ref] of xObjects.entries()) {
    const object = context.lookup(ref)
    if (!(object instanceof PDFRawStream)) continue
    if (object.dict.lookup(PDFName.of('Subtype')) !== PDFName.of('Image')) continue
    const filter = object.dict.lookup(PDFName.of('Filter'))
    const filters = filter instanceof PDFArray ? filter.asArray() : [filter]
    if (filters.length !== 1 || filters[0] !== PDFName.of('DCTDecode')) continue
    if (!best || object.contents.length > best.length) best = object.contents
  }
  return best
}

// Splits a student's saved work back into camera pages:
// [{ source, preview, thumb }] in page order.
export async function readSavedWork(blob) {
  if (blob.type.startsWith('image/')) {
    const file = new File([blob], 'saved-work', { type: blob.type })
    return [{ source: { type: 'file', file }, ...(await photoPreviews(file)) }]
  }
  const pdfLib = await import('pdf-lib')
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let pdf
  try {
    pdf = await pdfLib.PDFDocument.load(bytes)
  } catch {
    throw new Error('This saved work could not be opened.')
  }
  const pages = []
  for (const [pageIndex, page] of pdf.getPages().entries()) {
    let previews = { preview: null, thumb: null }
    const jpeg = largestJpegOnPage(page, pdf.context, pdfLib)
    if (jpeg) {
      try {
        previews = await photoPreviews(new Blob([jpeg], { type: 'image/jpeg' }))
      } catch {
        // Keep the page without a thumbnail.
      }
    }
    pages.push({ source: { type: 'page', bytes, pageIndex }, ...previews })
  }
  return pages
}

// The desktop + control adds exactly one page to an existing student's PDF.
export async function sourceForAddedPage(file) {
  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
    if (file.size > MAX_BYTES) throw new Error('The PDF must be 5 MB or smaller.')
    const bytes = new Uint8Array(await file.arrayBuffer())
    let pdf
    try {
      const { PDFDocument } = await import('pdf-lib')
      pdf = await PDFDocument.load(bytes)
    } catch {
      throw new Error('This PDF could not be opened.')
    }
    if (pdf.getPageCount() !== 1) throw new Error('Choose a PDF with exactly one page to add.')
    return { type: 'page', bytes, pageIndex: 0 }
  }
  if (!['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'].includes(file.type) &&
      !/\.(heic|heif|jpe?g|png|webp)$/i.test(file.name)) {
    throw new Error('Choose an image or a one-page PDF.')
  }
  return { type: 'file', file }
}

// Builds one student's PDF from the camera's pages, in order. Saved pages
// are copied unchanged; new photos are compressed until the PDF fits.
// Photos are decoded one at a time so a phone never holds several
// full-resolution images in memory at once.
export async function prepareCameraUpload(sources) {
  if (sources.length < 1 || sources.length > 5) throw new Error('A student can have 1 to 5 pages.')
  const { PDFDocument } = await import('pdf-lib')
  const savedPdfs = new Map()
  for (const source of sources) {
    if (source.type === 'page' && !savedPdfs.has(source.bytes)) {
      try {
        savedPdfs.set(source.bytes, await PDFDocument.load(source.bytes))
      } catch {
        throw new Error('The saved pages could not be opened.')
      }
    }
  }
  for (const { maxEdge, quality } of CAMERA_QUALITY_STEPS) {
    const pdf = await PDFDocument.create()
    for (const source of sources) {
      if (source.type === 'page') {
        const [page] = await pdf.copyPages(savedPdfs.get(source.bytes), [source.pageIndex])
        pdf.addPage(page)
        continue
      }
      const decoded = await decodeImage(source.file)
      let jpeg
      try {
        jpeg = await drawJpeg(decoded, maxEdge, quality)
      } finally {
        decoded.close()
      }
      const embedded = await pdf.embedJpg(await jpeg.arrayBuffer())
      const page = pdf.addPage([embedded.width, embedded.height])
      page.drawImage(embedded, { x: 0, y: 0, width: embedded.width, height: embedded.height })
    }
    const bytes = await pdf.save()
    if (bytes.length <= PHOTO_PDF_TARGET_BYTES) {
      return { file: new File([bytes], 'student-work.pdf', { type: 'application/pdf' }), pageCount: sources.length }
    }
  }
  throw new Error('These photos are too large together. Try fewer pages or smaller photos.')
}
