import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import {
  GatewayInvalidResponseError,
  GatewayRateLimitError,
  GatewayRequestError,
  GatewayTimeoutError,
  GatewayUnavailableError,
} from './gateway.errors';
import type {
  CreateChargeInput,
  CreateChargeResult,
  PaymentGateway,
  RefundChargeInput,
  RefundChargeResult,
} from './payment-gateway';

export interface JuntosSeFazConfig {
  baseUrl: string;
  token: string;
  timeoutMs: number;
}

type FetchFn = typeof fetch;

/**
 * Contrato mínimo que esperamos das respostas do gateway. Campos extras são
 * ignorados; campos essenciais ausentes ou com tipo errado tornam a resposta
 * inválida (HTTP 502), em vez de gravarmos dados inconsistentes.
 */
const createChargeResponseSchema = z.object({
  id: z.string().min(1).max(255),
  status: z.enum(['pending', 'approved', 'declined', 'failed']),
  pix_code: z.string().nullish(),
});

const refundChargeResponseSchema = z.object({
  id: z.string().min(1).max(255),
  status: z.literal('refunded'),
});

const DEFAULT_RETRY_AFTER_SECONDS = 60;

/**
 * Adapter do gateway Juntos Se Faz (ambiente de staging).
 * Documentação: https://www.juntosefaz.com.br/gateway/docs
 *
 * Responsabilidades:
 * - converter o nosso modelo (centavos, camelCase) para o formato do gateway
 *   (valor decimal, snake_case);
 * - aplicar timeout em toda chamada;
 * - traduzir respostas de erro em PaymentGatewayError com o status HTTP certo;
 * - validar o corpo das respostas antes de devolvê-lo à camada de negócio;
 * - nunca registrar o token: ele só existe no header Authorization.
 */
export class JuntosSeFazGateway implements PaymentGateway {
  readonly name = 'juntos-se-faz';
  private readonly baseUrl: string;

  constructor(
    private readonly config: JuntosSeFazConfig,
    private readonly logger: FastifyBaseLogger,
    private readonly fetchFn: FetchFn = globalThis.fetch.bind(globalThis),
  ) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
  }

  async createCharge(input: CreateChargeInput): Promise<CreateChargeResult> {
    const body = {
      amount: centsToDecimal(input.amountInCents),
      currency: input.currency,
      method: input.method,
      reference: input.reference,
      description: input.description,
      name: input.buyer.name,
      email: input.buyer.email,
      metadata: { source: 'payments-api' },
      // No staging, `status` força o resultado da cobrança (aprovada, recusada ou falha).
      ...(input.simulatedOutcome && { status: input.simulatedOutcome }),
    };

    const data = await this.request('createCharge', '/payments', body, createChargeResponseSchema);

    return {
      gatewayTransactionId: data.id,
      status: data.status,
      pixCode: data.pix_code ?? null,
    };
  }

  async refundCharge(input: RefundChargeInput): Promise<RefundChargeResult> {
    const path = `/payments/${encodeURIComponent(input.gatewayTransactionId)}/refund`;
    const data = await this.request(
      'refundCharge',
      path,
      { reason: input.reason ?? 'requested_by_customer' },
      refundChargeResponseSchema,
    );

    return { gatewayTransactionId: data.id, status: data.status };
  }

  private async request<T>(
    operation: string,
    path: string,
    body: unknown,
    responseSchema: z.ZodType<T>,
  ): Promise<T> {
    const logContext = { gateway: this.name, operation, path };
    const startedAt = performance.now();
    let response: Response;

    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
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

      const message =
        response.status === 401 || response.status === 403
          ? 'gateway: credenciais recusadas, verifique JUNTOS_SE_FAZ_TOKEN'
          : 'gateway: resposta de erro';
      this.logger.error({ ...context, upstreamError }, message);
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

  private networkFailure(error: unknown, logContext: Record<string, unknown>) {
    if (isTimeoutError(error)) {
      this.logger.warn({ ...logContext, timeoutMs: this.config.timeoutMs }, 'gateway: tempo limite excedido');
      return new GatewayTimeoutError(this.config.timeoutMs);
    }

    this.logger.error({ ...logContext, cause: describeNetworkError(error) }, 'gateway: falha de rede');
    return new GatewayUnavailableError();
  }
}

/** 3990 -> 39.9. O gateway trabalha com valor decimal em reais. */
export function centsToDecimal(amountInCents: number): number {
  return Math.round(amountInCents) / 100;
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
 * ou o parâmetro `t` do header `RateLimit` (formato IETF usado pelo gateway).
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
