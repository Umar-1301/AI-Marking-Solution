// Only the separate feedback prompt supplies quote cards. The original
// marking evidence is used to locate each card, never for display text.
export function buildEvidenceCards(evidence = [], quoteFeedback = []) {
  const feedbackById = new Map()
  for (const item of quoteFeedback ?? []) {
    for (const id of item.evidenceIds ?? []) feedbackById.set(id, item)
  }

  const shownFeedback = new Set()
  const cards = []
  for (const [index, item] of (evidence ?? []).entries()) {
    const id = item.evidenceId ?? item.evidence_id ?? `aggregation-evidence-${index}`
    const feedback = feedbackById.get(id)
    if (!feedback || shownFeedback.has(feedback)) continue
    shownFeedback.add(feedback)
    cards.push({
      id,
      evidenceIds: feedback.evidenceIds,
      quote: feedback.quote,
      summary: feedback.summary,
      explanation: feedback.explanation,
      colorIndex: cards.length,
    })
  }
  return cards
}
