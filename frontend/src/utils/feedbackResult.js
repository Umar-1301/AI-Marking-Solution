export function feedbackResult(row) {
  const final = row.finalResult?.status === 'complete' ? row.finalResult.result : null
  return {
    result: final ?? row.result,
    evidenceResult: final,
    quoteFeedback: final ? row.finalResult.quoteFeedback ?? [] : [],
    threadComments: final ? row.finalResult.threadComments ?? [] : [],
    levelSummary: final ? row.finalResult.levelSummary ?? '' : '',
    studentText: row.result.studentOcrText ?? '',
    finalUnavailable: Boolean(row.finalResult && !final),
  }
}
