// The two mobile rules (utils/viewQueries.js) and index.css using them:
// the mobile LOOK for any window up to iPad width, and the mobile FEATURES
// (the upload-focused app) only for phones and touch tablets.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { COMPACT_VIEW_QUERY, MOBILE_LAYOUT_QUERY, mobileMenuLinks } from '../src/utils/viewQueries.js'

const css = await readFile(new URL('../src/index.css', import.meta.url), 'utf8')

// Every top-level @media block: its query and the selectors inside it.
function mediaBlocks() {
  const blocks = []
  const lines = css.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const match = /^@media (.+) \{\s*$/.exec(lines[i])
    if (!match) continue
    let end = i + 1
    while (end < lines.length && lines[end] !== '}') end++
    blocks.push({ query: match[1], body: lines.slice(i + 1, end).join('\n'), line: i + 1 })
  }
  return blocks
}

const reducedMotion = query => query.split(', ').map(part => `${part} and (prefers-reduced-motion: reduce)`).join(', ')
const blockWith = selector => mediaBlocks().filter(block => block.body.includes(selector))

test('the look switches at iPad width for any window; the features only for phones and touch tablets', () => {
  assert.equal(MOBILE_LAYOUT_QUERY, '(max-width: 1024px), (max-width: 1400px) and (any-pointer: coarse)')
  assert.equal(COMPACT_VIEW_QUERY, '(max-width: 640px), (max-width: 1400px) and (any-pointer: coarse)')
})

test('every mobile block in index.css uses one of the two rules, nothing in between', () => {
  const allowed = new Set([MOBILE_LAYOUT_QUERY, COMPACT_VIEW_QUERY,
    reducedMotion(MOBILE_LAYOUT_QUERY), reducedMotion(COMPACT_VIEW_QUERY)])
  for (const block of mediaBlocks().filter(b => b.query.includes('any-pointer'))) {
    assert.ok(allowed.has(block.query), `line ${block.line}: ${block.query}`)
  }
})

test('the header, Home, Sessions and marking layout follow the look rule', () => {
  for (const selector of ['.mobile-header-menu {', '.home-sidebar,', '.sessions-grid', '.student-marking-row',
                          '.marking-header {', '.needs-check-banner {']) {
    const blocks = blockWith(selector).filter(b => b.query.includes('any-pointer') && !b.query.includes('reduced-motion'))
    assert.equal(blocks.length, 1, selector)
    assert.equal(blocks[0].query, MOBILE_LAYOUT_QUERY, selector)
  }
  const motion = blockWith('.mobile-header-menu,').filter(b => b.query.includes('reduced-motion'))
  assert.deepEqual(motion.map(b => b.query), [reducedMotion(MOBILE_LAYOUT_QUERY)])
})

test('what only phones and touch tablets get stays on the features rule', () => {
  // The camera, "results on desktop" instead of proceeding to feedback, and
  // the 760px page cap (Feedback and Review use .page on desktop).
  for (const selector of ['.mobile-camera-open {', '.marking-desktop-results-note {', '.page {']) {
    const blocks = blockWith(selector).filter(b => b.query.includes('any-pointer'))
    assert.equal(blocks.length, 1, selector)
    assert.equal(blocks[0].query, COMPACT_VIEW_QUERY, selector)
  }
})

test('the mobile menu offers Create Class wherever it can be opened', () => {
  assert.deepEqual(mobileMenuLinks(false), [
    { to: '/', label: 'Home', end: true },
    { to: '/marking-sessions', label: 'Sessions' },
    { to: '/create-class', label: 'Create Class' },
  ])
  // Phones and touch tablets can't open Create Class (App.jsx DesktopOnlyRoute).
  assert.deepEqual(mobileMenuLinks(true).map(link => link.label), ['Home', 'Sessions'])
})

test('the menu animation has a delay for every item, including Sign out after Create Class', () => {
  for (const n of [1, 2, 3, 4]) {
    assert.match(css, new RegExp(`\\.mobile-menu-link:nth-child\\(${n}\\) \\{\\s*transition-delay: \\d+ms;`), `item ${n}`)
  }
})
