import assert from 'node:assert/strict'
import test from 'node:test'
import {
    essaySegments, locateQuotes, renderAggregatorReport, renderDiff, threadsFromExtraction, wordDiff,
} from './aggregator-report.mjs'

test('the report draws a spelling correction apart from an addition, escaped', () => {
    assert.equal(renderDiff(wordDiff('he was extremly <b>scared', 'he is extremely <b>scared')),
        'he <del class="cut">was</del><ins class="add">is</ins> '
        + '<del class="cut">extremly</del><ins class="fix">extremely</ins> &lt;b&gt;scared')
    assert.equal(renderDiff(wordDiff('In the extract the writer', 'In the extract, the writer')),
        'In the extract<ins class="fix">,</ins> the writer')
})

const threads = [
    { id: 'ao4-thread-a', key: 'a', description: 'Ideas and themes' },
    { id: 'ao4-thread-b', key: 'b', description: 'Judgement' },
]

test('quotes are numbered in reading order, and a quote not in the text is kept at the end', () => {
    const located = locateQuotes('The boat tilted and fear grew', [
        { quote: 'fear grew', thread_ids: ['ao4-thread-b'] },
        { quote: 'not there', thread_ids: ['ao4-thread-a'] },
        { quote: 'boat tilted', thread_ids: ['ao4-thread-a'] },
    ])
    assert.deepEqual(located.map(q => [q.number, q.quote, q.start]), [
        [1, 'boat tilted', 4], [2, 'fear grew', 20], [3, 'not there', null],
    ])
})

test('overlapping quotes split the essay so each piece knows every quote covering it', () => {
    const text = 'The boat tilted and fear grew'
    const located = locateQuotes(text, [
        { quote: 'boat tilted', thread_ids: ['ao4-thread-a'] },
        { quote: 'tilted and fear', thread_ids: ['ao4-thread-b'] },
    ])
    const parts = essaySegments(text, located).map(part => part.type === 'marker'
        ? `[${part.quote.number}]`
        : `${part.text}${part.quotes.length ? `{${part.quotes.map(q => q.number).join(',')}}` : ''}`)
    assert.deepEqual(parts, ['The ', 'boat {1}', 'tilted{1,2}', '[1]', ' and fear{2}', '[2]', ' grew'])
})

test('the report escapes the essay, quotes and names', () => {
    const html = renderAggregatorReport({
        lessonId: 1, threads,
        students: [{
            name: '<b>Sam</b>', actual: 3, holistic: 2, range: '1–3 (mid 2)',
            text: 'He wrote <script>alert(1)</script> here',
            aggregation: { status: 'complete', result: { evidence: [
                { quote: '<script>alert(1)</script>', thread_ids: ['ao4-thread-a'] },
            ] } },
        }],
    })
    assert.equal(html.includes('<script>alert(1)'), false)
    assert.equal(html.includes('<b>Sam</b>'), false)
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
    assert.ok(html.includes('&lt;b&gt;Sam&lt;/b&gt;'))
})

test('each highlight carries its threads and its marker links to the quote list', () => {
    const html = renderAggregatorReport({
        lessonId: 3298, threads,
        students: [{
            name: 'Andy', actual: 8, holistic: 5, range: '5–7 (mid 6)',
            text: 'The boat tilted and fear grew',
            aggregation: { status: 'complete', dropped_quotes: 1, result: { evidence: [
                { quote: 'boat tilted', thread_ids: ['ao4-thread-a', 'ao4-thread-b'] },
            ] } },
        }],
    })
    assert.match(html, /<span class="hl" data-threads="0 1"[^>]*>boat tilted<\/span>/)
    assert.match(html, /<a class="marker" href="#s0-q1"/)
    assert.match(html, /<li id="s0-q1"/)
    assert.ok(html.includes('Ideas and themes'))
    assert.ok(html.includes('1 dropped'))
    assert.ok(html.includes('Lesson 3298'))
})

