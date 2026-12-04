// A sentence ends at . ! or ? (plus any closing quotes or brackets), then
// whitespace, then the start of the next sentence: a capital or a digit,
// possibly after an opening quote. A full stop inside a quotation followed
// by lower-case text ("struck." is violent) is not an ending.
const BOUNDARY = /[.!?]+["'”’)\]]*\s+(?=["'“‘(]*[A-Z0-9])/g

// Words whose full stop is not a sentence ending (Mr. Birling, e.g. Eva).
const ABBREVIATION = /\b(?:Mr|Mrs|Ms|Mx|Dr|Prof|St|e\.g|i\.e|etc|vs|cf)$/i

// [first sentence, everything after it]; the second part is '' when the
// text is a single sentence.
function splitFirstSentence(text) {
  const value = String(text ?? '').trim()
  for (const match of value.matchAll(BOUNDARY)) {
    if (match[0].startsWith('.') && ABBREVIATION.test(value.slice(0, match.index))) continue
    return [
      value.slice(0, match.index + match[0].trimEnd().length),
      value.slice(match.index + match[0].length).trim(),
    ]
  }
  return [value, '']
}

// The two sections of a next-step card. Quote feedback arrives as a short
// summary (written like a heading) and an explanation. When the explanation
// carries both judgements, its first sentence is what works and the rest is
// how to improve, and the summary is not shown. A one-sentence explanation
// is the improvement alone, so the summary stands in for what works.
export function feedbackParts({ summary, explanation } = {}) {
  const [first, rest] = splitFirstSentence(explanation)
  if (rest) return { works: first, improve: rest }

  const works = String(summary ?? '').trim() || null
  return { works, improve: first && first !== works ? first : null }
}
