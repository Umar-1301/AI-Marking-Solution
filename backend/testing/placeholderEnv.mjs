// Placeholder settings so modules that import config/index.js can load in a
// unit test. config checks its required settings on import; nothing here is
// used to connect to SQL, Blob storage or Service Bus. Import this first.
const PLACEHOLDERS = {
    JWT_SECRET: 'test', PASSWORD_PEPPER: 'test', EMAIL_PEPPER: 'test',
    SQL_SERVER: '127.0.0.1', SQL_DATABASE: 'test',
    AZURE_STORAGE_ACCOUNT_URL: 'https://example.invalid',
    AZURE_SERVICEBUS_NAMESPACE: 'example.invalid',
}
for (const [key, value] of Object.entries(PLACEHOLDERS)) process.env[key] ??= value