test('a skipped aggregation shows its reason and the essay without highlights', () => {
    const html = renderAggregatorReport({
        lessonId: 1, threads,
        students: [{
            name: 'Adam', actual: 3, holistic: 2, range: '1–3 (mid 2)', text: 'An answer.',
            aggregation: { status: 'skipped', reason: 'Off-task answer: aggregation not run' },
        }],
    })
    assert.ok(html.includes('Off-task answer: aggregation not run'))
    assert.ok(html.includes('An answer.'))
    assert.equal(html.includes('class="hl"'), false)
})

test('threads are read from the selected question in scheme order', () => {
    const json = JSON.stringify({ assessment_objectives: { AO4: { threads: {
        a: { thread_id: 'ao4-thread-a', thread_description: 'Ideas' },
        b: { thread_id: 'ao4-thread-b', thread_description: 'Judgement' },
    } } } })
    assert.deepEqual(threadsFromExtraction(json), [
        { id: 'ao4-thread-a', key: 'a', description: 'Ideas' },
        { id: 'ao4-thread-b', key: 'b', description: 'Judgement' },
    ])
    assert.deepEqual(threadsFromExtraction(''), [])
})

const classifiedStudent = (text, portions, levels = [2, 3]) => ({
    name: 'Andy', actual: 8, holistic: 5, range: '5–7 (mid 6)', text,
    aggregation: {
        status: 'complete',
        result: { evidence: portions.filter(p => p.kind === 'evidence')
            .map(p => ({ quote: p.text, thread_ids: p.matches.map(m => m.thread_id) })) },
        dropped_quotes: 0,
        classification: { model: 'gpt-6-luna', levels, portions },
    },
})

test('a classified essay shows evidence by thread and level, transitional and unclassified text', () => {
    const text = 'In the extract, Yusuf is scared. The verb "tilted" shows danger. Then more.'
    const at = piece => ({ start: text.indexOf(piece), end: text.indexOf(piece) + piece.length, text: piece })
    const html = renderAggregatorReport({
        lessonId: 1, threads,
        students: [classifiedStudent(text, [
            { ...at('In the extract,'), kind: 'transitional', matches: [] },
            { ...at('Yusuf is scared.'), kind: 'evidence', matches: [{ thread_id: 'ao4-thread-a', level: 2 }] },
            { ...at('The verb "tilted" shows danger.'), kind: 'evidence', matches: [
                { thread_id: 'ao4-thread-a', level: 3 }, { thread_id: 'ao4-thread-b', level: 2 }] },
            { ...at('Then more.'), kind: 'unclassified', matches: [] },
        ])],
    })
    assert.match(html, /<span class="tr"[^>]*>In the extract,<\/span>/)
    assert.match(html, /<span class="hl" data-threads="0"[^>]*>Yusuf is scared\.<\/span><a class="marker" href="#s0-q1"/)
    assert.match(html, /<span class="hl" data-threads="0 1"[^>]*>The verb &quot;tilted&quot; shows danger\.<\/span><a class="marker" href="#s0-q2"/)
    assert.match(html, /<span class="uc"[^>]*>Then more\.<\/span>/)
    assert.equal(html.includes('#s0-q3'), false)
    assert.match(html, />a · L3<\/span>/)
    assert.match(html, />b · L2<\/span>/)
    assert.ok(html.includes('Classified against Levels 2–3'))
    assert.ok(html.includes('2 evidence · 1 transitional · 1 unclassified'))
})

test('a classified portion outside the essay text is ignored rather than drawn', () => {
    const html = renderAggregatorReport({
        lessonId: 1, threads,
        students: [classifiedStudent('Short.', [
            { text: 'x', start: 40, end: 50, kind: 'evidence', matches: [{ thread_id: 'ao4-thread-a', level: 2 }] },
        ])],
    })
    assert.ok(html.includes('Short.'))
    assert.equal(html.includes('class="hl"'), false)
})

