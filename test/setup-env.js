// Variáveis usadas pelos testes. Definidas antes de qualquer import do app,
// então o `dotenv` (que não sobrescreve variáveis existentes) não usa o .env local.
const { testDatabaseUrl } = require('./test-database-url');

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = testDatabaseUrl();

// Os testes nunca chamam o staging: o gateway é sempre mockado.
process.env.JUNTOS_SE_FAZ_BASE_URL = 'https://gateway.test.invalid/api/v1';
process.env.JUNTOS_SE_FAZ_TOKEN = 'test-token-never-sent';
