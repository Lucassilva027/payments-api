// Variáveis usadas pelos testes. Definidas antes de qualquer import do app,
// então o `dotenv` (que não sobrescreve variáveis existentes) não usa o .env local.
const { testDatabaseUrl } = require('./test-database-url');

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = testDatabaseUrl();

// Chaves fixas usadas pelos testes (ver test/helpers/api-keys.ts).
process.env.API_KEY = 'test-client-api-key-0123456789abcdef';
process.env.ADMIN_API_KEY = 'test-admin-api-key-0123456789abcdef';

// Os testes nunca chamam o staging: o gateway é sempre mockado.
process.env.JUNTOS_SE_FAZ_BASE_URL = 'https://gateway.test.invalid/api/v1';
process.env.JUNTOS_SE_FAZ_TOKEN = 'test-token-never-sent';