test('chosen quotes show what works, how to improve, an improved version and why they were chosen', () => {
    const text = 'Yusuf is scared. The verb "tilted" shows danger.'
    const second = 'The verb "tilted" shows danger.'
    const student = classifiedStudent(text, [
        { text: 'Yusuf is scared.', start: 0, end: 16, kind: 'evidence', matches: [{ thread_id: 'ao4-thread-a', level: 2 }] },
        { text: second, start: 17, end: 17 + second.length, kind: 'evidence', matches: [
            { thread_id: 'ao4-thread-a', level: 3 }, { thread_id: 'ao4-thread-b', level: 3 }] },
    ])
    student.aggregation.examples = {
        status: 'complete',
        examples: [{
            evidence_id: 'q2', quote: second, start: 17, end: 17 + second.length,
            thread_keys: ['a', 'b'], levels: { a: 3, b: 3 },
            reason: 'The clearest <i>Level 3</i> analysis.',
            what_works: 'You explain <b>how</b> the verb signals danger.',
            how_to_improve: 'Analyse why the writer chose this verb.',
            improved_example: 'The verb "tilted" makes the <em>whole world</em> seem unsteady.',
        }],
        thread_comments: [
            { thread_key: 'a', label: 'Ideas', relative_position: 'strongest', comment: 'Your ideas are strongest.' },
            { thread_key: 'b', label: 'Judgement', relative_position: 'weakest', comment: 'Your judgement is weakest.' },
        ],
        level_summary: 'Clear analysis, but your judgements need more support.',
    }
    const html = renderAggregatorReport({ lessonId: 1, threads, students: [student] })
    assert.match(html, /<span class="hl is-best"[^>]*>The verb &quot;tilted&quot; shows danger\.<\/span><a class="marker marker--best" href="#s0-q2"/)
    assert.match(html, /<span class="hl"[^>]*>Yusuf is scared\.<\/span><a class="marker" href="#s0-q1"/)
    assert.match(html, /<li id="s0-q2" class="is-best"/)
    assert.ok(html.includes('Best example · <span class="best-keys">a, b</span>'))
    assert.ok(html.includes('Improved version'))
    assert.ok(html.includes('The verb &quot;tilted&quot; makes the &lt;em&gt;whole world&lt;/em&gt; seem unsteady.'))
    assert.ok(html.includes('You explain &lt;b&gt;how&lt;/b&gt; the verb signals danger.'))
    assert.ok(html.includes('Analyse why the writer chose this verb.'))
    assert.ok(html.includes('Chosen because: The clearest &lt;i&gt;Level 3&lt;/i&gt; analysis.'))
    assert.ok(html.includes('Clear analysis, but your judgements need more support.'))
    assert.ok(html.includes('Your ideas are strongest.'))
    assert.ok(html.includes('Your judgement is weakest.'))
    assert.ok(html.includes('1 chosen quote'))
    assert.ok(html.includes('Chosen quotes only'))
})

test('when the feedback fails, the chosen quotes are still marked and the reason shown', () => {
    const student = classifiedStudent('Yusuf is scared.', [
        { text: 'Yusuf is scared.', start: 0, end: 16, kind: 'evidence', matches: [{ thread_id: 'ao4-thread-a', level: 2 }] },
    ])
    student.aggregation.examples = { status: 'failed', reason: 'Quote feedback request failed', examples: [{
        evidence_id: 'q1', quote: 'Yusuf is scared.', start: 0, end: 16, thread_keys: ['a'], levels: { a: 2 },
        reason: 'States the feeling plainly.',
    }] }
    const html = renderAggregatorReport({ lessonId: 1, threads, students: [student] })
    assert.ok(html.includes('Chosen quotes failed: Quote feedback request failed'))
    assert.match(html, /<li id="s0-q1" class="is-best"/)
    assert.ok(html.includes('Chosen because: States the feeling plainly.'))
})

