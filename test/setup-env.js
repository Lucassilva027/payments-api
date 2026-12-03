// Variáveis usadas pelos testes. Definidas antes de qualquer import do app,
// então o `dotenv` (que não sobrescreve variáveis existentes) não usa o .env local.
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL ??=
  'postgresql://payments:payments@localhost:5432/payments_test?schema=public';
