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

// SPaG fixes: a word replaced by its own corrected spelling, capital letter
// or common mix-up, or a punctuation-only change, is a "fix", shown apart
// from words added or reworded to improve the answer.
test('corrected spellings are fixes, one per word', () => {
    assert.deepEqual(wordDiff('the writer was extremly succesful', 'the writer was extremely successful'), [
        { type: 'same', text: 'the writer was ' },
        { type: 'fix', from: 'extremly', to: 'extremely' },
        { type: 'same', text: ' ' },
        { type: 'fix', from: 'succesful', to: 'successful' },
    ])
    assert.deepEqual(wordDiff('he acheived it', 'he achieved it'), [
        { type: 'same', text: 'he ' }, { type: 'fix', from: 'acheived', to: 'achieved' }, { type: 'same', text: ' it' },
    ])
})

test('a fix inside a reworded passage is shown on its own, the rewording stays a change', () => {
    assert.deepEqual(wordDiff('he was extremly scared', 'he is extremely scared'), [
        { type: 'same', text: 'he ' },
        { type: 'cut', text: 'was' }, { type: 'add', text: 'is' },
        { type: 'same', text: ' ' },
        { type: 'fix', from: 'extremly', to: 'extremely' },
        { type: 'same', text: ' scared' },
    ])
})

test('punctuation swapped, added or removed on its own is a fix', () => {
    assert.deepEqual(wordDiff('Secondly. the phrase', 'Secondly, the phrase'), [
        { type: 'same', text: 'Secondly' }, { type: 'fix', from: '.', to: ',' }, { type: 'same', text: ' the phrase' },
    ])
    assert.deepEqual(wordDiff('In the extract the writer', 'In the extract, the writer'), [
        { type: 'same', text: 'In the extract' }, { type: 'fix', from: '', to: ',' }, { type: 'same', text: ' the writer' },
    ])
    assert.deepEqual(wordDiff('fear. and hope', 'fear and hope'), [
        { type: 'same', text: 'fear' }, { type: 'fix', from: '.', to: '' }, { type: 'same', text: ' and hope' },
    ])
})

test('capital letters and common mix-ups are fixes', () => {
    assert.deepEqual(wordDiff('when yusuf reaches', 'when Yusuf reaches'), [
        { type: 'same', text: 'when ' }, { type: 'fix', from: 'yusuf', to: 'Yusuf' }, { type: 'same', text: ' reaches' },
    ])
    assert.deepEqual(wordDiff('its clear', "it's clear"), [
        { type: 'fix', from: 'its', to: "it's" }, { type: 'same', text: ' clear' },
    ])
    assert.deepEqual(wordDiff('should of known', 'should have known'), [
        { type: 'same', text: 'should ' }, { type: 'fix', from: 'of', to: 'have' }, { type: 'same', text: ' known' },
    ])
    assert.deepEqual(wordDiff('there boat', 'their boat'), [
        { type: 'fix', from: 'there', to: 'their' }, { type: 'same', text: ' boat' },
    ])
})

test('different words, even similar short ones, stay changes, not fixes', () => {
    assert.deepEqual(wordDiff('his fingers felt air', 'his fingers fell air'), [
        { type: 'same', text: 'his fingers ' }, { type: 'cut', text: 'felt' },
        { type: 'add', text: 'fell' }, { type: 'same', text: ' air' },
    ])
    assert.deepEqual(wordDiff('fear and helpless', 'fear and helplessness'), [
        { type: 'same', text: 'fear and ' }, { type: 'cut', text: 'helpless' }, { type: 'add', text: 'helplessness' },
    ])
    // Words added with their own full stop are an improvement, not punctuation.
    assert.deepEqual(wordDiff('It is scary', 'It is scary. The sea traps him'), [
        { type: 'same', text: 'It is scary' }, { type: 'add', text: '. The sea traps him' },
    ])
})

test('a corrected word counts as kept: it is still the student\'s word', () => {
    assert.deepEqual(keptWords(wordDiff('the writer was extremly succesful', 'the writer was extremely successful')),
        { kept: 5, total: 5 })
    assert.deepEqual(keptWords(wordDiff('he was extremly scared', 'he is extremely scared')), { kept: 3, total: 4 })
    assert.deepEqual(keptWords(wordDiff('Secondly. the phrase', 'Secondly, the phrase')), { kept: 3, total: 3 })
})
