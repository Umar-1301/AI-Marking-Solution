import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'

test('both worker marking requests send the full scheme OCR beside the selected question', async () => {
    const requests = []
    const server = createServer(async (req, res) => {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        requests.push({ path: req.url, body: Buffer.concat(chunks).toString('utf8') })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const previousUrl = process.env.AI_SERVICE_URL
    process.env.AI_SERVICE_URL = `http://127.0.0.1:${server.address().port}`
    try {
        const { getMarkFromOcrText, getMarkFromAIWithSchemeText } =
            await import('../services/aiService.js')
        const options = { questionText: 'Confirmed question', fullSchemeOcrText: 'FULL PAPER OCR' }
        await getMarkFromOcrText('Student OCR', '{"question_number":"Question 4"}', '{}', options)
        await getMarkFromAIWithSchemeText({
            buffer: Buffer.from('student file'), originalname: 'answer.pdf',
            mimetype: 'application/pdf',
        }, '{"question_number":"Question 4"}', '{}', options)

        assert.deepEqual(requests.map(request => request.path), [
            '/mark-with-ocr-text', '/mark-with-scheme-text',
        ])
        for (const request of requests) {
            assert.match(request.body, /name="scheme_text"\r\n\r\n\{"question_number":"Question 4"\}/)
            assert.match(request.body, /name="full_scheme_ocr_text"\r\n\r\nFULL PAPER OCR/)
            assert.match(request.body, /name="question_text"\r\n\r\nConfirmed question/)
        }
    } finally {
        if (previousUrl === undefined) delete process.env.AI_SERVICE_URL
        else process.env.AI_SERVICE_URL = previousUrl
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
})