test('range feedback justifies the whole range above the essay, in place of the one-line summary', () => {
    const student = classifiedStudent('Yusuf is scared.', [
        { text: 'Yusuf is scared.', start: 0, end: 16, kind: 'evidence', matches: [{ thread_id: 'ao4-thread-a', level: 2 }] },
    ])
    student.aggregation.examples = {
        status: 'complete', examples: [], thread_comments: [],
        level_summary: 'One-line summary.',
        range_feedback: 'Your <b>clear</b> comments earn 5, and your explanation lifts it to 7.',
    }
    const html = renderAggregatorReport({ lessonId: 1, threads, students: [student] })
    assert.ok(html.includes('Why 5–7 marks'))
    assert.ok(html.includes('Your &lt;b&gt;clear&lt;/b&gt; comments earn 5, and your explanation lifts it to 7.'))
    assert.equal(html.includes('One-line summary.'), false)
})

// Improvements: the whole essay improved to the band above each level in the
// range. 5–7 covers Level 2 (5, 6) and Level 3 (7); Luna's middle mark is 6.
const essay = 'Yusuf is scared. The verb tilted shows danger. This is effective.'
const improvedStudent = (range = '5–7 (mid 6)', improvements = {}) => {
    const student = classifiedStudent(essay, [
        { text: 'Yusuf is scared.', start: 0, end: 16, kind: 'evidence', matches: [{ thread_id: 'ao4-thread-a', level: 2 }] },
    ])
    student.range = range
    student.aggregation.examples = {
        status: 'complete', thread_comments: [], level_summary: '', range_feedback: 'It earns 5 to 7.',
        examples: [{
            evidence_id: 'q1', quote: 'Yusuf is scared.', start: 0, end: 16, thread_keys: ['a'], levels: { a: 2 },
            reason: 'Shows a clear Level 2 point.', what_works: 'You say clearly how he feels.',
        }],
    }
    student.aggregation.improvements = {
        status: 'complete',
        mark_options: [{ mark: 5, level: 2 }, { mark: 6, level: 2 }, { mark: 7, level: 3 }],
        targets: [
            { from_level: 2, to_level: 3, marks: '5–6', status: 'complete', dropped: 1, changes: [
                { original: 'Yusuf is scared.', start: 0, end: 16, thread_keys: ['a'],
                  improved: 'Yusuf is <b>terrified</b>, as the sea overwhelms him.',
                  reason: 'Explains <i>why</i> he is afraid.' },
                { original: 'This is effective.', start: 47, end: 65, thread_keys: ['a', 'b'],
                  improved: 'This is effective because the reader shares his panic.',
                  reason: 'Adds a judgement on the effect.' },
            ] },
            { from_level: 3, to_level: 4, marks: '7', status: 'failed', reason: 'HTTP <500>' },
        ],
        ...improvements,
    }
    return student
}

test('the mark picker lists each mark in the range with its level, starting at the middle mark', () => {
    const html = renderAggregatorReport({ lessonId: 1, threads, students: [improvedStudent()] })
    assert.ok(html.includes('<button type="button" class="pick" data-level="2" aria-pressed="false">5<span class="pick-level">L2</span></button>'))
    assert.ok(html.includes('<button type="button" class="pick" data-level="2" aria-pressed="true">6<span class="pick-level">L2</span></button>'))
    assert.ok(html.includes('<button type="button" class="pick" data-level="3" aria-pressed="false">7<span class="pick-level">L3</span></button>'))
})

test('a student has a what-went-well view and an improvements view for the picked mark', () => {
    const html = renderAggregatorReport({ lessonId: 1, threads, students: [improvedStudent()] })
    assert.ok(html.includes('<button type="button" class="view-tab" data-view="strengths" aria-pressed="true">What went well</button>'))
    assert.ok(html.includes('<button type="button" class="view-tab" data-view="improvements" aria-pressed="false">Improvements to L3</button>'))
    assert.ok(html.includes('<div class="view" data-view="strengths">'))
    assert.ok(html.includes('<div class="view" data-view="improvements" hidden>'))
    // What went well shows what works, and nothing on improving.
    assert.ok(html.includes('Best example · <span class="best-keys">a</span>'))
    assert.ok(html.includes('You say clearly how he feels.'))
})

