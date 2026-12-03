const { execSync } = require('node:child_process');
const { testDatabaseUrl } = require('./test-database-url');

/**
 * Roda uma vez antes dos testes de integração: cria o banco de testes
 * (se não existir) e aplica as migrations.
 */
module.exports = async function globalSetup() {
  const url = testDatabaseUrl();
  try {
    execSync('npx prisma migrate deploy', {
      env: { ...process.env, DATABASE_URL: url },
      stdio: 'pipe',
    });
  } catch (error) {
    const output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
    throw new Error(
      'Não foi possível preparar o banco de testes. O Postgres está rodando? (docker compose up -d postgres)\n' + output,
    );
  }
};
