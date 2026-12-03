import type { FastifyBaseLogger } from 'fastify';
import {
  GatewayInvalidResponseError,
  GatewayRateLimitError,
  GatewayRequestError,
  GatewayTimeoutError,
  GatewayUnavailableError,
} from '../gateways/gateway.errors';
import { JuntosSeFazGateway, centsToDecimal, parseRetryAfter } from '../gateways/juntos-se-faz.gateway';
import type { CreateChargeInput } from '../gateways/payment-gateway';

const TOKEN = 'super-secret-staging-token';
const BASE_URL = 'https://gateway.test.invalid/api/v1/';

const chargeInput: CreateChargeInput = {
  reference: '0b9a3c1e-1111-4222-8333-444455556666',
  amountInCents: 3990,
  currency: 'BRL',
  method: 'pix',
  description: 'E-book: SQL Essencial',
  buyer: { name: 'Maria Silva', email: 'maria@example.com' },
};

function createLogger() {
  const calls: unknown[] = [];
  const record = (...args: unknown[]) => calls.push(args);
  const logger = {
    info: jest.fn(record),
    warn: jest.fn(record),
    error: jest.fn(record),
    debug: jest.fn(record),
  } as unknown as FastifyBaseLogger;
  return { logger, calls };
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function setup(fetchImpl: jest.Mock, timeoutMs = 1_000) {
  const { logger, calls } = createLogger();
  const gateway = new JuntosSeFazGateway({ baseUrl: BASE_URL, token: TOKEN, timeoutMs }, logger, fetchImpl);
  return { gateway, fetchImpl, logger, logCalls: calls };
}

async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('a promise deveria ter sido rejeitada');
}

describe('JuntosSeFazGateway.createCharge', () => {
  it('envia o valor em decimal, o token só no header e mapeia a resposta', async () => {
    const { gateway, fetchImpl } = setup(
      jest.fn().mockResolvedValue(
        jsonResponse(201, {
          id: 'payments_0123456789abcdef',
          status: 'approved',
          pix_code: 'SIMULATED_PIX_NOT_PAYABLE_payments_0123456789abcdef',
          amount: 39.9,
          environment: 'staging',
          simulated: true,
        }),
      ),
    );

    const result = await gateway.createCharge({ ...chargeInput, simulatedOutcome: 'approved' });

    expect(result).toEqual({
      gatewayTransactionId: 'payments_0123456789abcdef',
      status: 'approved',
      pixCode: 'SIMULATED_PIX_NOT_PAYABLE_payments_0123456789abcdef',
    });

    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://gateway.test.invalid/api/v1/payments');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
    expect(init.signal).toBeInstanceOf(AbortSignal);

    const sentBody = JSON.parse(init.body as string);
    expect(sentBody).toMatchObject({
      amount: 39.9,
      currency: 'BRL',
      method: 'pix',
      reference: chargeInput.reference,
      name: 'Maria Silva',
      email: 'maria@example.com',
      status: 'approved',
    });
    expect(JSON.stringify(sentBody)).not.toContain(TOKEN);
  });

  it('não envia `status` quando nenhum resultado simulado é pedido', async () => {
    const { gateway, fetchImpl } = setup(
      jest.fn().mockResolvedValue(jsonResponse(201, { id: 'payments_x', status: 'pending' })),
    );

    const result = await gateway.createCharge(chargeInput);

    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).not.toHaveProperty('status');
    expect(result).toEqual({ gatewayTransactionId: 'payments_x', status: 'pending', pixCode: null });
  });

  it('devolve a recusa como resultado (não como erro)', async () => {
    const { gateway } = setup(jest.fn().mockResolvedValue(jsonResponse(201, { id: 'payments_y', status: 'declined' })));

    await expect(gateway.createCharge({ ...chargeInput, simulatedOutcome: 'declined' })).resolves.toMatchObject({
      status: 'declined',
    });
  });

  it('timeout: aborta a chamada e lança GatewayTimeoutError (504)', async () => {
    const neverAnswers = jest.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const { gateway } = setup(neverAnswers, 30);

    const error = await captureError(gateway.createCharge(chargeInput));

    expect(error).toBeInstanceOf(GatewayTimeoutError);
    expect(error).toMatchObject({ statusCode: 504, code: 'GATEWAY_TIMEOUT', retryable: true });
  });

  it('HTTP 429: lança GatewayRateLimitError (503) com o tempo de espera do gateway', async () => {
    const { gateway } = setup(
      jest.fn().mockResolvedValue(jsonResponse(429, { error: 'too_many_requests' }, { 'Retry-After': '17' })),
    );

    const error = await captureError(gateway.createCharge(chargeInput));

    expect(error).toBeInstanceOf(GatewayRateLimitError);
    expect(error).toMatchObject({ statusCode: 503, code: 'GATEWAY_RATE_LIMITED', retryAfterSeconds: 17 });
  });

  it.each([500, 502, 504])('HTTP %i: lança GatewayRequestError (502) e marca como retentável', async (status) => {
    const { gateway } = setup(jest.fn().mockResolvedValue(jsonResponse(status, { error: 'request_error' })));

    const error = await captureError(gateway.createCharge(chargeInput));

    expect(error).toBeInstanceOf(GatewayRequestError);
    expect(error).toMatchObject({ statusCode: 502, code: 'GATEWAY_ERROR', retryable: true });
  });

  it('HTTP 503 do gateway: lança GatewayUnavailableError (503)', async () => {
    const { gateway } = setup(jest.fn().mockResolvedValue(jsonResponse(503, { error: 'sandbox_unavailable' })));

    const error = await captureError(gateway.createCharge(chargeInput));

    expect(error).toBeInstanceOf(GatewayUnavailableError);
    expect(error).toMatchObject({ statusCode: 503, code: 'GATEWAY_UNAVAILABLE' });
  });

  it('HTTP 401: lança 502 genérico, sem vazar o token nem o motivo para o cliente', async () => {
    const { gateway, logCalls } = setup(jest.fn().mockResolvedValue(jsonResponse(401, { error: 'invalid_token' })));

    const error = await captureError(gateway.createCharge(chargeInput));

    expect(error).toBeInstanceOf(GatewayRequestError);
    expect(error).toMatchObject({ statusCode: 502, retryable: false });
    expect(error.message).not.toMatch(/token/i);
    // O motivo fica no log para quem opera a API, mas o token nunca.
    expect(JSON.stringify(logCalls)).toContain('invalid_token');
    expect(JSON.stringify(logCalls)).not.toContain(TOKEN);
  });

  it('erro de rede: lança GatewayUnavailableError (503)', async () => {
    const networkError = new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    const { gateway, logCalls } = setup(jest.fn().mockRejectedValue(networkError));

    const error = await captureError(gateway.createCharge(chargeInput));

    expect(error).toBeInstanceOf(GatewayUnavailableError);
    expect(JSON.stringify(logCalls)).toContain('ECONNREFUSED');
  });

  it('corpo não-JSON: lança GatewayInvalidResponseError (502)', async () => {
    const { gateway } = setup(jest.fn().mockResolvedValue(new Response('<html>oops</html>', { status: 200 })));

    const error = await captureError(gateway.createCharge(chargeInput));

    expect(error).toBeInstanceOf(GatewayInvalidResponseError);
    expect(error).toMatchObject({ statusCode: 502, code: 'GATEWAY_INVALID_RESPONSE' });
  });

  it.each([
    ['sem id', { status: 'approved' }],
    ['status desconhecido', { id: 'payments_z', status: 'teleported' }],
    ['id com tipo errado', { id: 123, status: 'approved' }],
  ])('resposta fora do contrato (%s): lança GatewayInvalidResponseError', async (_case, body) => {
    const { gateway } = setup(jest.fn().mockResolvedValue(jsonResponse(201, body)));

    await expect(gateway.createCharge(chargeInput)).rejects.toBeInstanceOf(GatewayInvalidResponseError);
  });

  it('nenhum log contém o token', async () => {
    const { gateway, logCalls } = setup(jest.fn().mockResolvedValue(jsonResponse(201, { id: 'p1', status: 'approved' })));

    await gateway.createCharge(chargeInput);

    expect(logCalls.length).toBeGreaterThan(0);
    expect(JSON.stringify(logCalls)).not.toContain(TOKEN);
  });
});

