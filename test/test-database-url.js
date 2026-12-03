/**
 * URL do banco usado pelos testes de integração.
 *
 * Os testes APAGAM os dados das tabelas a cada caso. Por isso:
 * - o banco é sempre separado (padrão: payments_test no Postgres do docker compose);
 * - a URL vem de TEST_DATABASE_URL, nunca de DATABASE_URL (que aponta para o banco de dev);
 * - qualquer banco cujo nome não termine em "_test" é recusado.
 */
const DEFAULT_TEST_DATABASE_URL = 'postgresql://payments:payments@localhost:5432/payments_test?schema=public';

function testDatabaseUrl() {
  const url = process.env.TEST_DATABASE_URL || DEFAULT_TEST_DATABASE_URL;
  const databaseName = new URL(url).pathname.replace(/^\//, '');
  if (!databaseName.endsWith('_test')) {
    throw new Error(
      `Recusando rodar testes no banco "${databaseName}": o nome do banco de testes deve terminar com "_test".`,
    );
  }
  return url;
}

module.exports = { testDatabaseUrl };
