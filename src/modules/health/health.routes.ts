import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

export interface HealthRoutesOptions {
  /** Lança erro se o banco não responder. */
  checkDatabase: () => Promise<void>;
}

const healthResponseSchema = z.object({
  status: z.enum(['ok', 'degraded']),
  database: z.enum(['up', 'down']),
  timestamp: z.iso.datetime(),
});

export const healthRoutes: FastifyPluginAsyncZod<HealthRoutesOptions> = async (app, options) => {
  app.get(
    '/health',
    {
      schema: {
        tags: ['Health'],
        summary: 'Verifica se a API e o banco de dados estão respondendo',
        description: 'Usado pelo healthcheck do Docker. Não exige autenticação.',
        security: [],
        response: {
          200: healthResponseSchema.meta({
            description: 'API e banco operacionais',
            example: { status: 'ok', database: 'up', timestamp: '2026-12-03T18:00:00.000Z' },
          }),
          503: healthResponseSchema.meta({
            description: 'Banco de dados indisponível',
            example: { status: 'degraded', database: 'down', timestamp: '2026-12-03T18:00:00.000Z' },
          }),
        },
      },
    },
    async (request, reply) => {
      const timestamp = new Date().toISOString();

      try {
        await options.checkDatabase();
        return reply.status(200).send({ status: 'ok', database: 'up', timestamp });
      } catch (error) {
        request.log.error({ err: error }, 'health check: banco de dados indisponível');
        return reply.status(503).send({ status: 'degraded', database: 'down', timestamp });
      }
    },
  );
};