describe('JuntosSeFazGateway.refundCharge', () => {
  it('chama o endpoint de reembolso com o ID do gateway escapado na URL', async () => {
    const { gateway, fetchImpl } = setup(
      jest.fn().mockResolvedValue(jsonResponse(200, { id: 'payments_abc', status: 'refunded' })),
    );

    const result = await gateway.refundCharge({ gatewayTransactionId: 'payments_abc', reason: 'cliente desistiu' });

    expect(result).toEqual({ gatewayTransactionId: 'payments_abc', status: 'refunded' });
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://gateway.test.invalid/api/v1/payments/payments_abc/refund');
    expect(JSON.parse(init.body as string)).toEqual({ reason: 'cliente desistiu' });
  });

  it('rejeita resposta de reembolso com status diferente de "refunded"', async () => {
    const { gateway } = setup(jest.fn().mockResolvedValue(jsonResponse(200, { id: 'payments_abc', status: 'approved' })));

    await expect(gateway.refundCharge({ gatewayTransactionId: 'payments_abc' })).rejects.toBeInstanceOf(
      GatewayInvalidResponseError,
    );
  });
});

describe('helpers', () => {
  it.each([
    [3990, 39.9],
    [19700, 197],
    [1, 0.01],
    [10, 0.1],
  ])('centsToDecimal(%i) = %d', (cents, decimal) => {
    expect(centsToDecimal(cents)).toBe(decimal);
  });

  it('parseRetryAfter usa Retry-After, depois o parâmetro t do RateLimit e por fim 60s', () => {
    expect(parseRetryAfter(new Headers({ 'Retry-After': '5' }))).toBe(5);
    expect(parseRetryAfter(new Headers({ RateLimit: '"120-in-1min"; r=0; t=42' }))).toBe(42);
    expect(parseRetryAfter(new Headers())).toBe(60);
  });
});
