import test from 'node:test'
import assert from 'node:assert/strict'

process.env.JWT_SECRET ??= 'test-secret'
process.env.PASSWORD_PEPPER ??= 'test-pepper'
process.env.EMAIL_PEPPER ??= 'test-pepper'
process.env.SQL_SERVER ??= 'localhost'
process.env.SQL_DATABASE ??= 'test'

const { classFeedbackSource, classFeedbackHash, classFeedbackText, classFeedbackPoints, classFeedbackSkills,
        storedFeedback, runClassFeedback } = await import('../src/services/classFeedback.js')
const { classFeedbackRoute, makeClassFeedbackRoute } = await import('../src/routes/classFeedback.js')
const { LimitError } = await import('../src/services/limits.js')

const ocr = {
  structured_scheme: JSON.stringify({ questions: [{
    question_number: 'Question 4', description: 'Evaluate the effect', marks: 15,
    assessment_objectives: [{ name: 'AO4', descriptors: ['Judgements about the text'] }],
  }] }),
  selected_question_index: 0,
  confirmed_question_text: 'How successfully is fear created?',
}

// Made-up essays, not real student work. A stored Luna result whose middle
// mark (6) is in Level 2, with improvements to Level 3 and, for the range's
// other level, to Level 4, and a comment on each skill: Analysis its
// strongest, Judgement its weakest.
const change = (original, improved, threadKeys = ['a'], reason = 'Develops the point.') =>
  ({ start: 0, end: original.length, original, improved, threadKeys, reason })

function luna(studentId, changes, overrides = {}) {
  return {
    student_id: studentId,
    student_grade: JSON.stringify({ score: 6, maxScore: 15 }),
    final_result: JSON.stringify({
      status: 'complete', markingRoute: 'luna', result: { score: 6, maxScore: 15 },
      luna: {
        lowMark: 5, midMark: 6, highMark: 7, maxMark: 15,
        markOptions: [{ mark: 5, level: 2 }, { mark: 6, level: 2 }, { mark: 7, level: 3 }],
        skills: [{ key: 'a', label: 'Analysis' }, { key: 'b', label: 'Judgement' }],
        quoteSkills: [],
        improvements: { status: 'complete', targets: [
          { fromLevel: 2, toLevel: 3, marks: '5–6', status: 'complete', dropped: 0, changes },
          { fromLevel: 3, toLevel: 4, marks: '7', status: 'complete', dropped: 0,
            changes: [change('Level 3 text.', 'Level 4 text.')] },
        ] },
      },
      threadComments: [
        { threadKey: 'a', label: 'Analysis', relativePosition: 'strongest', comment: 'Explains effects clearly.' },
        { threadKey: 'b', label: 'Judgement', relativePosition: 'weakest', comment: 'Judgements are brief.' },
      ],
      ...overrides,
    }),
  }
}

const ROWS = [
  luna(2, [change('It is scary.', 'It is scary because he is alone.')]),
  luna(1, [change('The verb tilted shows danger.', 'The verb tilted shows danger, as if the boat could capsize.'),
           change('He is sad.', 'He is sad, which shows his helplessness.', ['a', 'b'], 'Adds a judgement.')]),
]
const SOURCE = classFeedbackSource(ocr, ROWS)
const HASH = classFeedbackHash(SOURCE)

// Two or three questions that build on each other, about the students' writing.
const QUESTIONS = [
  'What does your quotation actually show?',
  'Which word in it does the most work, and why?',
  'How does that link back to your argument?',
]
// What the AI service returns: references to the essays and changes it was
// sent, and a sentence for each skill.
const RAW_POINTS = [{
  title: "Points aren't developed",
  essay_ids: ['e1', 'e2'], example_change_id: 'c1', questions: QUESTIONS,
}]
const RAW_SKILLS = [
  { key: 'b', summary: 'Judgements are stated rather than argued.' },
  { key: 'a', summary: 'Most students explain the effect of the words they pick.' },
]
const RAW = { points: RAW_POINTS, skills: RAW_SKILLS }
const POINT = {
  title: "Points aren't developed",
  count: 2,
  example: { original: 'The verb tilted shows danger.',
             improved: 'The verb tilted shows danger, as if the boat could capsize.' },
  questions: QUESTIONS,
}
// The skills as saved and shown: strongest for the class first, with the
// mark scheme's names.
const SKILLS = [
  { key: 'a', label: 'Analysis', summary: 'Most students explain the effect of the words they pick.' },
  { key: 'b', label: 'Judgement', summary: 'Judgements are stated rather than argued.' },
]
const SAVED = JSON.stringify({ points: [POINT], skills: SKILLS })

