import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance } from 'fastify';
import { RateLimitedError } from '../errors/app-error';

export interface RateLimitOptions {
  /** Requisições permitidas por IP dentro da janela. */
  max: number;
  /** Duração da janela em milissegundos. */
  timeWindowMs: number;
}

/**
 * Limita requisições por IP em todas as rotas de `scope`.
 *
 * Por IP (e não por API key) de propósito: assim também limita tentativas de
 * adivinhar a API key, já que cada chave inventada ganharia um limite novo.
 * Roda antes da autenticação (é registrado antes dela no mesmo escopo).
 *
 * O armazenamento é em memória: suficiente para uma instância. Com várias
 * instâncias, o contador precisaria de um store compartilhado (ex.: Redis).
 */
export async function registerRateLimit(scope: FastifyInstance, options: RateLimitOptions): Promise<void> {
  await scope.register(rateLimit, {
    max: options.max,
    timeWindow: options.timeWindowMs,
    errorResponseBuilder: (_request, context) =>
      new RateLimitedError(context.max, Math.max(1, Math.ceil(context.ttl / 1000))),
  });
}
