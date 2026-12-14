import test from 'node:test'
import assert from 'node:assert/strict'

process.env.JWT_SECRET ??= 'test-secret'
process.env.PASSWORD_PEPPER ??= 'test-pepper'
process.env.EMAIL_PEPPER ??= 'test-pepper'
process.env.SQL_SERVER ??= 'localhost'
process.env.SQL_DATABASE ??= 'test'

const { classFeedbackSource, classFeedbackHash, classFeedbackText, runClassFeedback } =
  await import('../src/services/classFeedback.js')
const { classFeedbackRoute, makeClassFeedbackRoute } = await import('../src/routes/classFeedback.js')

const ocr = {
  structured_scheme: JSON.stringify({ questions: [{
    question_number: 'Question 4', description: 'Evaluate the effect', marks: 15,
    assessment_objectives: [{ name: 'AO4', descriptors: ['Judgements about the text'] }],
  }] }),
  selected_question_index: 0,
  confirmed_question_text: 'How successfully is fear created?',
}

const marked = (studentId, feedback) => ({
  student_id: studentId,
  student_grade: JSON.stringify({ score: 5, maxScore: 15, summary: 'A basic comment.' }),
  final_result: JSON.stringify({ status: 'complete',
    result: { score: 5, maxScore: 15 },
    threadComments: [{ label: 'Judgement', comment: feedback }],
  }),
})