function reply() {
  return {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this },
    json(value) { this.body = value; return this },
  }
}

// Lets the background generation run to the end: the fakes use no timers.
const settle = () => new Promise(resolve => setImmediate(resolve))

// A lesson ready for class feedback. The fake lesson row behaves like the
// claim, save and fail statements in lessonDb (checked against SQL Server
// separately). generate is called through `answer`.
function lesson({ answer = async () => RAW, row = {}, rows = ROWS, limited = null } = {}) {
  const state = { class_feedback_hash: null, class_feedback_text: null,
    class_feedback_status: null, class_feedback_pending_hash: null, ...row }
  const calls = { found: 0, generated: 0, saved: [], failed: [], sources: [] }
  const lessonDb = {
    findLesson: async () => { calls.found += 1; return { active_count: 0, session_status: 'feedback_ready' } },
    getOcrText: async () => ocr,
    getClassFeedback: async () => ({ ...state }),
    claimClassFeedback: async (_lesson, _teacher, hash, retry) => {
      const cached = state.class_feedback_hash === hash && state.class_feedback_text
      const held = state.class_feedback_pending_hash === hash && (state.class_feedback_status === 'generating'
        || (state.class_feedback_status === 'failed' && !retry))
      if ((cached && !retry) || held) return { claimed: false }
      // At the limit the claim is rolled back: nothing about the lesson changes.
      if (limited) return { claimed: false, limited }
      Object.assign(state, { class_feedback_status: 'generating', class_feedback_pending_hash: hash })
      return { claimed: true }
    },
    saveClassFeedback: async (_lesson, _teacher, hash, points) => {
      if (state.class_feedback_status !== 'generating' || state.class_feedback_pending_hash !== hash) return false
      Object.assign(state, { class_feedback_hash: hash, class_feedback_text: points,
        class_feedback_status: null, class_feedback_pending_hash: null })
      calls.saved.push(points)
      return true
    },
    failClassFeedback: async (_lesson, _teacher, hash) => {
      if (state.class_feedback_status !== 'generating' || state.class_feedback_pending_hash !== hash) return false
      state.class_feedback_status = 'failed'
      calls.failed.push(hash)
      return true
    },
  }
  return {
    state, calls,
    deps: {
      lessonDb,
      markingDb: { getResults: async () => rows },
      generate: async source => { calls.generated += 1; calls.sources.push(source); return answer(source) },
    },
  }
}

async function post(deps, ...bodyArg) {
  // An explicit body: undefined must reach the route, not fall back to {}.
  const body = bodyArg.length ? bodyArg[0] : {}
  const res = reply()
  let error = null
  await makeClassFeedbackRoute(deps)({ params: { lessonId: '4' }, body, user: { id: 7 } }, res,
    err => { error = err })
  if (error) throw error
  return res
}

test('the source is each essay\'s improvements to the band above its middle mark, anonymous', () => {
  assert.equal(SOURCE.question, 'How successfully is fear created?')
  assert.match(SOURCE.scheme, /Judgements about the text/)
  // Ordered by student, numbered e1, e2 and c1, c2, c3 across the class.
  assert.deepEqual(SOURCE.essays, [
    { id: 'e1', from_level: 2, to_level: 3, changes: [
      { id: 'c1', original: 'The verb tilted shows danger.',
        improved: 'The verb tilted shows danger, as if the boat could capsize.',
        skills: ['Analysis'], reason: 'Develops the point.' },
      { id: 'c2', original: 'He is sad.', improved: 'He is sad, which shows his helplessness.',
        skills: ['Analysis', 'Judgement'], reason: 'Adds a judgement.' },
    ] },
    { id: 'e2', from_level: 2, to_level: 3, changes: [
      { id: 'c3', original: 'It is scary.', improved: 'It is scary because he is alone.',
        skills: ['Analysis'], reason: 'Develops the point.' },
    ] },
  ])
  // Every Luna essay's comment on each skill, strongest for the class first.
  assert.deepEqual(SOURCE.skills, [
    { key: 'a', label: 'Analysis', comments: [
      { position: 'strongest', comment: 'Explains effects clearly.' },
      { position: 'strongest', comment: 'Explains effects clearly.' },
    ] },
    { key: 'b', label: 'Judgement', comments: [
      { position: 'weakest', comment: 'Judgements are brief.' },
      { position: 'weakest', comment: 'Judgements are brief.' },
    ] },
  ])
  assert.ok(!JSON.stringify(SOURCE).includes('student_id'))
  assert.ok(!JSON.stringify(SOURCE).includes('Level 4 text'))
})

