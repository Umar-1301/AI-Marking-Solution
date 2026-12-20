// Local test path: holistic plus the Luna range (Luna initial/lenient three
// times), without specialist marking.
import { resolveScheme, resolveThreadExtraction } from '../../workers/utils/markingContext.js'

// The batch only ever talks to an AI service on this machine.
export function localAiOrigin(value = process.env.AI_SERVICE_URL || 'http://localhost:8000') {
    const url = new URL(value)
    if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname)) {
        throw new Error('The Luna batch requires a localhost AI service')
    }
    return url.origin
}

const RUNS = 3
// Marks added to the lenient median, as ai-service/specialists/luna_range.py
// LENIENCY_SHIFT. Change both together.
const LENIENCY_SHIFT = 1
const isMark = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max
const median = marks => [...marks].sort((a, b) => a - b)[Math.floor(marks.length / 2)]

// The range must be exactly what the AI service's rule gives for these runs:
// one mark above the lenient median (kept as lenient_median, before the
// shift), one mark either side, clipped to 0 and the maximum.
function isValidLunaRange(result) {
    const max = result?.max_mark
    if (result?.status !== 'complete' || result.model !== 'gpt-6-luna' ||
        !Number.isSafeInteger(max) || max < 1 ||
        !Array.isArray(result.runs) || result.runs.length !== RUNS ||
        !result.runs.every(run => isMark(run?.initial_mark, max) && isMark(run?.lenient_mark, max) &&
            typeof run.initial_explanation === 'string' && typeof run.lenient_explanation === 'string')) {
        return false
    }
    const lenientMedian = median(result.runs.map(run => run.lenient_mark))
    const mid = Math.min(max, lenientMedian + LENIENCY_SHIFT)
    return result.lenient_median === lenientMedian && result.mid_mark === mid &&
        result.initial_median === median(result.runs.map(run => run.initial_mark)) &&
        result.low_mark === Math.max(0, mid - 1) && result.high_mark === Math.min(max, mid + 1)
}

const isQuoteWithThreads = item => item && typeof item === 'object' && !Array.isArray(item)
    && typeof item.quote === 'string' && item.quote.trim() && !('descriptor_ids' in item)
    && Array.isArray(item.thread_ids) && item.thread_ids.length > 0
    && item.thread_ids.every(id => typeof id === 'string' && id.trim())

// The aggregator's quotes are saved for review in aggregation_result. A
// malformed result is saved as failed instead, so the student's holistic
// mark and range are not lost.
function checkedAggregation(value) {
    const valid = value?.status === 'complete'
        ? Array.isArray(value.result?.evidence) && value.result.evidence.every(isQuoteWithThreads)
        : ['skipped', 'failed'].includes(value?.status) && typeof value.reason === 'string'
    return valid ? value : { status: 'failed', reason: 'Invalid aggregation result' }
}

// The batch table's quote cell: how many quotes the aggregator found in the essay.
export function quoteCountCell(aggregation) {
    if (aggregation?.status === 'skipped' || aggregation?.status === 'failed') return aggregation.status
    const quotes = aggregation?.result?.evidence
    if (aggregation?.status !== 'complete' || !Array.isArray(quotes)) return '—'
    const dropped = aggregation.dropped_quotes
    return Number.isSafeInteger(dropped) && dropped > 0 ? `${quotes.length} (${dropped} dropped)` : `${quotes.length}`
}

// --quotes: one line per aggregator quote, with the threads it was tagged to.
export function aggregationLines(aggregation) {
    if (aggregation?.status === 'skipped' || aggregation?.status === 'failed') {
        return [`  ${aggregation.status}: ${aggregation.reason}`]
    }
    const quotes = aggregation?.result?.evidence
    if (aggregation?.status !== 'complete' || !Array.isArray(quotes)) return ['  no aggregator result saved']
    // Older lessons may hold quotes saved without thread IDs.
    const lines = quotes.map((item, index) => {
        const threads = Array.isArray(item?.thread_ids) ? item.thread_ids.join(', ') : 'no thread IDs saved'
        return `  ${index + 1}. [${threads}] ${JSON.stringify(item?.quote ?? '')}`
    })
    const dropped = aggregation.dropped_quotes
    if (Number.isSafeInteger(dropped) && dropped > 0) {
        const one = dropped === 1
        lines.push(`  (${dropped} ${one ? 'quote' : 'quotes'} not found in the essay ${one ? 'was' : 'were'} dropped)`)
    }
    return lines
}

