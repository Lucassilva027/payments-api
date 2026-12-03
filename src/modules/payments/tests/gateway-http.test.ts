import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import {
  GatewayInvalidResponseError,
  GatewayRateLimitError,
  GatewayRequestError,
  GatewayTimeoutError,
  GatewayUnavailableError,
} from '../gateways/gateway.errors';
import { centsToDecimal, centsToDecimalString, GatewayHttpClient, parseRetryAfter } from '../gateways/gateway-http';

const SECRET = 'Basic c3VwZXItc2VjcmV0LWNyZWRlbnRpYWw=';
const responseSchema = z.object({ id: z.string().min(1), status: z.enum(['ok', 'pending']) });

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
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function setup(fetchImpl: jest.Mock, timeoutMs = 1_000) {
  const { logger, calls } = createLogger();
  const client = new GatewayHttpClient(
    {
      gateway: 'test-gateway',
      baseUrl: 'https://gateway.test.invalid/api/',
      timeoutMs,
      headers: { Authorization: SECRET },
      credentialsHint: 'TEST_CREDENTIALS',
    },
    logger,
    fetchImpl,
  );
  const post = () => client.postJson('createCharge', '/charges', { amount: '39.90' }, responseSchema);
  return { client, post, fetchImpl, logCalls: calls };
}

async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('a promise deveria ter sido rejeitada');
}

describe('GatewayHttpClient.postJson', () => {
  it('faz POST JSON com os headers configurados, timeout e devolve o corpo validado', async () => {
    const { post, fetchImpl } = setup(jest.fn().mockResolvedValue(jsonResponse(200, { id: 'c1', status: 'ok', extra: 1 })));

    await expect(post()).resolves.toEqual({ id: 'c1', status: 'ok' });

    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://gateway.test.invalid/api/charges');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ Authorization: SECRET, 'Content-Type': 'application/json' });
    expect(JSON.parse(init.body as string)).toEqual({ amount: '39.90' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('timeout: aborta a chamada e lança GatewayTimeoutError (504)', async () => {
    const neverAnswers = jest.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const { post } = setup(neverAnswers, 30);

    const error = await captureError(post());

    expect(error).toBeInstanceOf(GatewayTimeoutError);
    expect(error).toMatchObject({ statusCode: 504, code: 'GATEWAY_TIMEOUT', retryable: true });
  });

  it('HTTP 429: lança GatewayRateLimitError (503) com o tempo de espera do gateway', async () => {
    const { post } = setup(jest.fn().mockResolvedValue(jsonResponse(429, {}, { 'Retry-After': '17' })));

    const error = await captureError(post());

    expect(error).toBeInstanceOf(GatewayRateLimitError);
    expect(error).toMatchObject({ statusCode: 503, code: 'GATEWAY_RATE_LIMITED', retryAfterSeconds: 17 });
  });

  it.each([500, 502, 504])('HTTP %i: lança GatewayRequestError (502) e marca como retentável', async (status) => {
    const { post } = setup(jest.fn().mockResolvedValue(jsonResponse(status, { error: 'boom' })));

    const error = await captureError(post());

    expect(error).toBeInstanceOf(GatewayRequestError);
    expect(error).toMatchObject({ statusCode: 502, code: 'GATEWAY_ERROR', retryable: true });
  });

  it('HTTP 503: lança GatewayUnavailableError (503)', async () => {
    const { post } = setup(jest.fn().mockResolvedValue(jsonResponse(503, { error: 'maintenance' })));

    await expect(post()).rejects.toBeInstanceOf(GatewayUnavailableError);
  });

  it('HTTP 401: 502 genérico, sem vazar a credencial nem o motivo para o cliente', async () => {
    const { post, logCalls } = setup(jest.fn().mockResolvedValue(jsonResponse(401, { error: 'invalid_token' })));

    const error = await captureError(post());

    expect(error).toBeInstanceOf(GatewayRequestError);
    expect(error).toMatchObject({ statusCode: 502, retryable: false });
    expect(error.message).not.toMatch(/token|credencia/i);
    const logs = JSON.stringify(logCalls);
    expect(logs).toContain('invalid_token');
    expect(logs).toContain('TEST_CREDENTIALS');
    expect(logs).not.toContain(SECRET);
  });

  it('erro de rede: lança GatewayUnavailableError (503) e registra a causa', async () => {
    const networkError = new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    const { post, logCalls } = setup(jest.fn().mockRejectedValue(networkError));

    await expect(post()).rejects.toBeInstanceOf(GatewayUnavailableError);
    expect(JSON.stringify(logCalls)).toContain('ECONNREFUSED');
  });

  it('corpo não-JSON: lança GatewayInvalidResponseError (502)', async () => {
    const { post } = setup(jest.fn().mockResolvedValue(new Response('<html>oops</html>', { status: 200 })));

    const error = await captureError(post());

    expect(error).toBeInstanceOf(GatewayInvalidResponseError);
    expect(error).toMatchObject({ statusCode: 502, code: 'GATEWAY_INVALID_RESPONSE' });
  });

  it.each([
    ['sem id', { status: 'ok' }],
    ['status desconhecido', { id: 'c1', status: 'teleported' }],
    ['id com tipo errado', { id: 123, status: 'ok' }],
  ])('resposta fora do contrato (%s): GatewayInvalidResponseError, sem copiar o conteúdo no log', async (_case, body) => {
    const { post, logCalls } = setup(jest.fn().mockResolvedValue(jsonResponse(200, body)));

    await expect(post()).rejects.toBeInstanceOf(GatewayInvalidResponseError);
    expect(JSON.stringify(logCalls)).not.toContain('teleported');
  });

  it('nenhum log contém a credencial', async () => {
    const { post, logCalls } = setup(jest.fn().mockResolvedValue(jsonResponse(200, { id: 'c1', status: 'ok' })));

    await post();

    expect(logCalls.length).toBeGreaterThan(0);
    expect(JSON.stringify(logCalls)).not.toContain(SECRET);
  });
});

describe('helpers', () => {
  it.each([
    [3990, 39.9, '39.90'],
    [19700, 197, '197.00'],
    [1, 0.01, '0.01'],
    [10, 0.1, '0.10'],
  ])('%i centavos = %d = "%s"', (cents, decimal, text) => {
    expect(centsToDecimal(cents)).toBe(decimal);
    expect(centsToDecimalString(cents)).toBe(text);
  });

  it('parseRetryAfter usa Retry-After, depois o parâmetro t do RateLimit e por fim 60s', () => {
    expect(parseRetryAfter(new Headers({ 'Retry-After': '5' }))).toBe(5);
    expect(parseRetryAfter(new Headers({ RateLimit: '"120-in-1min"; r=0; t=42' }))).toBe(42);
    expect(parseRetryAfter(new Headers())).toBe(60);
  });
});
