import { PDFDocument } from 'pdf-lib'
import sharp from 'sharp'
import { cleanStudentOcr } from '../security/ocrText.js'

export const OCR_PAGES_PER_REQUEST = 6

// Entries stay in claim order. Each output page has a stable job/page key,
// including pages copied from a multi-page student PDF.
export async function buildOcrPdfChunks(entries) {
    const chunks = []
    let combined = await PDFDocument.create()
    let pages = []

    async function flush() {
        if (!pages.length) return
        chunks.push({ buffer: Buffer.from(await combined.save()), pages })
        combined = await PDFDocument.create()
        pages = []
    }

    for (const { job, file, pageIndexes } of entries) {
        if (pageIndexes?.length === 0) continue
        if (file.mimetype === 'application/pdf') {
            const source = await PDFDocument.load(file.buffer)
            if (source.getPageCount() !== file.pageCount) {
                throw new Error(`Validated PDF page count changed for job ${job.jobId}`)
            }
            const indexes = pageIndexes ?? Array.from({ length: file.pageCount }, (_, index) => index)
            for (const index of indexes) {
                if (!Number.isSafeInteger(index) || index < 0 || index >= file.pageCount) {
                    throw new Error(`Invalid OCR page index for job ${job.jobId}`)
                }
                if (pages.length === OCR_PAGES_PER_REQUEST) await flush()
                const [page] = await combined.copyPages(source, [index])
                combined.addPage(page)
                pages.push({ jobId: job.jobId, pageIndex: index,
                    key: `${job.jobId}:page:${index}`, sourceName: file.sourceName })
            }
        } else {
            if (pageIndexes && (pageIndexes.length !== 1 || pageIndexes[0] !== 0)) {
                throw new Error(`Invalid OCR image index for job ${job.jobId}`)
            }
            if (pages.length === OCR_PAGES_PER_REQUEST) await flush()
            const { width } = await sharp(file.buffer).metadata()
            const imageBytes = await sharp(file.buffer)
                .resize({ width: Math.max(1, Math.round(width * 2 / 3)) })
                .jpeg({ quality: 50 }).toBuffer()
            const image = await combined.embedJpg(imageBytes)
            const page = combined.addPage([image.width, image.height])
            page.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height })
            pages.push({ jobId: job.jobId, pageIndex: 0,
                key: `${job.jobId}:page:0`, sourceName: file.sourceName })
        }
    }
    await flush()
    return chunks
}

export function mapOcrPagesToJobs(entries, textByPage) {
    const textByJob = new Map()
    const emptyByJob = new Set()
    for (const { job, file } of entries) {
        const texts = Array.from({ length: file.pageCount }, (_, index) =>
            textByPage.get(`${job.jobId}:page:${index}`)).filter(Boolean)
        if (texts.length) textByJob.set(job.jobId, texts.join('\n\n'))
        else emptyByJob.add(job.jobId)
    }
    return { textByJob, emptyByJob }
}

export function pageResultsForChunk(chunk, response) {
    const failedPages = response?.failed_pages ?? []
    if (response?.page_count !== chunk.pages.length ||
        !Array.isArray(response.students) ||
        !Array.isArray(response.empty_slot_keys) ||
        !Array.isArray(failedPages)) {
        throw new Error('Batch OCR did not account for every PDF page')
    }
    const byKey = new Map()
    const expected = new Set(chunk.pages.map(page => page.key))
    for (const row of response.students) {
        if (typeof row?.slot_key !== 'string' ||
            typeof row.handwritten_work !== 'string' ||
            !row.handwritten_work.trim() || !expected.has(row.slot_key) ||
            byKey.has(row.slot_key)) throw new Error('Batch OCR returned an invalid page mapping')
        byKey.set(row.slot_key, { text: row.handwritten_work })
    }
    for (const key of response.empty_slot_keys) {
        if (typeof key !== 'string' || !expected.has(key) || byKey.has(key)) {
            throw new Error('Batch OCR returned an invalid empty page mapping')
        }
        byKey.set(key, { error: 'Empty OCR text' })
    }
    for (const row of failedPages) {
        if (typeof row?.slot_key !== 'string' || !expected.has(row.slot_key) || byKey.has(row.slot_key)) {
            throw new Error('Batch OCR returned an invalid failed page mapping')
        }
        byKey.set(row.slot_key, { error: String(row.error || 'OCR page failed').slice(0, 500) })
    }
    if (byKey.size !== chunk.pages.length) throw new Error('Batch OCR omitted a PDF page')
    return chunk.pages.map(page => {
        const result = byKey.get(page.key)
        const text = result.text ? cleanStudentOcr(result.text) : null
        return { ...page, text, error: text ? null : result.error || 'Empty OCR text' }
    })
}