test('each change is shown in place as an addition: the student\'s words kept, only removed words struck through', () => {
    const html = renderAggregatorReport({ lessonId: 1, threads, students: [improvedStudent()] })
    assert.ok(html.includes('<div class="target" data-from-level="2" data-label="Improvements to L3">'))
    assert.match(html, /<span class="change" data-threads="0"[^>]*>Yusuf is <del class="cut">scared<\/del><ins class="add">&lt;b&gt;terrified&lt;\/b&gt;, as the sea overwhelms him<\/ins>\.<\/span><a class="marker" href="#s0-t2-c1"/)
    assert.match(html, /<span class="change" data-threads="0 1"[^>]*>This is effective<ins class="add"> because the reader shares his panic<\/ins>\.<\/span>/)
    // Untouched text stays exactly as the student wrote it.
    assert.ok(html.includes(' The verb tilted shows danger. '))
    assert.match(html, /<li id="s0-t2-c1"/)
    assert.match(html, /<p class="change-diff">Yusuf is <del class="cut">scared<\/del><ins class="add">/)
    // How much of the student's wording each change keeps, and overall.
    assert.ok(html.includes("Keeps 67% of the student's words"))
    assert.ok(html.includes("Keeps 100% of the student's words"))
    assert.ok(html.includes("2 changes · 83% of the student's words kept"))
    assert.ok(html.includes('Why: Explains &lt;i&gt;why&lt;/i&gt; he is afraid.'))
    assert.ok(html.includes('1 change dropped'))
})

test('a failed target says so, and the higher band\'s target starts hidden', () => {
    const html = renderAggregatorReport({ lessonId: 1, threads, students: [improvedStudent()] })
    assert.ok(html.includes('<div class="target" data-from-level="3" data-label="Improvements to L4" hidden>'))
    assert.ok(html.includes('Improvements to L4 failed: HTTP &lt;500&gt;'))
})

test('starting at a higher-band mark shows that band\'s improvements first', () => {
    const html = renderAggregatorReport({ lessonId: 1, threads, students: [improvedStudent('6–8 (mid 7)')] })
    assert.ok(html.includes('aria-pressed="false">Improvements to L4</button>'))
    assert.ok(html.includes('<div class="target" data-from-level="2" data-label="Improvements to L3" hidden>'))
    assert.ok(html.includes('<div class="target" data-from-level="3" data-label="Improvements to L4">'))
})

test('at the top band the improvements view gives the reason, and older batches have no picker or views', () => {
    const top = improvedStudent('13–15 (mid 14)', {
        status: 'skipped', reason: 'No band above the Luna range', targets: undefined,
        mark_options: [{ mark: 13, level: 5 }, { mark: 14, level: 5 }, { mark: 15, level: 5 }],
    })
    const html = renderAggregatorReport({ lessonId: 1, threads, students: [top] })
    assert.ok(html.includes('No band above the Luna range'))
    assert.ok(html.includes('class="pick"'))

    const older = improvedStudent()
    delete older.aggregation.improvements
    const plain = renderAggregatorReport({ lessonId: 1, threads, students: [older] })
    assert.equal(plain.includes('class="pick"'), false)
    assert.equal(plain.includes('class="view-tab"'), false)
})

test('a change outside the essay or overlapping another is not drawn', () => {
    const student = improvedStudent()
    student.aggregation.improvements.targets[0].changes.push(
        { original: 'x', start: 500, end: 501, thread_keys: ['a'], improved: 'y', reason: 'z' },
        { original: 'scared', start: 9, end: 15, thread_keys: ['a'], improved: 'afraid', reason: 'z' },
    )
    const html = renderAggregatorReport({ lessonId: 1, threads, students: [student] })
    assert.equal((html.match(/<span class="change" /g) ?? []).length, 2)
})

