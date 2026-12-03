// Variáveis usadas pelos testes. Definidas antes de qualquer import do app,
// então o `dotenv` (que não sobrescreve variáveis existentes) não usa o .env local.
const { testDatabaseUrl } = require('./test-database-url');

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
// Limite alto: os testes fazem muitas requisições seguidas. O limite em si é
// testado com um valor baixo passado ao buildApp.
process.env.RATE_LIMIT_MAX = '10000';
process.env.DATABASE_URL = testDatabaseUrl();

// Chaves fixas usadas pelos testes (ver test/helpers/api-keys.ts).
process.env.API_KEY = 'test-client-api-key-0123456789abcdef';
process.env.ADMIN_API_KEY = 'test-admin-api-key-0123456789abcdef';

// Os testes nunca chamam um gateway real: ele é sempre substituído por um falso.
// Mesmo assim, as variáveis precisam existir para o env.ts validar a configuração.
process.env.PAGSMILE_BASE_URL = 'https://pagsmile.test.invalid';
process.env.PAGSMILE_APP_ID = 'test-app-id-never-sent';
process.env.PAGSMILE_SECURITY_KEY = 'test-security-key-never-sent';
process.env.PAGSMILE_WEBHOOK_SECRET = 'test-webhook-secret-0123456789';
