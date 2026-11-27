// Local SQL only. Apply the matching SQL migration to Azure SQL separately.
import { readFile } from 'node:fs/promises'
import sql from 'mssql'
import config from '../src/config/index.js'

if (!['localhost', '127.0.0.1'].includes(config.SQL_SERVER) ||
    !config.SQL_USER || !config.SQL_PASSWORD) {
    throw new Error('This command only applies the page OCR retry migration to local SQL Server')
}

const script = await readFile(new URL('./migrations/20261116-student-page-ocr-retry.sql', import.meta.url), 'utf8')
const batches = script.split(/^\s*GO\s*$/im).map(batch => batch.trim()).filter(Boolean)
const pool = new sql.ConnectionPool({
    server: config.SQL_SERVER,
    database: config.SQL_DATABASE,
    user: config.SQL_USER,
    password: config.SQL_PASSWORD,
    options: { encrypt: true, trustServerCertificate: true },
})

try {
    await pool.connect()
    for (const batch of batches) await pool.request().batch(batch)
    console.log(`Page OCR retry migration applied to local database ${config.SQL_DATABASE}.`)
} finally {
    await pool.close()
}
