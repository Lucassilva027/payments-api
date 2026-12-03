import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { authErrorResponses } from '../../shared/http/error-response.schema';
import type { ProductRepository } from './product.repository';

const productSchema = z.object({
  id: z.uuid().meta({ example: '6f1c2a10-0002-4a5e-9c1a-000000000002' }),
  sku: z.string().meta({ example: 'EBOOK-SQL-ESSENCIAL' }),
  name: z.string().meta({ example: 'E-book: SQL Essencial' }),
  type: z.enum(['ebook', 'course', 'template']),
  priceInCents: z.int().meta({ description: 'Preço em centavos (3990 = R$ 39,90)', example: 3990 }),
});

const productListResponseSchema = z.object({ data: z.array(productSchema) });

export interface ProductsRoutesOptions {
  productRepository: ProductRepository;
}

export const productsRoutes: FastifyPluginAsyncZod<ProductsRoutesOptions> = async (app, { productRepository }) => {
  app.get(
    '/products',
    {
      schema: {
        tags: ['Products'],
        summary: 'Lista o catálogo de produtos digitais',
        description:
          'Retorna os produtos ativos. Use o `id` de cada produto em `items[].productId` ao criar um pagamento. ' +
          'O preço é sempre calculado pelo servidor a partir deste catálogo.',
        response: {
          200: productListResponseSchema.describe('Produtos disponíveis para compra'),
          ...authErrorResponses,
        },
      },
    },
    async () => {
      const products = await productRepository.listActive();
      return {
        data: products.map(({ id, sku, name, type, priceInCents }) => ({ id, sku, name, type, priceInCents })),
      };
    },
  );
};
