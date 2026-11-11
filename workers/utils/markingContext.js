function getSelectedQuestion(ocrRow) {
    if (!ocrRow.structured_scheme) return null

    let parsed
    try { parsed = JSON.parse(ocrRow.structured_scheme) } catch { return null }

    const questions = parsed.questions
    if (!Array.isArray(questions) || questions.length === 0) return null

    const index = ocrRow.selected_question_index ?? 0
    return questions[index] ?? questions[0]
}

export function resolveScheme(ocrRow) {
    const question = getSelectedQuestion(ocrRow)
    return question ? JSON.stringify(question) : ocrRow.ocr_text
}

export function resolveThreadExtraction(ocrRow) {
    if (!ocrRow.thread_extraction) return ''

    let extractedThreads
    try { extractedThreads = JSON.parse(ocrRow.thread_extraction) } catch { return '' }

    const questions = extractedThreads?.questions
    if (!questions || typeof questions !== 'object' || Array.isArray(questions)) return ''

    const selectedQuestion = getSelectedQuestion(ocrRow)
    const selectedQuestionNumber = selectedQuestion?.question_number
    if (!selectedQuestionNumber) return ''

    const selectedThreadExtraction = questions[selectedQuestionNumber]
    return selectedThreadExtraction ? JSON.stringify(selectedThreadExtraction) : ''
}
