import assert from 'node:assert/strict'
import test from 'node:test'
import {
    aggregationLines, checkLunaBatchRoute, localAiOrigin, lunaRangeCell, markLunaBatchText, quoteCountCell,
    threadLegend,
} from './mark-luna-batch-text.mjs'

const schemeRow = {
    structured_scheme: JSON.stringify({ questions: [{ question_number: '4' }] }),
    thread_extraction: JSON.stringify({ questions: { '4': { assessment_objectives: {} } } }),
    selected_question_index: 0,
    confirmed_question_text: 'Evaluate fear.',
    ocr_text: 'Full scheme',
}

const lunaRange = {
    status: 'complete', model: 'gpt-6-luna', max_mark: 15,
    runs: [[4, 6], [5, 7], [4, 6]].map(([initial, lenient]) => ({
        initial_mark: initial, lenient_mark: lenient,
        initial_explanation: 'Initial view.', lenient_explanation: 'Lenient view.',
    })),
    // The range is one mark above the lenient median (ai-service luna_range.LENIENCY_SHIFT).
    initial_median: 4, lenient_median: 6,
    low_mark: 6, mid_mark: 7, high_mark: 8,
}

const aggregation = {
    status: 'complete',
    result: { evidence: [
        { quote: 'the boat tilted', thread_ids: ['ao4-thread-a', 'ao4-thread-c'] },
        { quote: 'fear', thread_ids: ['ao4-thread-b'] },
    ] },
    dropped_quotes: 1,
}

const respondWith = (range, agg = aggregation) => ({
    aiOrigin: 'http://127.0.0.1:8000',
    fetchFn: async () => ({ ok: true, json: async () => ({
        student_ocr_text: 'Student answer', holistic: { score: 5 }, aggregation: agg, luna_range: range,
    }) }),
})

test('local Luna batch uses the experimental route and returns the Luna range', async () => {
    const calls = []
    const result = await markLunaBatchText('Student answer', schemeRow, {
        aiOrigin: 'http://127.0.0.1:8000',
        fetchFn: async (url, options) => {
            calls.push(String(url))
            assert.equal(options.body.get('student_ocr_text'), 'Student answer')
            assert.equal(options.body.get('full_scheme_ocr_text'), 'Full scheme')
            assert.equal(options.body.get('question_text'), 'Evaluate fear.')
            return { ok: true, json: async () => ({
                student_ocr_text: 'Student answer', holistic: { score: 5 }, luna_range: lunaRange,
            }) }
        },
    })
    assert.deepEqual(calls, ['http://127.0.0.1:8000/experimental/luna-batch-mark'])
    assert.deepEqual([result.luna_range.low_mark, result.luna_range.mid_mark, result.luna_range.high_mark],
        [6, 7, 8])
    assert.equal('luna_general' in result, false)
})

test('a failed range is kept with its reason so the holistic mark is not lost', async () => {
    const result = await markLunaBatchText('Student answer', schemeRow,
        respondWith({ status: 'failed', reason: 'HTTP 429' }))
    assert.deepEqual(result.luna_range, { status: 'failed', reason: 'HTTP 429' })
})

test('an invalid range is refused', async () => {
    await assert.rejects(markLunaBatchText('Student answer', schemeRow,
        respondWith({ ...lunaRange, low_mark: 7 })), /invalid comparison result/)
})

test('a range clipped at the maximum mark is accepted', async () => {
    const top = [[14, 15], [13, 13], [14, 15]].map(([initial, lenient]) => ({
        ...lunaRange.runs[0], initial_mark: initial, lenient_mark: lenient,
    }))
    const result = await markLunaBatchText('Student answer', schemeRow, respondWith({
        ...lunaRange, runs: top, initial_median: 14, lenient_median: 15,
        low_mark: 14, mid_mark: 15, high_mark: 15,
    }))
    assert.deepEqual([result.luna_range.low_mark, result.luna_range.high_mark], [14, 15])

    // Median 14 moves up to the maximum: 14-15-15.
    const nearTop = [[13, 14], [12, 13], [13, 14]].map(([initial, lenient]) => ({
        ...lunaRange.runs[0], initial_mark: initial, lenient_mark: lenient,
    }))
    const moved = await markLunaBatchText('Student answer', schemeRow, respondWith({
        ...lunaRange, runs: nearTop, initial_median: 13, lenient_median: 14,
        low_mark: 14, mid_mark: 15, high_mark: 15,
    }))
    assert.deepEqual([moved.luna_range.low_mark, moved.luna_range.mid_mark], [14, 15])
})

test('a range that is not one above the lenient median, or has fewer than three runs, is refused', async () => {
    // The rule before the shift: the lenient median itself, one either side.
    await assert.rejects(markLunaBatchText('Student answer', schemeRow, respondWith({
        ...lunaRange, low_mark: 5, mid_mark: 6, high_mark: 7,
    })), /invalid comparison result/)
    await assert.rejects(markLunaBatchText('Student answer', schemeRow, respondWith({
        ...lunaRange, lenient_median: 7, low_mark: 7, mid_mark: 8, high_mark: 9,
    })), /invalid comparison result/)
    await assert.rejects(markLunaBatchText('Student answer', schemeRow,
        respondWith({ ...lunaRange, runs: lunaRange.runs.slice(0, 2) })), /invalid comparison result/)
})

