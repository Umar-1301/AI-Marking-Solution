// Local Luna experiment. OCR is reused, but production specialist marking is
// never requested by this runner.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve, basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import jwt from 'jsonwebtoken'
import sql from 'mssql'
import { lessonDb, markingDb, pool, poolConnect } from '../src/db/index.js'
import { buildOcrPdfChunks, pageResultsForChunk } from '../../workers/utils/pdfBatch.js'
import { checkStudentFile } from '../../workers/security/fileSecurity.js'
import {
    aggregationLines, checkLunaBatchRoute, localAiOrigin, lunaRangeCell, markLunaBatchText, quoteCountCell,
    threadLegend,
} from './mark-luna-batch-text.mjs'
import { resolveThreadExtraction } from '../../workers/utils/markingContext.js'
import { renderAggregatorReport, threadsFromExtraction } from './aggregator-report.mjs'

const backendDir = fileURLToPath(new URL('../', import.meta.url))
// load-tests/ is gitignored. The fixture holds the class's names, the
// teacher's own marks and local database IDs, so it stays there beside the
// scripts it points at, never in the repository.
const defaultImageDir = resolve(backendDir, '../load-tests/private')
const defaultFixture = resolve(defaultImageDir, 'luna-question-4.json')
// load-tests/ is gitignored; the report holds pupils' work.
const reportDir = resolve(backendDir, '../load-tests/private/reports')

function options(args) {
    const out = { fixture: defaultFixture, imagesDir: defaultImageDir,
        baseUrl: 'http://127.0.0.1:3001', dryRun: false, lessonId: null,
        studentName: null, showQuotes: false, html: false }
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--dry-run') out.dryRun = true
        else if (args[i] === '--quotes') out.showQuotes = true
        else if (args[i] === '--html') out.html = true
        else if (args[i] === '--fixture' && args[i + 1]) out.fixture = resolve(args[++i])
        else if (args[i] === '--images-dir' && args[i + 1]) out.imagesDir = resolve(args[++i])
        else if (args[i] === '--base-url' && args[i + 1]) out.baseUrl = args[++i]
        else if (args[i] === '--student' && args[i + 1]) out.studentName = args[++i].trim().toLowerCase()
        else if (args[i] === '--lesson-id' && args[i + 1]) {
            out.lessonId = Number(args[++i])
            if (!Number.isSafeInteger(out.lessonId) || out.lessonId <= 0) {
                throw new Error('--lesson-id must be a positive integer')
            }
        } else if (args[i] === '--help') {
            console.log('Usage: npm run luna:batch -- [--dry-run] [--lesson-id EXISTING_LESSON] [--student NAME] [--quotes] [--html] [--fixture FILE] [--images-dir DIR] [--base-url http://127.0.0.1:3001]')
            process.exit(0)
        } else throw new Error(`Unknown or incomplete option: ${args[i]}`)
    }
    return out
}

function localOnly(baseUrl) {
    const url = new URL(baseUrl)
    if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname) ||
        !['localhost', '127.0.0.1'].includes(process.env.SQL_SERVER) ||
        !process.env.SQL_USER || !process.env.SQL_PASSWORD || !process.env.JWT_SECRET) {
        throw new Error('This runner requires a localhost backend, localhost SQL, and local credentials')
    }
    localAiOrigin()
    return url.origin
}

