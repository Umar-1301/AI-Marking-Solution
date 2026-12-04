// Run with: node --test frontend/testing/feedbackParts.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { feedbackParts } from '../src/utils/feedbackParts.js'

test('a two-sentence explanation splits into what works and how to improve; the summary is dropped', () => {
    assert.deepEqual(feedbackParts({
        summary: 'describes fear and helplessness theme.',
        explanation: 'You link the setting clearly to Yusuf\'s fear. Next, explain how the contrast with the calm sea builds that fear.',
    }), {
        works: 'You link the setting clearly to Yusuf\'s fear.',
        improve: 'Next, explain how the contrast with the calm sea builds that fear.',
    })
})

test('a full stop inside a quotation does not end the sentence', () => {
    assert.deepEqual(feedbackParts({
        summary: 'violent verb',
        explanation: 'You notice that "struck." is violent and say why it matters. Explain why the writer chose it at that moment.',
    }), {
        works: 'You notice that "struck." is violent and say why it matters.',
        improve: 'Explain why the writer chose it at that moment.',
    })
})

test('a sentence ending on a closing quotation mark still splits', () => {
    assert.deepEqual(feedbackParts({
        summary: 'precise word choice',
        explanation: 'You pick out the verb "struck." Say what it suggests about the sea.',
    }), {
        works: 'You pick out the verb "struck."',
        improve: 'Say what it suggests about the sea.',
    })
})

test('titles such as Mr. and abbreviations such as e.g. do not split a sentence', () => {
    assert.deepEqual(feedbackParts({
        summary: 'character comparison',
        explanation: 'You compare Mr. Birling with Sheila, e.g. their reactions to Eva. Explain what the contrast shows about responsibility.',
    }), {
        works: 'You compare Mr. Birling with Sheila, e.g. their reactions to Eva.',
        improve: 'Explain what the contrast shows about responsibility.',
    })
})

test('question and exclamation marks end sentences too', () => {
    assert.deepEqual(feedbackParts({
        summary: 'x',
        explanation: 'Your opening judgement is bold and clear! Can you sustain it in every paragraph?',
    }), {
        works: 'Your opening judgement is bold and clear!',
        improve: 'Can you sustain it in every paragraph?',
    })
})

test('anything after the first sentence belongs to how to improve', () => {
    assert.deepEqual(feedbackParts({
        summary: 'x',
        explanation: 'You track the shift in mood. Point to where the calm is set up. Then say how the change affects the reader.',
    }), {
        works: 'You track the shift in mood.',
        improve: 'Point to where the calm is set up. Then say how the change affects the reader.',
    })
})

test('a one-sentence explanation is the improvement, and the summary is what works', () => {
    assert.deepEqual(feedbackParts({
        summary: 'You pick out a precise phrase and link it to fear.',
        explanation: 'Explain how the technique works on the reader.',
    }), {
        works: 'You pick out a precise phrase and link it to fear.',
        improve: 'Explain how the technique works on the reader.',
    })
})

test('missing or repeated text never produces an empty or duplicate section', () => {
    assert.deepEqual(feedbackParts({ summary: '', explanation: 'Explain the effect.' }), { works: null, improve: 'Explain the effect.' })
    assert.deepEqual(feedbackParts({ summary: 'Clear point.', explanation: '' }), { works: 'Clear point.', improve: null })
    assert.deepEqual(feedbackParts({ summary: 'Same text.', explanation: 'Same text.' }), { works: 'Same text.', improve: null })
    assert.deepEqual(feedbackParts({}), { works: null, improve: null })
})