test('the same class gives the same hash whatever order the database returns it in', () => {
  assert.equal(classFeedbackHash(classFeedbackSource(ocr, [...ROWS].reverse())), HASH)
  assert.equal(HASH.length, 64)
})

test('essays without usable improvements are left out', () => {
  const left = [
    { student_id: 3, student_grade: '{}', final_result: JSON.stringify({ status: 'complete', result: {} }) },
    luna(4, [], {}),
    luna(5, [change('a', 'b')], { status: 'failed' }),
    { ...luna(6, [change('a', 'b')]), final_result: JSON.stringify({
      ...JSON.parse(luna(6, [change('a', 'b')]).final_result),
      luna: { ...JSON.parse(luna(6, [change('a', 'b')]).final_result).luna, improvements: { status: 'failed' } } }) },
  ]
  assert.deepEqual(classFeedbackSource(ocr, left).essays, [])
})

test('points are checked against the source, counted and given their example in code', () => {
  assert.deepEqual(classFeedbackPoints(RAW_POINTS, SOURCE), [POINT])
  const [point] = classFeedbackPoints([{ ...RAW_POINTS[0], essay_ids: ['e1', 'e1', 'e9', 'e2'], example_change_id: 'c3' }], SOURCE)
  assert.equal(point.count, 2)
  assert.deepEqual(point.example, { original: 'It is scary.', improved: 'It is scary because he is alone.' })
})

test('a point needs two real essays, real text and a question; an example from elsewhere is left off', () => {
  assert.deepEqual(classFeedbackPoints([{ ...RAW_POINTS[0], essay_ids: ['e1', 'e9'] }], SOURCE), [])
  assert.deepEqual(classFeedbackPoints([{ ...RAW_POINTS[0], title: 'x'.repeat(61) }], SOURCE), [])
  assert.deepEqual(classFeedbackPoints([{ ...RAW_POINTS[0], title: 'It matches ao4-3a.' }], SOURCE), [])
  assert.equal(classFeedbackPoints([{ ...RAW_POINTS[0], example_change_id: 'c99' }], SOURCE)[0].example, null)
  assert.equal(classFeedbackPoints([{ ...RAW_POINTS[0], essay_ids: ['e2', 'e1'], example_change_id: 'c2' }], SOURCE)[0]
    .example.original, 'He is sad.')
  assert.equal(classFeedbackPoints(Array(5).fill(RAW_POINTS[0]), SOURCE).length, 3)
  assert.deepEqual(classFeedbackPoints('not a list', SOURCE), [])
})

test('a point needs two or three questions that are questions; a fourth is cut', () => {
  for (const questions of [QUESTIONS.slice(0, 1), ['Think harder.', QUESTIONS[1]], [QUESTIONS[0], `${'x'.repeat(160)}?`],
    [QUESTIONS[0], ''], 'What now?', undefined, [QUESTIONS[0], 7]]) {
    assert.deepEqual(classFeedbackPoints([{ ...RAW_POINTS[0], questions }], SOURCE), [], JSON.stringify(questions))
  }
  assert.deepEqual(classFeedbackPoints([{ ...RAW_POINTS[0], questions: QUESTIONS.slice(0, 2) }], SOURCE)[0].questions,
    QUESTIONS.slice(0, 2))
  assert.deepEqual(classFeedbackPoints([{ ...RAW_POINTS[0], questions: [...QUESTIONS, 'And then?'] }], SOURCE)[0].questions,
    QUESTIONS)
})

test('the model\'s wording is cleaned; the example is the students\' own words, never sentence-filtered', () => {
  const [point] = classFeedbackPoints([{ ...RAW_POINTS[0],
    title: '<b>Points</b> stop\u0007 short',
    questions: ['What could you add after each point? It matches ao4-3a.', QUESTIONS[1]] }], SOURCE)
  assert.equal(point.title, 'Points stop short')
  assert.deepEqual(point.questions, ['What could you add after each point?', QUESTIONS[1]])
  assert.equal(point.example.improved, 'The verb tilted shows danger, as if the boat could capsize.')
})