// --quotes: what each thread ID means, from the selected question's threads.
export function threadLegend(threadExtractionJson) {
    let objectives
    try {
        objectives = JSON.parse(threadExtractionJson)?.assessment_objectives
    } catch {
        return []
    }
    return Object.values(objectives ?? {}).flatMap(objective =>
        Object.values(objective?.threads ?? {})
            .filter(thread => typeof thread?.thread_id === 'string')
            .map(thread => `  ${thread.thread_id}: ${thread.thread_description ?? ''}`))
}

// A failed range is kept (with its reason) so the holistic mark still shows.
const isFailedRange = range => range?.status === 'failed' && typeof range.reason === 'string'

// The batch table's range cell. Rows saved before the range existed hold a
// single Luna run instead, and show blank.
export function lunaRangeCell(range) {
    if (isFailedRange(range)) return `failed: ${range.reason}`
    if (range?.status !== 'complete' ||
        ![range.low_mark, range.mid_mark, range.high_mark].every(Number.isSafeInteger)) return '—'
    return `${range.low_mark}–${range.high_mark} (mid ${range.mid_mark})`
}

const LUNA_BATCH_PATH = '/experimental/luna-batch-mark'
const ROUTE_OFF = 'The AI service has no Luna batch route: add LUNA_BATCH_ROUTE_ENABLED=1 to ' +
    'ai-service/local.env and restart it'

// Checked before any OCR is spent: the route exists only when the AI service
// was started with LUNA_BATCH_ROUTE_ENABLED=1. An empty form is refused with
// 422 before anything is marked; 404 means the route is off.
export async function checkLunaBatchRoute({ fetchFn = fetch, aiOrigin = localAiOrigin() } = {}) {
    const response = await fetchFn(new URL(LUNA_BATCH_PATH, aiOrigin), {
        method: 'POST', body: new FormData(), signal: AbortSignal.timeout(10000),
    })
    if (response.status === 404) throw new Error(ROUTE_OFF)
    if (response.status !== 422) throw new Error(`Luna batch route check: unexpected HTTP ${response.status}`)
}

export async function markLunaBatchText(text, schemeRow,
    { fetchFn = fetch, aiOrigin = localAiOrigin() } = {}) {
    const form = new FormData()
    form.append('student_ocr_text', text)
    form.append('scheme_text', resolveScheme(schemeRow))
    form.append('full_scheme_ocr_text', schemeRow.ocr_text ?? '')
    form.append('thread_extraction', resolveThreadExtraction(schemeRow))
    form.append('question_text', schemeRow.confirmed_question_text ?? '')
    const response = await fetchFn(new URL(LUNA_BATCH_PATH, aiOrigin), {
        method: 'POST', body: form,
        headers: { 'X-Student-Marking-Deadline': new Date(Date.now() + 15 * 60 * 1000).toISOString() },
        signal: AbortSignal.timeout(15 * 60 * 1000),
    })
    if (response.status === 404) throw new Error(ROUTE_OFF)
    if (!response.ok) {
        throw new Error(`Luna batch HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`)
    }
    const result = await response.json()
    if (typeof result.student_ocr_text !== 'string' || !result.student_ocr_text.trim() ||
        !Number.isSafeInteger(result.holistic?.score) ||
        !(isValidLunaRange(result.luna_range) || isFailedRange(result.luna_range))) {
        throw new Error('Luna batch returned an invalid comparison result')
    }
    return { ...result, aggregation: checkedAggregation(result.aggregation) }
}
