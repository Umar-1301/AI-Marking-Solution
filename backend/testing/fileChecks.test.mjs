import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { PDFDocument, PDFName } from 'pdf-lib'
import { PDFDocument as CantooPDFDocument, PDFName as CantooPDFName, PDFString as CantooPDFString } from '@cantoo/pdf-lib'

// config/index.js requires these at import; the checks under test read only
// the file limits from it. Placeholders, set only when absent.
for (const name of ['JWT_SECRET', 'PASSWORD_PEPPER', 'EMAIL_PEPPER', 'SQL_SERVER', 'SQL_DATABASE']) {
    process.env[name] ??= 'test-placeholder'
}
const {
    EXTENSION_FOR_TYPE,
    FileRejectedError,
    checkAndCleanFile,
    checkDeclaredFile,
    checkStudentUploadPages,
} = await import('../src/services/fileChecks.js')

// Mark schemes uploaded directly to Blob storage are checked before OCR.

const photo = (format = 'jpeg') => {
    const image = sharp({ create: { width: 40, height: 20, channels: 3, background: '#808080' } })
        .withMetadata({ orientation: 6 })
        .withExifMerge({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 30/1 0/1' } })
    return format === 'png' ? image.png().toBuffer() : image.jpeg().toBuffer()
}

async function pdf(pages) {
    const doc = await PDFDocument.create()
    doc.setAuthor('A Teacher')
    for (let i = 0; i < pages; i++) doc.addPage([200, 200])
    return Buffer.from(await doc.save())
}

async function encryptedPdf({ pages = 2, password = '' } = {}) {
    const doc = await CantooPDFDocument.create()
    doc.setAuthor('A Teacher')
    for (let i = 0; i < pages; i++) doc.addPage([200, 200])
    const openAction = doc.context.obj({
        S: CantooPDFName.of('JavaScript'),
        JS: CantooPDFString.of('app.alert("test")'),
    })
    doc.catalog.set(CantooPDFName.of('OpenAction'), doc.context.register(openAction))
    doc.encrypt({ userPassword: password, ownerPassword: 'test-owner-password' })
    return Buffer.from(await doc.save())
}

const rejects = (promise, pattern) =>
    assert.rejects(promise, error => error instanceof FileRejectedError && pattern.test(error.message))

test('declared checks use the upload route\'s filename, type and size rules', () => {
    assert.doesNotThrow(() => checkDeclaredFile({ fileName: 'essay.jpg', mimeType: 'image/jpeg', size: 1000 }))
    assert.throws(() => checkDeclaredFile({ fileName: 'essay.tar.jpg', mimeType: 'image/jpeg' }),
        /multiple extensions/)
    assert.throws(() => checkDeclaredFile({ fileName: '../essay.jpg', mimeType: 'image/jpeg' }),
        /invalid characters/)
    assert.throws(() => checkDeclaredFile({ fileName: 'essay.exe', mimeType: 'image/jpeg' }),
        /Only PDF and image files/)
    assert.throws(() => checkDeclaredFile({ fileName: 'essay.jpg', mimeType: 'application/octet-stream' }),
        /Only PDF and image files/)
    assert.throws(() => checkDeclaredFile({ fileName: 'essay.jpg', mimeType: 'image/jpeg', size: 0 }),
        /empty/)
    assert.throws(() => checkDeclaredFile({ fileName: 'essay.jpg', mimeType: 'image/jpeg', size: 6 * 1024 * 1024 }),
        /under 5 MB/)
})

test('a phone photo is cleaned: GPS and orientation tag gone, pixels upright', async () => {
    const cleaned = await checkAndCleanFile({ fileName: 'essay.jpg', mimeType: 'image/jpeg', buffer: await photo() })
    const after = await sharp(cleaned.buffer).metadata()
    assert.equal(cleaned.mimeType, 'image/jpeg')
    assert.equal(after.exif, undefined)
    assert.deepEqual([after.width, after.height], [20, 40])
})

test('PNG is cleaned into JPEG and named to match', async () => {
    const cleaned = await checkAndCleanFile({ fileName: 'essay.png', mimeType: 'image/png', buffer: await photo('png') })
    assert.equal(cleaned.mimeType, 'image/jpeg')
    assert.equal(EXTENSION_FOR_TYPE[cleaned.mimeType], 'jpg')
})

test('content must match its declared type', async () => {
    await rejects(checkAndCleanFile({ fileName: 'essay.png', mimeType: 'image/png', buffer: await photo() }),
        /Only PDF and image files/)
    await rejects(checkAndCleanFile({ fileName: 'essay.pdf', mimeType: 'application/pdf', buffer: Buffer.from('not a pdf') }),
        /Only PDF and image files/)
})

test('PDF page count limits and metadata stripping', async () => {
    const cleaned = await checkAndCleanFile({ fileName: 'scheme.pdf', mimeType: 'application/pdf', buffer: await pdf(2) })
    assert.equal(cleaned.mimeType, 'application/pdf')
    assert.equal((await PDFDocument.load(cleaned.buffer)).getAuthor(), '')
    const atLimit = await checkAndCleanFile({ fileName: 'scheme.pdf', mimeType: 'application/pdf', buffer: await pdf(150) })
    assert.equal((await PDFDocument.load(atLimit.buffer)).getPageCount(), 150)
    await rejects(checkAndCleanFile({ fileName: 'scheme.pdf', mimeType: 'application/pdf', buffer: await pdf(151) }),
        /PDF has 151 pages — maximum allowed is 150/)
})

test('student uploads accept five pages and reject six or a false page count', async () => {
    const five = await pdf(5)
    await assert.doesNotReject(checkStudentUploadPages({ buffer: five, mimeType: 'application/pdf', pageCount: 5 }))
    await rejects(checkStudentUploadPages({ buffer: await pdf(6), mimeType: 'application/pdf', pageCount: 5 }),
        /1 to 5 pages/)
    await rejects(checkStudentUploadPages({ buffer: five, mimeType: 'application/pdf', pageCount: 1 }),
        /does not match/)
    await rejects(checkStudentUploadPages({ buffer: five, mimeType: 'image/jpeg', pageCount: 1 }),
        /does not match/)
    await rejects(checkStudentUploadPages({ buffer: await photo(), mimeType: 'image/jpeg', pageCount: 2 }),
        /does not match/)
})

test('an encrypted PDF with no opening password enters the original PDF checks', async () => {
    const original = await encryptedPdf()
    const unchanged = Buffer.from(original)
    const cleaned = await checkAndCleanFile({
        fileName: 'scheme.pdf', mimeType: 'application/pdf', buffer: original,
    })
    assert.deepEqual(original, unchanged, 'the uploaded bytes stay unchanged')
    const doc = await PDFDocument.load(cleaned.buffer)
    assert.equal(doc.getPageCount(), 2)
    assert.equal(doc.getAuthor(), '')
    assert.equal(doc.catalog.get(PDFName.of('OpenAction')), undefined)
    assert.equal(doc.isEncrypted, false)
})

test('encrypted PDFs still obey the page limit', async () => {
    await rejects(checkAndCleanFile({
        fileName: 'scheme.pdf', mimeType: 'application/pdf',
        buffer: await encryptedPdf({ pages: 151 }),
    }), /PDF has 151 pages — maximum allowed is 150/)
})

test('a PDF requiring an opening password is rejected', async () => {
    await rejects(checkAndCleanFile({
        fileName: 'scheme.pdf', mimeType: 'application/pdf',
        buffer: await encryptedPdf({ password: 'secret' }),
    }), /unlocked copy/)
})

test('a malformed unencrypted PDF cannot use the decryption path', async () => {
    await rejects(checkAndCleanFile({
        fileName: 'scheme.pdf', mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.7\nthis is not a real PDF\n%%EOF'),
    }), /could not be read/)
})
