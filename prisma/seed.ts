import { PrismaClient, ProductType } from '@prisma/client';

/**
 * Catálogo inicial da loja de produtos digitais.
 * Os IDs são fixos para que os exemplos do Swagger e do README funcionem
 * em qualquer ambiente recém-criado. O seed é idempotente (upsert por SKU).
 */
const products = [
  {
    id: '6f1c2a10-0001-4a5e-9c1a-000000000001',
    sku: 'EBOOK-TS-PRATICO',
    name: 'E-book: TypeScript na Prática',
    type: ProductType.ebook,
    priceInCents: 4990,
  },
  {
    id: '6f1c2a10-0002-4a5e-9c1a-000000000002',
    sku: 'EBOOK-SQL-ESSENCIAL',
    name: 'E-book: SQL Essencial',
    type: ProductType.ebook,
    priceInCents: 3990,
  },
  {
    id: '6f1c2a10-0003-4a5e-9c1a-000000000003',
    sku: 'CURSO-NODE-API',
    name: 'Curso: APIs REST com Node.js',
    type: ProductType.course,
    priceInCents: 19700,
  },
  {
    id: '6f1c2a10-0004-4a5e-9c1a-000000000004',
    sku: 'CURSO-DOCKER-DEV',
    name: 'Curso: Docker para Desenvolvedores',
    type: ProductType.course,
    priceInCents: 14900,
  },
  {
    id: '6f1c2a10-0005-4a5e-9c1a-000000000005',
    sku: 'TEMPLATE-NOTION-FINANCAS',
    name: 'Template: Planner Financeiro para Notion',
    type: ProductType.template,
    priceInCents: 2990,
  },
  {
    id: '6f1c2a10-0006-4a5e-9c1a-000000000006',
    sku: 'TEMPLATE-CURRICULO-DEV',
    name: 'Template: Currículo para Devs',
    type: ProductType.template,
    priceInCents: 1990,
  },
];

async function main() {
  const prisma = new PrismaClient();

  try {
    for (const product of products) {
      await prisma.product.upsert({
        where: { sku: product.sku },
        update: { name: product.name, type: product.type, priceInCents: product.priceInCents, active: true },
        create: product,
      });
    }
    console.log(`Seed concluído: ${products.length} produtos no catálogo.`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error('Falha ao executar o seed:', error);
  process.exit(1);
});
