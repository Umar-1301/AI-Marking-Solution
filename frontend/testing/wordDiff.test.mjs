// Run with: node --test frontend/testing/wordDiff.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { keptWords, percentKept, wordDiff } from '../src/utils/wordDiff.js'

test("a word diff keeps the student's words, adds new ones, and cuts only what is removed", () => {
    assert.deepEqual(wordDiff('This is effective.', 'This is effective because it unsettles the reader.'), [
        { type: 'same', text: 'This is effective' },
        { type: 'add', text: ' because it unsettles the reader' },
        { type: 'same', text: '.' },
    ])
    assert.deepEqual(wordDiff('The sea is scary.', 'The sea is frightening.'), [
        { type: 'same', text: 'The sea is ' }, { type: 'cut', text: 'scary' },
        { type: 'add', text: 'frightening' }, { type: 'same', text: '.' },
    ])
})

test('a single shared word between two edits is folded into one replacement rather than left stranded', () => {
    assert.deepEqual(wordDiff('a b c', 'x b y'), [{ type: 'cut', text: 'a b c' }, { type: 'add', text: 'x b y' }])
})

test('removed words keep their spaces', () => {
    assert.deepEqual(wordDiff('it is a sense of fear here', 'it is an unsettling pause here'), [
        { type: 'same', text: 'it is ' }, { type: 'cut', text: 'a sense of fear' },
        { type: 'add', text: 'an unsettling pause' }, { type: 'same', text: ' here' },
    ])
})

test("the kept share counts the student's words a change keeps", () => {
    const words = keptWords(wordDiff('Yusuf is scared.', 'Yusuf is terrified, as the sea overwhelms him.'))
    assert.deepEqual(words, { kept: 2, total: 3 })
    assert.equal(percentKept(words), 67)
    assert.equal(percentKept({ kept: 0, total: 0 }), 100)
})