test('stored feedback is read back checked and cleaned; anything else is nothing', () => {
  assert.deepEqual(storedFeedback(SAVED), { points: [POINT], skills: SKILLS })
  const tagged = storedFeedback(JSON.stringify({ points: [{ ...POINT, title: '<i>Points</i> stop short' }],
    skills: [{ ...SKILLS[0], summary: '<b>Most</b> explain effects.' }, SKILLS[1]] }))
  assert.equal(tagged.points[0].title, 'Points stop short')
  assert.equal(tagged.skills[0].summary, 'Most explain effects.')
  const singleQuestion = { title: POINT.title, count: 2, example: null, question: 'Why?' }
  for (const bad of ['Limited judgement holds the class back.', '{}', '[{"title":1}]', null,
    JSON.stringify([POINT]), JSON.stringify({ points: [singleQuestion], skills: SKILLS })]) {
    assert.deepEqual(storedFeedback(bad), { points: [], skills: [] }, String(bad))
  }
})

test('stored skills with anything unusable are dropped, and the points kept', () => {
  for (const skills of [undefined, 'x', [{ ...SKILLS[0], summary: '' }, SKILLS[1]],
    [{ ...SKILLS[0], label: 7 }, SKILLS[1]], [{ ...SKILLS[0], summary: 'x'.repeat(201) }, SKILLS[1]]]) {
    assert.deepEqual(storedFeedback(JSON.stringify({ points: [POINT], skills })), { points: [POINT], skills: [] },
      JSON.stringify(skills))
  }
})

// A Luna essay with its own comments and best quotes, for the ranking.
function commented(studentId, positions, quotes = []) {
  const row = luna(studentId, [change('It is scary.', 'It is scary because he is alone.')])
  const final = JSON.parse(row.final_result)
  final.threadComments = Object.entries(positions).map(([threadKey, relativePosition]) => ({
    threadKey, label: threadKey, relativePosition, comment: `Comment on ${threadKey}.` }))
  final.result.evidence = quotes.map(([, descriptorIds], index) => ({ evidenceId: `q${index}`, descriptorIds }))
  final.luna.quoteSkills = quotes.map(([threadKeys], index) => ({ evidenceId: `q${index}`, threadKeys }))
  final.luna.skills = [{ key: 'a', label: 'Analysis' }, { key: 'b', label: 'Judgement' }, { key: 'c', label: 'References' }]
  return { ...row, final_result: JSON.stringify(final) }
}

test('skills are ranked in code: strongest less weakest, then the levels reached, then the scheme', () => {
  const rank = rows => classFeedbackSource(ocr, rows).skills.map(skill => skill.key)
  assert.deepEqual(rank([
    commented(1, { a: 'weakest', b: 'strongest', c: 'middle' }),
    commented(2, { a: 'joint_weakest', b: 'joint_strongest', c: 'joint_weakest' }),
  ]), ['b', 'c', 'a'])
  // a and c tie on positions; c's best quotes reached higher levels.
  assert.deepEqual(rank([
    commented(1, { a: 'middle', b: 'strongest', c: 'middle' }, [[['c'], ['ao4-3x']], [['a'], ['ao4-2y']]]),
    commented(2, { a: 'similar', b: 'similar', c: 'similar' }),
  ]), ['b', 'c', 'a'])
  // A full tie keeps the mark scheme's order.
  assert.deepEqual(rank([commented(1, { a: 'similar', b: 'similar', c: 'similar' }),
    commented(2, { a: 'similar', b: 'similar', c: 'similar' })]), ['a', 'b', 'c'])
})

test('the skills carry every essay\'s comment, anonymous; none without comments', () => {
  const [first] = classFeedbackSource(ocr, [commented(2, { a: 'weakest', b: 'strongest', c: 'middle' }),
    commented(1, { a: 'strongest', b: 'weakest', c: 'middle' })]).skills
  // All tie, so the scheme's order; comments in student order (1, then 2).
  assert.deepEqual(first, { key: 'a', label: 'Analysis', comments: [
    { position: 'strongest', comment: 'Comment on a.' }, { position: 'weakest', comment: 'Comment on a.' }] })
  const silent = ROWS.map(row => ({ ...row, final_result: JSON.stringify({
    ...JSON.parse(row.final_result), threadComments: undefined }) }))
  assert.deepEqual(classFeedbackSource(ocr, silent).skills, [])
})

