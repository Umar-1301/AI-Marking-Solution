// Checks mark schemes uploaded directly to Blob storage, before the backend
// consumer sends them to OCR. Student files are validated by the marking
// worker before student OCR.
import { PDFDocument } from 'pdf-lib'
import { PDFDocument as CantooPDFDocument } from '@cantoo/pdf-lib'
import { fileTypeFromBuffer } from 'file-type'
import config from '../config/index.js'
import { validateFilename } from '../middleware/fileSecurity.js'
import { stripMetadata } from '../middleware/stripMetadata.js'

// The message is shown to the teacher, so it names the problem and nothing
// about the internals.
export class FileRejectedError extends Error {
    constructor(message) {
        super(message)
        this.name = 'FileRejectedError'
    }
}

const MAX_BYTES = config.MAX_FILE_SIZE_MB * 1024 * 1024
const PDF_READ_ERROR = 'This PDF could not be read. If it requires a password, upload an unlocked copy.'

// Student uploads arrive via Blob storage, so the browser's page count cannot
// be trusted when recording the upload receipt.
export async function checkStudentUploadPages({ buffer, mimeType, pageCount }) {
    const detected = await fileTypeFromBuffer(buffer)
    let actualCount = 1
    if (mimeType === 'application/pdf' || detected?.mime === 'application/pdf') {
        try {
            actualCount = (await PDFDocument.load(buffer)).getPageCount()
        } catch {
            throw new FileRejectedError('This student PDF could not be opened')
        }
    }
    if (actualCount < 1 || actualCount > 5) {
        throw new FileRejectedError('Student work must contain 1 to 5 pages')
    }
    if (pageCount !== actualCount) {
        throw new FileRejectedError('Student upload page count does not match the file')
    }
}

async function preparePdfForChecks(buffer) {
    let prepared = buffer
    try {
        // This probe decrypts only when the PDF accepts an empty user password.
        // For an ordinary PDF, keep the original bytes for the existing path.
        const candidate = await CantooPDFDocument.load(buffer, { password: '' })
        // Cantoo 2.11.1 clears isEncrypted after decryption. Its parser flag
        // tells us whether decryption actually happened; an unrelated PDF
        // must not enter the normalization path.
        if (candidate.context.isDecrypted === true) {
            prepared = Buffer.from(await candidate.save())
            if (prepared.length > MAX_BYTES) {
                throw new FileRejectedError(`File exceeds ${config.MAX_FILE_SIZE_MB} MB after processing`)
            }
        }
    } catch (err) {
        if (err instanceof FileRejectedError) throw err
        if (err?.message === 'NEEDS PASSWORD') {
            throw new FileRejectedError('This PDF requires a password. Please upload an unlocked copy.')
        }
        // Cantoo may fail on an unencrypted PDF that pdf-lib can read. Let
        // the original parser make the final decision on those bytes.
        prepared = buffer
    }

    try {
        const doc = await PDFDocument.load(prepared)
        return { buffer: prepared, pageCount: doc.getPageCount() }
    } catch {
        throw new FileRejectedError(PDF_READ_ERROR)
    }
}

// The checks that need no file contents: name, declared type and, when it is
// known, size. Used before anything is uploaded or downloaded.
export function checkDeclaredFile({ fileName, mimeType, size }) {
    const nameError = typeof fileName === 'string' && fileName
        ? validateFilename(fileName)
        : 'Filename is invalid'
    if (nameError) throw new FileRejectedError(nameError)

    if (typeof mimeType !== 'string' || !config.ALLOWED_MIME_TYPES.includes(mimeType)) {
        throw new FileRejectedError('Only PDF and image files are accepted')
    }

    if (size !== undefined && size !== null) {
        if (!Number.isFinite(size) || size <= 0) {
            throw new FileRejectedError('The file is empty')
        }
        if (size > MAX_BYTES) {
            throw new FileRejectedError(`Files must be under ${config.MAX_FILE_SIZE_MB} MB`)
        }
    }
}

// Checks the bytes against the declared type, then strips metadata.
// stripMetadata re-encodes images (applying the EXIF orientation, dropping
// GPS and camera details) and removes PDF metadata and JavaScript. Returns the
// cleaned bytes and their type: PNG and HEIC come back as JPEG.
export async function checkAndCleanFile({ fileName, mimeType, buffer }) {
    if (!Buffer.isBuffer(buffer)) throw new FileRejectedError('The file is empty')
    checkDeclaredFile({ fileName, mimeType, size: buffer.length })

    // Same rule as the worker (workers/security/validateFile.js): the content
    // must be an allowed type and must be the type it was declared as.
    const detected = await fileTypeFromBuffer(buffer)
    if (!detected || detected.mime !== mimeType) {
        throw new FileRejectedError('Only PDF and image files are accepted')
    }

    if (mimeType === 'application/pdf') {
        const prepared = await preparePdfForChecks(buffer)
        buffer = prepared.buffer
        const pageCount = prepared.pageCount
        if (pageCount < 1) {
            throw new FileRejectedError('PDF must contain at least one page')
        }
        if (pageCount > config.MAX_PDF_PAGES) {
            throw new FileRejectedError(`PDF has ${pageCount} pages — maximum allowed is ${config.MAX_PDF_PAGES}`)
        }
    }

    const file = { buffer, mimetype: mimeType }
    try {
        await stripMetadata(file)
    } catch {
        throw new FileRejectedError('This file could not be read. Please upload it again.')
    }

    if (file.buffer.length > MAX_BYTES) {
        throw new FileRejectedError(`File exceeds ${config.MAX_FILE_SIZE_MB} MB after processing`)
    }
    return { buffer: file.buffer, mimeType: file.mimetype }
}

// The extension that matches a cleaned file's type, for renaming PNG and HEIC
// files that stripMetadata turned into JPEG.
export const EXTENSION_FOR_TYPE = {
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'application/pdf': 'pdf',
}
