import { PrismaClient } from '@prisma/client';

/**
 * Prisma conectado ao banco de testes (DATABASE_URL é definido em test/setup-env.js
 * a partir de TEST_DATABASE_URL, e só aceita bancos terminados em "_test").
 */
export const testPrisma = new PrismaClient();

/** Catálogo fixo usado pelos testes: preços conhecidos facilitam conferir os totais. */
export const PRODUCTS = {
  ebook: {
    id: 'a0000000-0000-4000-8000-000000000001',
    sku: 'TEST-EBOOK',
    name: 'E-book de Teste',
    type: 'ebook' as const,
    priceInCents: 3990,
    active: true,
  },
  course: {
    id: 'a0000000-0000-4000-8000-000000000002',
    sku: 'TEST-COURSE',
    name: 'Curso de Teste',
    type: 'course' as const,
    priceInCents: 19700,
    active: true,
  },
  inactive: {
    id: 'a0000000-0000-4000-8000-000000000003',
    sku: 'TEST-INACTIVE',
    name: 'Template Descontinuado',
    type: 'template' as const,
    priceInCents: 990,
    active: false,
  },
};

/** Apaga todos os dados e recria o catálogo de teste. Chamado antes de cada teste. */
export async function resetDatabase(): Promise<void> {
  await testPrisma.$executeRawUnsafe(
    'TRUNCATE TABLE webhook_events, payment_status_history, payment_items, payments, products RESTART IDENTITY CASCADE',
  );
  await testPrisma.product.createMany({ data: Object.values(PRODUCTS) });
}