test('skill sentences come back in the ranked order with the scheme\'s names, or not at all', () => {
  assert.deepEqual(classFeedbackSkills(RAW_SKILLS, SOURCE), SKILLS)
  // The model's own names are never used; unknown skills are ignored.
  assert.deepEqual(classFeedbackSkills([...RAW_SKILLS.map(item => ({ ...item, label: 'Other' })),
    { key: 'z', summary: 'Z.' }], SOURCE), SKILLS)
  for (const bad of [RAW_SKILLS.slice(0, 1), [...RAW_SKILLS, RAW_SKILLS[0]],
    [{ ...RAW_SKILLS[0], summary: '' }, RAW_SKILLS[1]], [{ ...RAW_SKILLS[0], summary: 'x'.repeat(201) }, RAW_SKILLS[1]],
    [{ ...RAW_SKILLS[0], summary: 'It matches ao4-3a.' }, RAW_SKILLS[1]], 'not a list', undefined]) {
    assert.deepEqual(classFeedbackSkills(bad, SOURCE), [], JSON.stringify(bad))
  }
  assert.equal(classFeedbackSkills([{ key: 'a', summary: '<b>Most</b> explain\u0007 effects.' },
    RAW_SKILLS[0]], SOURCE)[0].summary, 'Most explain effects.')
})

test('unusable skill sentences leave the points saved and shown, without the skills', async () => {
  const { deps, calls } = lesson({ answer: async () => ({ points: RAW_POINTS, skills: [] }) })
  await post(deps)
  await settle()
  assert.deepEqual((await post(deps)).body, { status: 'complete', points: [POINT], skills: [], analyzedCount: 2 })
  assert.equal(calls.saved.length, 1)
})

test('points saved by an earlier version of class feedback regenerate: the version is in the cache key', async () => {
  // The hash as it was before versions: the source alone.
  const { createHash } = await import('node:crypto')
  const unversioned = createHash('sha256').update(JSON.stringify(SOURCE)).digest('hex')
  assert.notEqual(HASH, unversioned)
  const { deps, calls } = lesson({ row: { class_feedback_hash: unversioned,
    class_feedback_text: JSON.stringify([{ ...POINT, questions: undefined, question: 'Why?' }]) } })
  assert.deepEqual((await post(deps)).body, { status: 'preparing' })
  assert.equal(calls.generated, 1)
})

test('waits for active marking or a blind check before generating', async () => {
  const { deps, calls } = lesson()
  deps.lessonDb.findLesson = async () => ({ active_count: 1, session_status: 'processing' })
  assert.deepEqual((await post(deps)).body, { status: 'waiting' })
  deps.lessonDb.findLesson = async () => ({ active_count: 0, session_status: 'feedback_ready' })
  deps.blindPending = async () => [1]
  assert.deepEqual((await post(deps)).body, { status: 'waiting' })
  assert.equal(calls.generated, 0)
})

test('fewer than two essays with improvements is insufficient', async () => {
  const { deps, calls } = lesson({ rows: ROWS.slice(0, 1) })
  assert.deepEqual((await post(deps)).body, { status: 'insufficient' })
  assert.equal(calls.generated, 0)
})

test('the first request starts generation in the background and answers preparing at once', async () => {
  let finish
  const { deps, calls } = lesson({ answer: () => new Promise(resolve => { finish = resolve }) })
  assert.deepEqual((await post(deps)).body, { status: 'preparing' })
  assert.deepEqual(calls.sources, [SOURCE])

  // Asking again while it runs neither waits nor starts another call.
  assert.deepEqual((await post(deps)).body, { status: 'preparing' })
  assert.equal(calls.generated, 1)

  finish(RAW)
  await settle()
  assert.deepEqual((await post(deps)).body, { status: 'complete', points: [POINT], skills: SKILLS, analyzedCount: 2 })
  assert.deepEqual(calls.saved.map(saved => JSON.parse(saved)), [{ points: [POINT], skills: SKILLS }])
  assert.equal(calls.generated, 1)
})

test('cached points for these marks are returned without a model call, even on a retry', async () => {
  const { deps, calls } = lesson({ row: { class_feedback_hash: HASH, class_feedback_text: SAVED } })
  for (const body of [{}, { retry: true }]) {
    assert.deepEqual((await post(deps, body)).body, { status: 'complete', points: [POINT], skills: SKILLS, analyzedCount: 2 })
  }
  assert.equal(calls.generated, 0)
})

test('changed marks start a new generation; an old one-sentence cache is never shown', async () => {
  const { deps, calls } = lesson({ row: { class_feedback_hash: 'a'.repeat(64),
    class_feedback_text: 'Limited judgement holds the class back.' } })
  assert.deepEqual((await post(deps)).body, { status: 'preparing' })
  assert.equal(calls.generated, 1)
})

