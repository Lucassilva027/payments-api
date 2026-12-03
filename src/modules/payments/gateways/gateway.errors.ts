import { AppError } from '../../../shared/errors/app-error';

/**
 * Falhas de comunicação com o gateway, já traduzidas para o status HTTP que
 * a NOSSA API deve devolver ao cliente.
 *
 * A mensagem enviada ao cliente é sempre genérica: detalhes internos
 * (corpo de erro do gateway, motivo de 401 etc.) vão apenas para o log.
 *
 * `retryable` indica se tentar de novo mais tarde pode dar certo. A API não
 * reenvia o POST de criação automaticamente: o gateway não tem chave de
 * idempotência, e reenviar poderia gerar cobrança duplicada.
 */
export abstract class PaymentGatewayError extends AppError {
  abstract readonly retryable: boolean;
}

/** O gateway não respondeu dentro do tempo limite. HTTP 504. */
export class GatewayTimeoutError extends PaymentGatewayError {
  readonly retryable = true;
  constructor(timeoutMs: number) {
    super(504, 'GATEWAY_TIMEOUT', 'O gateway de pagamento não respondeu a tempo. Tente novamente.', {
      timeoutMs,
    });
  }
}

/** O gateway recusou por excesso de requisições (HTTP 429 do gateway). HTTP 503. */
export class GatewayRateLimitError extends PaymentGatewayError {
  readonly retryable = true;
  constructor(readonly retryAfterSeconds: number) {
    super(
      503,
      'GATEWAY_RATE_LIMITED',
      'O gateway de pagamento está limitando requisições. Tente novamente em instantes.',
      { retryAfterSeconds },
    );
    this.headers['Retry-After'] = String(retryAfterSeconds);
  }
}

/** Gateway fora do ar ou inalcançável (erro de rede, HTTP 503). HTTP 503. */
export class GatewayUnavailableError extends PaymentGatewayError {
  readonly retryable = true;
  constructor() {
    super(503, 'GATEWAY_UNAVAILABLE', 'O gateway de pagamento está indisponível. Tente novamente mais tarde.');
  }
}

/**
 * O gateway respondeu com erro (5xx, ou 4xx causado por configuração/integração
 * nossa, como token inválido). HTTP 502.
 */
export class GatewayRequestError extends PaymentGatewayError {
  readonly retryable: boolean;
  constructor(readonly upstreamStatus: number) {
    // O status do gateway fica só na propriedade (para logs), não em `details`:
    // o cliente não precisa saber, por exemplo, que nossas credenciais falharam.
    super(502, 'GATEWAY_ERROR', 'O gateway de pagamento retornou um erro ao processar a solicitação.');
    this.retryable = upstreamStatus >= 500;
  }
}

/** O gateway respondeu 2xx, mas com um corpo fora do contrato esperado. HTTP 502. */
export class GatewayInvalidResponseError extends PaymentGatewayError {
  readonly retryable = false;
  constructor() {
    super(502, 'GATEWAY_INVALID_RESPONSE', 'O gateway de pagamento retornou uma resposta inválida.');
  }
}
