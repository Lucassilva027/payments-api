import { PrismaClient } from '@prisma/client';

/**
 * Instância única do Prisma Client para toda a aplicação.
 * Nos testes, o app recebe uma instância por injeção de dependência
 * (ver `buildApp`), então este módulo só é usado pelo servidor real.
 */
export const prisma = new PrismaClient();