test('a failed generation is answered failed, without calling again, until the teacher retries', async () => {
  let fail = true
  const { deps, calls } = lesson({ answer: async () => {
    if (fail) throw new Error('AI class feedback returned HTTP 502')
    return RAW
  } })
  assert.deepEqual((await post(deps)).body, { status: 'preparing' })
  await settle()
  assert.deepEqual((await post(deps)).body, { status: 'failed' })
  assert.deepEqual((await post(deps)).body, { status: 'failed' })
  assert.equal(calls.generated, 1)

  fail = false
  assert.deepEqual((await post(deps, { retry: true })).body, { status: 'preparing' })
  await settle()
  assert.equal(calls.generated, 2)
  assert.deepEqual((await post(deps)).body, { status: 'complete', points: [POINT], skills: SKILLS, analyzedCount: 2 })
})

test('with no generations left this hour it answers limited, with when to try again, and calls nothing', async () => {
  const { deps, calls, state } = lesson({ limited: new LimitError('classFeedback', 700) })
  assert.deepEqual((await post(deps)).body, {
    status: 'limited',
    message: 'Class feedback can be generated 20 times an hour. Try again in 12 minutes.',
    retryAfterSeconds: 700,
  })
  await settle()
  assert.equal(calls.generated, 0)
  assert.equal(state.class_feedback_status, null)
})

test('points with nothing usable left count as failed and are not saved', async () => {
  const { deps, calls } = lesson({ answer: async () => ({ points: [{ ...RAW_POINTS[0], essay_ids: ['e1'] }],
    skills: RAW_SKILLS }) })
  await post(deps)
  await settle()
  assert.deepEqual((await post(deps)).body, { status: 'failed' })
  assert.deepEqual(calls.saved, [])
  assert.deepEqual(calls.failed, [HASH])
})

test('a cached value with nothing usable left can be retried', async () => {
  const unusable = lesson({ row: { class_feedback_hash: HASH, class_feedback_text: 'not json' } })
  assert.deepEqual((await post(unusable.deps)).body, { status: 'failed' })
  assert.deepEqual((await post(unusable.deps, { retry: true })).body, { status: 'preparing' })
  assert.equal(unusable.calls.generated, 1)
})

test('a background failure that cannot even be recorded never escapes as an unhandled rejection', async () => {
  const lessonDb = {
    saveClassFeedback: async () => { throw new Error('SQL down') },
    failClassFeedback: async () => { throw new Error('SQL down') },
  }
  await runClassFeedback({ lessonDb, generate: async () => RAW }, 4, 7, HASH, SOURCE)
  await runClassFeedback({ lessonDb, generate: async () => { throw new Error('HTTP 502') } }, 4, 7, HASH, SOURCE)
})

test('a request without a JSON object body, or with anything but retry, is refused before anything is read', async () => {
  // express.json() leaves req.body undefined for a form or text/plain post.
  for (const body of [undefined, null, 'x=1', [], { retry: 'yes' }, { lessonId: 5 }]) {
    const { deps, calls } = lesson()
    const res = await post(deps, body)
    assert.equal(res.statusCode, 400, JSON.stringify(body))
    assert.deepEqual(res.body, { error: 'Invalid request' })
    assert.equal(calls.found, 0)
  }
})

test('the mounted route runs inputSecurity before the handler', async () => {
  const { deps, calls } = lesson()
  const res = reply()
  const req = { params: { lessonId: '4' }, body: JSON.parse('{"__proto__": {"x": 1}}'), user: { id: 7 } }
  for (const handler of classFeedbackRoute(deps)) {
    let next = false
    await handler(req, res, err => { if (err) throw err; next = true })
    if (!next) break
  }
  assert.equal(res.statusCode, 400)
  assert.equal(calls.found, 0)
})

test('classFeedbackText strips tags and control characters and drops internal sentences', () => {
  assert.equal(classFeedbackText('  Students <script>x</script>describe\u0000 fear. ', 200), 'Students xdescribe fear.')
  assert.equal(classFeedbackText('Students describe fear. The specialist agreed.', 200), 'Students describe fear.')
  assert.equal(classFeedbackText('Reaching Level 3 needs developed judgement.', 200),
    'Reaching Level 3 needs developed judgement.')
  assert.equal(classFeedbackText(undefined, 200), '')
  assert.equal(classFeedbackText('x'.repeat(61), 60), '')
})