const ROWS = [marked(1, 'Limited judgement.'), marked(2, 'Judgements lack depth.')]
const HASH = classFeedbackHash(classFeedbackSource(ocr, ROWS))
const SUMMARY = 'Limited judgement holds many answers back.'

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
function lesson({ answer = async () => SUMMARY, row = {} } = {}) {
  const state = { class_feedback_hash: null, class_feedback_text: null,
    class_feedback_status: null, class_feedback_pending_hash: null, ...row }
  const calls = { found: 0, generated: 0, saved: [], failed: [] }
  const lessonDb = {
    findLesson: async () => { calls.found += 1; return { active_count: 0, session_status: 'feedback_ready' } },
    getOcrText: async () => ocr,
    getClassFeedback: async () => ({ ...state }),
    claimClassFeedback: async (_lesson, _teacher, hash, retry) => {
      const cached = state.class_feedback_hash === hash && state.class_feedback_text
      const held = state.class_feedback_pending_hash === hash && (state.class_feedback_status === 'generating'
        || (state.class_feedback_status === 'failed' && !retry))
      if ((cached && !retry) || held) return false
      Object.assign(state, { class_feedback_status: 'generating', class_feedback_pending_hash: hash })
      return true
    },
    saveClassFeedback: async (_lesson, _teacher, hash, summary) => {
      if (state.class_feedback_status !== 'generating' || state.class_feedback_pending_hash !== hash) return false
      Object.assign(state, { class_feedback_hash: hash, class_feedback_text: summary,
        class_feedback_status: null, class_feedback_pending_hash: null })
      calls.saved.push(summary)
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
      markingDb: { getResults: async () => ROWS },
      generate: async source => { calls.generated += 1; return answer(source) },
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

test('source contains the question, scheme and anonymous per-script feedback', () => {
  const source = classFeedbackSource(ocr, [
    marked(1, 'Judgement is limited.'), marked(2, 'Judgement needs more depth.'),
  ])
  assert.equal(source.question, 'How successfully is fear created?')
  assert.match(source.scheme, /Judgements about the text/)
  assert.equal(source.scripts.length, 2)
  assert.deepEqual(source.scripts[0].skill_feedback,
    [{ skill: 'Judgement', feedback: 'Judgement is limited.' }])
  assert.ok(!JSON.stringify(source).includes('student_id'))
  assert.equal(HASH.length, 64)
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

test('the first request starts generation in the background and answers preparing at once', async () => {
  let finish
  const { deps, calls } = lesson({ answer: () => new Promise(resolve => { finish = resolve }) })
  assert.deepEqual((await post(deps)).body, { status: 'preparing' })
  assert.equal(calls.generated, 1)

  // Asking again while it runs neither waits nor starts another call.
  assert.deepEqual((await post(deps)).body, { status: 'preparing' })
  assert.equal(calls.generated, 1)

  finish(SUMMARY)
  await settle()
  assert.deepEqual((await post(deps)).body, { status: 'complete', summary: SUMMARY, analyzedCount: 2 })
  assert.deepEqual(calls.saved, [SUMMARY])
  assert.equal(calls.generated, 1)
})

test('a cached takeaway for these marks is returned without a model call, even on a retry', async () => {
  const { deps, calls } = lesson({ row: { class_feedback_hash: HASH, class_feedback_text: SUMMARY } })
  for (const body of [{}, { retry: true }]) {
    assert.deepEqual((await post(deps, body)).body, { status: 'complete', summary: SUMMARY, analyzedCount: 2 })
  }
  assert.equal(calls.generated, 0)
})

test('changed marks start a new generation', async () => {
  const { deps, calls } = lesson({ row: { class_feedback_hash: 'a'.repeat(64), class_feedback_text: SUMMARY } })
  assert.deepEqual((await post(deps)).body, { status: 'preparing' })
  assert.equal(calls.generated, 1)
})

test('a failed generation is answered failed, without calling again, until the teacher retries', async () => {
  let fail = true
  const { deps, calls } = lesson({ answer: async () => {
    if (fail) throw new Error('AI class feedback returned HTTP 502')
    return SUMMARY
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
  assert.deepEqual((await post(deps)).body, { status: 'complete', summary: SUMMARY, analyzedCount: 2 })
})

test('the takeaway is cleaned before it is saved or shown', async () => {
  const { deps, calls } = lesson({ answer: async () =>
    '<b>Limited</b> judgement\u0007 holds the class back. It matches ao4-3a.' })
  await post(deps)
  await settle()
  assert.equal((await post(deps)).body.summary, 'Limited judgement holds the class back.')
  assert.deepEqual(calls.saved, ['Limited judgement holds the class back.'])
})

test('a takeaway with nothing usable left counts as failed and is not saved', async () => {
  const { deps, calls } = lesson({ answer: async () => 'It matches ao4-2a.' })
  await post(deps)
  await settle()
  assert.deepEqual((await post(deps)).body, { status: 'failed' })
  assert.deepEqual(calls.saved, [])
  assert.deepEqual(calls.failed, [HASH])
})

test('a cached takeaway is cleaned on the way out; one with nothing usable left can be retried', async () => {
  const { deps, calls } = lesson({ row: { class_feedback_hash: HASH,
    class_feedback_text: '<i>Judgement</i> holds the class back.' } })
  assert.equal((await post(deps)).body.summary, 'Judgement holds the class back.')
  assert.equal(calls.generated, 0)

  const unusable = lesson({ row: { class_feedback_hash: HASH, class_feedback_text: 'It matches ao4-2a.' } })
  assert.deepEqual((await post(unusable.deps)).body, { status: 'failed' })
  assert.deepEqual((await post(unusable.deps, { retry: true })).body, { status: 'preparing' })
  assert.equal(unusable.calls.generated, 1)
})

test('a background failure that cannot even be recorded never escapes as an unhandled rejection', async () => {
  const lessonDb = {
    saveClassFeedback: async () => { throw new Error('SQL down') },
    failClassFeedback: async () => { throw new Error('SQL down') },
  }
  await runClassFeedback({ lessonDb, generate: async () => SUMMARY }, 4, 7, HASH, {})
  await runClassFeedback({ lessonDb, generate: async () => { throw new Error('HTTP 502') } }, 4, 7, HASH, {})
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
  assert.equal(classFeedbackText('  Students <script>x</script>describe\u0000 fear. '), 'Students xdescribe fear.')
  assert.equal(classFeedbackText('Students describe fear. The specialist agreed.'), 'Students describe fear.')
  assert.equal(classFeedbackText('Reaching Level 3 needs developed judgement.'),
    'Reaching Level 3 needs developed judgement.')
  assert.equal(classFeedbackText(undefined), '')
  assert.equal(classFeedbackText('x'.repeat(351)), '')
})