async function api(baseUrl, token, path, method = 'GET', body) {
    const response = await fetch(new URL(path, baseUrl), {
        method,
        headers: { cookie: `aimira_token=${token}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30000),
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${data.error || ''}`.trim())
    return data
}

function parseJson(value) {
    try { return value ? JSON.parse(value) : null } catch { return null }
}

function mark(value) {
    return Number.isInteger(value) ? value : '—'
}

async function resultsForLesson(lessonId) {
    const pool = await new sql.ConnectionPool({
        server: process.env.SQL_SERVER, database: process.env.SQL_DATABASE,
        user: process.env.SQL_USER, password: process.env.SQL_PASSWORD,
        options: { encrypt: true, trustServerCertificate: true },
    }).connect()
    try {
        const rows = (await pool.request().input('lessonId', sql.Int, lessonId).query(`
            SELECT s.id AS student_id, so.ocr_text, mr.student_grade,
                   mr.general_marking, mr.aggregation_result
            FROM dbo.marking_results AS mr
            JOIN dbo.students AS s ON s.id = mr.student_id
            JOIN dbo.student_ocr AS so ON so.id = mr.ocr_id
            WHERE mr.lesson_id = @lessonId
        `)).recordset
        return new Map(rows.map(row => [row.student_id, row]))
    } finally {
        await pool.close()
    }
}

async function ocrImages(items) {
    const entries = await Promise.all(items.map(async item => {
        const ext = item.file.split('.').pop().toLowerCase()
        const mimetype = ext === 'pdf' ? 'application/pdf' :
            ext === 'png' ? 'image/png' : 'image/jpeg'
        const file = await checkStudentFile({
            buffer: item.bytes, originalname: item.file, mimetype,
            sourceName: item.file,
        })
        return { job: { jobId: String(item.studentId) }, file }
    }))
    const completed = new Map()
    let pending = entries.map(entry => ({ ...entry, pageIndexes:
        Array.from({ length: entry.file.pageCount }, (_, index) => index) }))
    for (let attempt = 1; attempt <= 3 && pending.length; attempt++) {
        const next = []
        for (const chunk of await buildOcrPdfChunks(pending)) {
            let pages
            try {
                const form = new FormData()
                form.append('batch_pdf', new Blob([chunk.buffer], { type: 'application/pdf' }),
                    'student-batch.pdf')
                for (const page of chunk.pages) {
                    form.append('page_keys', page.key)
                    form.append('source_names', page.sourceName)
                }
                const response = await fetch(new URL('/student-ocr-pdf-batch', localAiOrigin()), {
                    method: 'POST', body: form,
                    headers: { 'X-Student-Marking-Deadline':
                        new Date(Date.now() + 10 * 60 * 1000).toISOString() },
                    signal: AbortSignal.timeout(10 * 60 * 1000),
                })
                if (!response.ok) throw new Error(`OCR HTTP ${response.status}: ${(await response.text()).slice(0, 250)}`)
                pages = pageResultsForChunk(chunk, await response.json())
            } catch (error) {
                console.error(`OCR attempt ${attempt} for ${chunk.pages.length} page(s): ${error.message}`)
                pages = chunk.pages.map(page => ({ ...page, error: error.message }))
            }
            for (const page of pages) {
                if (page.text) {
                    if (!completed.has(page.jobId)) completed.set(page.jobId, new Map())
                    completed.get(page.jobId).set(page.pageIndex, page.text)
                } else if (attempt < 3) {
                    const entry = entries.find(row => row.job.jobId === page.jobId)
                    next.push({ ...entry, pageIndexes: [page.pageIndex] })
                } else {
                    console.error(`OCR skipped student ${page.jobId} page ${page.pageIndex}: ${page.error}`)
                }
            }
        }
        pending = next
    }
    const texts = new Map()
    for (const entry of entries) {
        const pages = completed.get(entry.job.jobId)
        if (pages?.size === entry.file.pageCount) {
            texts.set(Number(entry.job.jobId), Array.from(pages.entries())
                .sort(([a], [b]) => a - b).map(([, text]) => text).join('\n\n'))
        }
    }
    return texts
}

async function main() {
    await poolConnect
    const opts = options(process.argv.slice(2))
    const baseUrl = localOnly(opts.baseUrl)
    const fixture = JSON.parse(await readFile(opts.fixture, 'utf8'))
    const { sourceLessonId, classId, teacherId, questionNumber, questionText, students } = fixture
    if (![sourceLessonId, classId, teacherId, questionNumber].every(n => Number.isSafeInteger(n) && n > 0) ||
        typeof questionText !== 'string' || !questionText.trim() ||
        !Array.isArray(students) || students.length < 1 || students.length > 200) {
        throw new Error('Fixture needs sourceLessonId, classId, teacherId, questionNumber, questionText and students')
    }
    const token = jwt.sign({ id: teacherId, name: 'Local test runner' }, process.env.JWT_SECRET,
        { algorithm: 'HS256', expiresIn: '1h' })
    const [classStudents, sourceQuestions] = await Promise.all([
        api(baseUrl, token, `/classes/${classId}/students`),
        api(baseUrl, token, `/lessons/${sourceLessonId}/questions`),
    ])
    const matches = sourceQuestions.questions.map((q, index) => ({ ...q, index }))
        .filter(q => String(q.question_number).match(new RegExp(`\\b${questionNumber}\\b`)))
    if (matches.length !== 1) {
        throw new Error(`Expected one Question ${questionNumber} in source scheme; found ${matches.length}`)
    }
    const maximum = Number(matches[0].marks)
    const names = new Set()
    const planned = []
    for (const item of students) {
        const name = String(item.name || '').trim().toLowerCase()
        if (opts.studentName && name !== opts.studentName) continue
        const source = item.textFile ? 'text' : 'image'
        const file = String(source === 'text' ? item.textFile : item.file || '')
        if ((item.actualMark !== null || source !== 'text') &&
            (!Number.isSafeInteger(item.actualMark) || item.actualMark < 0 ||
             !Number.isSafeInteger(maximum) || item.actualMark > maximum)) {
            throw new Error(`Invalid actual mark for ${item.name || '(unnamed)'}`)
        }
        const validFile = source === 'text'
            ? /\.txt$/i.test(file)
            : /^[a-zA-Z0-9_.-]+\.(jpe?g|png|pdf)$/i.test(file) && basename(file) === file
        if (!name || names.has(name) || !validFile) {
            throw new Error(`Invalid or duplicate student mapping: ${item.name || '(unnamed)'}`)
        }
        names.add(name)
        const matchesByName = classStudents.filter(s =>
            String(s.student_name).trim().toLowerCase() === name)
        if (matchesByName.length !== 1) {
            throw new Error(`Expected one class student named ${item.name}; found ${matchesByName.length}`)
        }
        const bytes = await readFile(source === 'text'
            ? resolve(dirname(opts.fixture), file) : resolve(opts.imagesDir, file))
        if (bytes.length === 0 || bytes.length > (source === 'text' ? 20000 : 5 * 1024 * 1024)) {
            throw new Error(`${file} has an invalid size`)
        }
        const text = source === 'text' ? bytes.toString('utf8').trim() : null
        if (source === 'text' && (!text || text.includes('\0'))) {
            throw new Error(`${file} is not usable student text`)
        }
        planned.push({ name: item.name, studentId: matchesByName[0].id,
            file: basename(file), source, actualMark: item.actualMark, bytes, text })
    }
    if (!planned.length) throw new Error(`No fixture student matches ${opts.studentName || 'the selection'}`)
    console.table(planned.map(({ name, studentId, file, source, actualMark }) =>
        ({ student: name, studentId, file, source, actualMark: actualMark ?? '—' })))
    console.log(`Saved scheme: lesson ${sourceLessonId}; Question ${questionNumber} at index ${matches[0].index}`)
    console.log(`Confirmed question wording:\n${questionText}`)
    if (opts.dryRun) { console.log('Dry run: no lesson created or OCR performed.'); return }

    let lessonId = opts.lessonId
    if (!lessonId) {
        await checkLunaBatchRoute()
        const lesson = await api(baseUrl, token, `/lessons/${sourceLessonId}/reuse`, 'POST', { classId })
        lessonId = lesson.id
        await api(baseUrl, token, `/lessons/${lessonId}/select-question`, 'PATCH', {
            selectedQuestionIndex: matches[0].index, questionText,
        })
        console.log(`Created experimental lesson ${lessonId}; running OCR directly, without queueing normal marking.`)
    } else {
        console.log(`Using stored OCR and holistic results from lesson ${lessonId}; no normal marking calls.`)
    }
    const schemeRow = await lessonDb.getOcrText(lessonId, teacherId)
    if (!schemeRow) throw new Error(`Lesson ${lessonId}: saved scheme not found`)
    if (schemeRow.selected_question_index !== matches[0].index ||
        schemeRow.confirmed_question_text?.trim() !== questionText.trim()) {
        throw new Error(`Lesson ${lessonId} does not have the fixture's selected question and wording`)
    }

    const outcomes = new Map()
    if (!opts.lessonId) {
        const imageTexts = await ocrImages(planned.filter(item => item.source === 'image'))
        for (const item of planned) {
            const text = item.source === 'text' ? item.text : imageTexts.get(item.studentId)
            if (!text) {
                outcomes.set(item.studentId, { status: 'failed', error: 'OCR did not return every page' })
                continue
            }
            try {
                const result = await markLunaBatchText(text, schemeRow)
                await markingDb.markStudent(
                    item.studentId, lessonId, item.file,
                    item.source === 'text' ? 'text/plain' : /\.pdf$/i.test(item.file)
                        ? 'application/pdf' : /\.png$/i.test(item.file) ? 'image/png' : 'image/jpeg',
                    result.student_ocr_text,
                    JSON.stringify(result.holistic),
                    JSON.stringify(result.aggregation),
                    null,
                    JSON.stringify(result.luna_range),
                )
                outcomes.set(item.studentId, { status: 'complete', result })
                console.log(`Luna marked ${item.name}; saved holistic, aggregator quotes and Luna range in lesson ${lessonId}`)
            } catch (error) {
                outcomes.set(item.studentId, { status: 'failed', error: error.message })
                console.error(`Skipped ${item.name}: ${error.message}`)
            }
        }
    } else {
        const stored = await resultsForLesson(lessonId)
        for (const item of planned) {
            const row = stored.get(item.studentId)
            if (!row?.ocr_text) {
                outcomes.set(item.studentId, { status: 'failed', error: 'No saved OCR text' })
                continue
            }
            const holistic = parseJson(row.student_grade)
            outcomes.set(item.studentId, { status: 'complete', result: {
                student_ocr_text: row.ocr_text,
                holistic,
                aggregation: parseJson(row.aggregation_result),
                luna_range: parseJson(row.general_marking),
            } })
        }
    }

    console.table(planned.map(item => {
        const outcome = outcomes.get(item.studentId)
        const { holistic, aggregation, luna_range: range } = outcome?.result || {}
        return {
            student: item.name, status: outcome?.status || 'failed',
            actual: item.actualMark ?? '—',
            holistic: mark(holistic?.score),
            quotes: quoteCountCell(aggregation),
            lunaRange: lunaRangeCell(range),
            ...(outcome?.error ? { error: outcome.error } : {}),
        }
    }))
    console.log(`Lesson ${lessonId}: ${[...outcomes.values()].filter(row => row.status === 'complete').length} complete, ` +
        `${[...outcomes.values()].filter(row => row.status === 'failed').length} failed/skipped.`)

    if (opts.showQuotes) {
        console.log('\nAggregator quotes (threads each quote was tagged to). Thread IDs:')
        for (const line of threadLegend(resolveThreadExtraction(schemeRow))) console.log(line)
        for (const item of planned) {
            console.log(`\n${item.name}:`)
            for (const line of aggregationLines(outcomes.get(item.studentId)?.result?.aggregation)) console.log(line)
        }
    } else if (!opts.html) {
        console.log('Add --quotes to list the aggregator quotes for each student, or --html for a highlighted page.')
    }

    if (opts.html) {
        const html = renderAggregatorReport({
            lessonId,
            threads: threadsFromExtraction(resolveThreadExtraction(schemeRow)),
            students: planned.map(item => {
                const result = outcomes.get(item.studentId)?.result || {}
                return {
                    name: item.name,
                    actual: item.actualMark ?? '—',
                    holistic: mark(result.holistic?.score),
                    range: lunaRangeCell(result.luna_range),
                    aggregation: result.aggregation,
                    text: result.student_ocr_text ?? '',
                }
            }),
        })
        await mkdir(reportDir, { recursive: true, mode: 0o700 })
        const file = resolve(reportDir, `aggregator-lesson-${lessonId}.html`)
        await writeFile(file, html, { mode: 0o600 })
        console.log(`Aggregator report: ${file}`)
    }
}

main()
    .catch(error => { console.error(error.message); process.exitCode = 1 })
    .finally(async () => {
        await poolConnect.catch(() => {})
        await pool.close().catch(() => {})
    })