test('the batch only talks to a localhost AI service', () => {
    assert.equal(localAiOrigin('http://localhost:8000/'), 'http://localhost:8000')
    assert.throws(() => localAiOrigin('https://example.com'), /localhost/)
})

test('the batch table shows the range with its middle mark', () => {
    assert.equal(lunaRangeCell(lunaRange), '6–8 (mid 7)')
    assert.equal(lunaRangeCell({ ...lunaRange, low_mark: 14, mid_mark: 15, high_mark: 15 }), '14–15 (mid 15)')
})

test('the batch table shows a failed range with its reason, and older single-run rows as blank', () => {
    assert.equal(lunaRangeCell({ status: 'failed', reason: 'HTTP 429' }), 'failed: HTTP 429')
    assert.equal(lunaRangeCell({ status: 'complete', initial_mark: 4, lenient_mark: 6 }), '—')
    assert.equal(lunaRangeCell(null), '—')
})

test('the aggregator result is kept with the batch result', async () => {
    const result = await markLunaBatchText('Student answer', schemeRow, respondWith(lunaRange))
    assert.deepEqual(result.aggregation, aggregation)
})

test('a malformed aggregator result is kept as failed so the student is not lost', async () => {
    const result = await markLunaBatchText('Student answer', schemeRow, respondWith(lunaRange, {
        status: 'complete', result: { evidence: [{ quote: '', thread_ids: [] }] },
    }))
    assert.deepEqual(result.aggregation, { status: 'failed', reason: 'Invalid aggregation result' })
    assert.equal(result.luna_range.mid_mark, 7)
})

test('aggregator quotes must carry thread IDs, not descriptor levels', async () => {
    const result = await markLunaBatchText('Student answer', schemeRow, respondWith(lunaRange, {
        status: 'complete', result: { evidence: [{ quote: 'fear', descriptor_ids: ['ao4-2a'] }] },
    }))
    assert.deepEqual(result.aggregation, { status: 'failed', reason: 'Invalid aggregation result' })
})

test('a failed or skipped aggregator result needs its reason', async () => {
    const skipped = { status: 'skipped', reason: 'No Luna range' }
    assert.deepEqual((await markLunaBatchText('Student answer', schemeRow,
        respondWith(lunaRange, skipped))).aggregation, skipped)
    assert.deepEqual((await markLunaBatchText('Student answer', schemeRow,
        respondWith(lunaRange, { status: 'failed' }))).aggregation,
    { status: 'failed', reason: 'Invalid aggregation result' })
})

test('the batch table counts the aggregator quotes', () => {
    assert.equal(quoteCountCell(aggregation), '2 (1 dropped)')
    assert.equal(quoteCountCell({ ...aggregation, dropped_quotes: 0 }), '2')
    assert.equal(quoteCountCell({ status: 'skipped', reason: 'Off-task answer: aggregation not run' }), 'skipped')
    assert.equal(quoteCountCell({ status: 'failed', reason: 'HTTP 429' }), 'failed')
    assert.equal(quoteCountCell(null), '—')
})

test('the quote listing shows each quote with its threads, or why there are none', () => {
    assert.deepEqual(aggregationLines(aggregation), [
        '  1. [ao4-thread-a, ao4-thread-c] "the boat tilted"',
        '  2. [ao4-thread-b] "fear"',
        '  (1 quote not found in the essay was dropped)',
    ])
    assert.deepEqual(aggregationLines({ status: 'failed', reason: 'HTTP 429' }), ['  failed: HTTP 429'])
    assert.deepEqual(aggregationLines({ status: 'complete', result: { evidence: [{ quote: 'fear' }] } }),
        ['  1. [no thread IDs saved] "fear"'])
    assert.deepEqual(aggregationLines(null), ['  no aggregator result saved'])
})

test('the thread legend names each thread ID from the selected question', () => {
    const threads = JSON.stringify({ assessment_objectives: { AO4: { threads: {
        a: { thread_id: 'ao4-thread-a', thread_description: 'Ideas and themes' },
        b: { thread_id: 'ao4-thread-b', thread_description: 'Judgements' },
    } } } })
    assert.deepEqual(threadLegend(threads), ['  ao4-thread-a: Ideas and themes', '  ao4-thread-b: Judgements'])
    assert.deepEqual(threadLegend('not json'), [])
})

const answering = status => ({ aiOrigin: 'http://127.0.0.1:8000', fetchFn: async () => ({
    ok: status < 400, status, text: async () => '{"detail":"Not Found"}',
}) })

test('the route check passes when the AI service has the batch route (422 on an empty form)', async () => {
    const calls = []
    await checkLunaBatchRoute({ aiOrigin: 'http://127.0.0.1:8000', fetchFn: async (url, options) => {
        calls.push([String(url), options.method, [...options.body.keys()]])
        return { ok: false, status: 422 }
    } })
    assert.deepEqual(calls, [['http://127.0.0.1:8000/experimental/luna-batch-mark', 'POST', []]])
})

test('a 404 says how to switch the batch route on, before any OCR is spent', async () => {
    await assert.rejects(checkLunaBatchRoute(answering(404)), /LUNA_BATCH_ROUTE_ENABLED=1/)
    await assert.rejects(checkLunaBatchRoute(answering(500)), /unexpected HTTP 500/)
    await assert.rejects(markLunaBatchText('Student answer', schemeRow, answering(404)),
        /LUNA_BATCH_ROUTE_ENABLED=1/)
})
