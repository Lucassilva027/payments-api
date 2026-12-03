import { buildApp } from './app';
import { env } from './config/env';
import { prisma } from './database/prisma';

async function main() {
  const app = await buildApp({ prisma });

  // Encerramento gracioso: termina as requisições em andamento e fecha
  // a conexão com o banco antes de sair (importante no `docker stop`).
  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'encerrando servidor');
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    await app.listen({ host: env.HOST, port: env.PORT });
    app.log.info(`Swagger UI disponível em http://localhost:${env.PORT}/docs`);
  } catch (error) {
    app.log.error({ err: error }, 'falha ao iniciar o servidor');
    await prisma.$disconnect();
    process.exit(1);
  }
}

void main();
