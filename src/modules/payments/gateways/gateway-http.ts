import type { FastifyBaseLogger } from 'fastify';
import type { z } from 'zod';
import {
  GatewayInvalidResponseError,
  GatewayRateLimitError,
  GatewayRequestError,
  GatewayTimeoutError,
  GatewayUnavailableError,
} from './gateway.errors';

export type FetchFn = typeof fetch;

export interface GatewayHttpClientConfig {
  /** Nome do gateway, usado nos logs. */
  gateway: string;
  baseUrl: string;
  timeoutMs: number;
  /** Headers enviados em toda chamada (inclui a credencial; nunca são logados). */
  headers: Record<string, string>;
  /** Variáveis de ambiente a conferir quando o gateway recusa as credenciais (só para o log). */
  credentialsHint: string;
}

const DEFAULT_RETRY_AFTER_SECONDS = 60;

/**
 * Transporte HTTP comum aos adapters de gateway.
 *
 * Cuida do que não depende das regras de negócio do gateway: timeout em toda chamada, falhas de
 * rede, HTTP 429/5xx/4xx, corpo que não é JSON e validação do corpo contra um
 * schema. Cada falha vira um PaymentGatewayError com o status HTTP que a NOSSA
 * API deve devolver. O significado de negócio da resposta (aprovado, recusado,
 * códigos de erro próprios do gateway) fica com o adapter.
 *
 * Os headers (com a credencial) nunca são escritos em log.
 */
export class GatewayHttpClient {
  private readonly baseUrl: string;

  constructor(
    private readonly config: GatewayHttpClientConfig,
    private readonly logger: FastifyBaseLogger,
    private readonly fetchFn: FetchFn = globalThis.fetch.bind(globalThis),
  ) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
  }

  async postJson<T>(operation: string, path: string, body: unknown, responseSchema: z.ZodType<T>): Promise<T> {
    const logContext = { gateway: this.config.gateway, operation, path };
    const startedAt = performance.now();
    let response: Response;

    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { ...this.config.headers, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (error) {
      throw this.networkFailure(error, logContext);
    }

    const context = {
      ...logContext,
      upstreamStatus: response.status,
      durationMs: Math.round(performance.now() - startedAt),
    };

    if (response.status === 429) {
      const retryAfterSeconds = parseRetryAfter(response.headers);
      this.logger.warn({ ...context, retryAfterSeconds }, 'gateway: limite de requisições atingido');
      throw new GatewayRateLimitError(retryAfterSeconds);
    }

    if (!response.ok) {
      const upstreamError = await readUpstreamErrorCode(response);

      if (response.status === 503) {
        this.logger.warn({ ...context, upstreamError }, 'gateway: serviço indisponível');
        throw new GatewayUnavailableError();
      }

      this.logger.error(
        { ...context, upstreamError },
        response.status === 401 || response.status === 403
          ? this.credentialsRejectedMessage()
          : 'gateway: resposta de erro',
      );
      throw new GatewayRequestError(response.status);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      if (isTimeoutError(error)) {
        throw this.networkFailure(error, logContext);
      }
      this.logger.error(context, 'gateway: corpo da resposta não é JSON válido');
      throw new GatewayInvalidResponseError();
    }

    const parsed = responseSchema.safeParse(payload);
    if (!parsed.success) {
      // Registra só onde o contrato quebrou, sem copiar o conteúdo da resposta.
      const issues = parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code }));
      this.logger.error({ ...context, issues }, 'gateway: resposta fora do contrato esperado');
      throw new GatewayInvalidResponseError();
    }

    this.logger.info(context, 'gateway: requisição concluída');
    return parsed.data;
  }

  /** Mensagem de log padrão para credenciais recusadas (também usada por adapters que sinalizam isso no corpo). */
  credentialsRejectedMessage(): string {
    return `gateway: credenciais recusadas, verifique ${this.config.credentialsHint}`;
  }

  private networkFailure(error: unknown, logContext: Record<string, unknown>) {
    if (isTimeoutError(error)) {
      this.logger.warn({ ...logContext, timeoutMs: this.config.timeoutMs }, 'gateway: tempo limite excedido');
      return new GatewayTimeoutError(this.config.timeoutMs);
    }

    this.logger.error({ ...logContext, cause: describeNetworkError(error) }, 'gateway: falha de rede');
    return new GatewayUnavailableError();
  }
}

/** 3990 -> 39.9 (valor decimal em reais). */
export function centsToDecimal(amountInCents: number): number {
  return Math.round(amountInCents) / 100;
}

/** 3990 -> "39.90". Formato de valor exigido pela Pagsmile. */
export function centsToDecimalString(amountInCents: number): string {
  return centsToDecimal(amountInCents).toFixed(2);
}

/**
 * O AbortSignal.timeout rejeita com um DOMException. A checagem é pelo `name`
 * (e não `instanceof Error`) porque DOMException pode vir de outro realm.
 */
function isTimeoutError(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

function describeNetworkError(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown';
  const cause = (error as Error & { cause?: { code?: unknown } }).cause;
  return typeof cause?.code === 'string' ? cause.code : error.name;
}

/**
 * Lê o tempo de espera sugerido pelo gateway: header `Retry-After` (segundos)
 * ou o parâmetro `t` do header `RateLimit` (formato IETF).
 */
export function parseRetryAfter(headers: Headers): number {
  const retryAfter = Number(headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return clampSeconds(retryAfter);
  }

  const rateLimitReset = headers.get('ratelimit')?.match(/(?:^|[;,\s])t=(\d+)/)?.[1];
  if (rateLimitReset) {
    return clampSeconds(Number(rateLimitReset));
  }

  return DEFAULT_RETRY_AFTER_SECONDS;
}

function clampSeconds(seconds: number): number {
  return Math.min(Math.max(Math.ceil(seconds), 1), 3600);
}

/** Extrai só o código de erro do gateway (ex.: "invalid_token"), limitado em tamanho. */
async function readUpstreamErrorCode(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    if (body && typeof body === 'object' && 'error' in body && typeof body.error === 'string') {
      return body.error.slice(0, 100);
    }
  } catch {
    // Corpo vazio ou não-JSON: o status HTTP já basta para o log.
  }
  return undefined;
}
