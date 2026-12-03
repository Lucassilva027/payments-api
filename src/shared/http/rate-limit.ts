import { isIP } from 'node:net';
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { RateLimitedError } from '../errors/app-error';

export interface RateLimitOptions {
  /** Requisições permitidas por IP dentro da janela. */
  max: number;
  /** Duração da janela em milissegundos. */
  timeWindowMs: number;
  /**
   * Header com o IP do cliente definido por um proxy confiável que SOBRESCREVE
   * o valor enviado pelo cliente (ex.: "cf-connecting-ip", da Cloudflare).
   * Sem ele, usa request.ip (que depende de TRUST_PROXY).
   */
  clientIpHeader?: string;
}

/**
 * Identifica o cliente para o limite: o IP informado no header confiável, se
 * configurado e válido; senão, o IP resolvido pelo Fastify.
 */
export function clientIpFor(request: FastifyRequest, clientIpHeader?: string): string {
  if (clientIpHeader) {
    const value = request.headers[clientIpHeader.toLowerCase()];
    const ip = typeof value === 'string' ? value.trim() : undefined;
    if (ip && isIP(ip)) return ip;
  }
  return request.ip;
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
    keyGenerator: (request) => clientIpFor(request, options.clientIpHeader),
    errorResponseBuilder: (_request, context) =>
      new RateLimitedError(context.max, Math.max(1, Math.ceil(context.ttl / 1000))),
  });
}
