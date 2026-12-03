import type { FastifyBaseLogger } from 'fastify';
import {
  GatewayInvalidResponseError,
  GatewayRateLimitError,
  GatewayRequestError,
  GatewayTimeoutError,
} from '../gateways/gateway.errors';
import { PagsmileGateway, buyerIdFor } from '../gateways/pagsmile.gateway';
import type { CreateChargeInput } from '../gateways/payment-gateway';

const APP_ID = '16258292145316638';
const SECURITY_KEY = 'Pagsmile_sk_super_secret_value';
const NOW = new Date('2026-12-03T17:08:52.123Z');

const chargeInput: CreateChargeInput = {
  reference: '0b9a3c1e-1111-4222-8333-444455556666',
  amountInCents: 3990,
  currency: 'BRL',
  method: 'pix',
  description: '1x E-book: SQL Essencial',
  buyer: { name: 'Test User Name', email: 'Test@Example.com', document: '11032341882' },
};

/** Respostas reais observadas no sandbox da Pagsmile (dados do PIX encurtados). */
const SANDBOX = {
  created: {
    code: '10000',
    msg: 'Success',
    prepay_id: 'Y3dQ...FDB93411',
    trade_no: '2026120317085200400',
    out_trade_no: chargeInput.reference,
    web_url: '',
    pay_url: 'https://checkout-test.pagsmile.com/checkout?prepay_id=...',
    trade_status: 'PROCESSING',
    qr_code: '00020126580014br.gov.bcb.pix0136...',
    qr_code_url: 'https://gateway-test.pagsmile.com/api/trade/qrcode-img?prepay_id=...',
    qr_code_img: 'data:image/png;base64,...',
    expired: '7200',
  },
  invalidCpf: {
    code: '90001',
    msg: 'Bank Request Fail',
    sub_code: '71012',
    sub_msg: 'Invalid ID Number',
    trade_no: '2026120317290900404',
    out_trade_no: chargeInput.reference,
    trade_status: 'REFUSED',
  },
  invalidSignature: { code: '40002', msg: 'Business Failed', sub_code: 'invalid-signature', sub_msg: 'invalid signature' },
  duplicate: { code: '40002', msg: 'Business Failed', sub_code: 'duplicate-out_trade_no', sub_msg: 'out_trade_no is duplicate' },
  notExist: { code: '40002', msg: 'Business Failed', sub_code: 'not-exist', sub_msg: 'trade not exist' },
  queried: {
    code: '10000',
    msg: 'Success',
    trade_no: '2026120317085200400',
    out_trade_no: chargeInput.reference,
    method: 'PIX',
    trade_status: 'PROCESSING',
    order_currency: 'BRL',
    order_amount: 39.9,
    customer: { identification: { number: '11032341882', type: 'CPF' }, username: 'Test User Name' },
  },
  refundNotAllowed: {
    code: '40002',
    msg: 'Business Failed',
    sub_code: 'trade-status-mismatch',
    sub_msg: 'current status is not supported',
  },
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

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function setup(fetchImpl: jest.Mock, timeoutMs = 1_000) {
  const { logger, calls } = createLogger();
  const gateway = new PagsmileGateway(
    {
      baseUrl: 'https://gateway-test.pagsmile.com/',
      appId: APP_ID,
      securityKey: SECURITY_KEY,
      notifyUrl: 'https://api.example.com/webhooks/pagsmile',
      timeoutMs,
    },
    logger,
    { fetchFn: fetchImpl, now: () => NOW },
  );
  return { gateway, fetchImpl, logCalls: calls };
}

function sentRequest(fetchImpl: jest.Mock, call = 0) {
  const [url, init] = fetchImpl.mock.calls[call] as [string, RequestInit];
  return { url, init, body: JSON.parse(init.body as string), headers: init.headers as Record<string, string> };
}

async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('a promise deveria ter sido rejeitada');
}

describe('PagsmileGateway.createCharge', () => {
  it('monta a requisição no formato da Pagsmile', async () => {
    const { gateway, fetchImpl } = setup(jest.fn().mockResolvedValue(jsonResponse(SANDBOX.created)));

    await gateway.createCharge(chargeInput);

    const { url, body, headers } = sentRequest(fetchImpl);
    expect(url).toBe('https://gateway-test.pagsmile.com/trade/pay');
    expect(headers.Authorization).toBe(`Basic ${Buffer.from(`${APP_ID}:${SECURITY_KEY}`).toString('base64')}`);
    expect(body).toEqual({
      app_id: APP_ID,
      timestamp: '2026-12-03 17:08:52',
      method: 'PIX',
      out_trade_no: chargeInput.reference,
      notify_url: 'https://api.example.com/webhooks/pagsmile',
      subject: chargeInput.description,
      content: chargeInput.description,
      order_amount: '39.90',
      order_currency: 'BRL',
      buyer_id: buyerIdFor('test@example.com'),
      customer: {
        name: 'Test User Name',
        email: 'Test@Example.com',
        identify: { type: 'CPF', number: '11032341882' },
      },
    });
  });

  it('PIX criado (PROCESSING): status pending, com trade_no e código PIX', async () => {
    const { gateway } = setup(jest.fn().mockResolvedValue(jsonResponse(SANDBOX.created)));

    await expect(gateway.createCharge(chargeInput)).resolves.toEqual({
      gatewayTransactionId: '2026120317085200400',
      status: 'pending',
      rawStatus: 'PROCESSING',
      pixCode: '00020126580014br.gov.bcb.pix0136...',
    });
  });

  it('CPF recusado (code 90001 + REFUSED) é uma recusa de negócio, não um erro', async () => {
    const { gateway } = setup(jest.fn().mockResolvedValue(jsonResponse(SANDBOX.invalidCpf)));

    await expect(gateway.createCharge(chargeInput)).resolves.toEqual({
      gatewayTransactionId: '2026120317290900404',
      status: 'declined',
      rawStatus: 'REFUSED',
      pixCode: null,
    });
  });

  it('credencial inválida (HTTP 200 + invalid-signature): 502 genérico, sem vazar a chave', async () => {
    const { gateway, logCalls } = setup(jest.fn().mockResolvedValue(jsonResponse(SANDBOX.invalidSignature)));

    const error = await captureError(gateway.createCharge(chargeInput));

    expect(error).toBeInstanceOf(GatewayRequestError);
    expect(error).toMatchObject({ statusCode: 502, code: 'GATEWAY_ERROR', retryable: false });
    const logs = JSON.stringify(logCalls);
    expect(logs).toContain('invalid-signature');
    expect(logs).toContain('PAGSMILE_SECURITY_KEY');
    expect(logs).not.toContain(SECURITY_KEY);
    expect(logs).not.toContain(Buffer.from(`${APP_ID}:${SECURITY_KEY}`).toString('base64'));
  });

  it('out_trade_no duplicado: 502, a Pagsmile impede cobrar o mesmo pedido duas vezes', async () => {
    const { gateway } = setup(jest.fn().mockResolvedValue(jsonResponse(SANDBOX.duplicate)));

    await expect(gateway.createCharge(chargeInput)).rejects.toBeInstanceOf(GatewayRequestError);
  });

  it('nunca registra dados pessoais do comprador nos logs', async () => {
    const { gateway, logCalls } = setup(jest.fn().mockResolvedValue(jsonResponse(SANDBOX.created)));

    await gateway.createCharge(chargeInput);

    const logs = JSON.stringify(logCalls);
    expect(logCalls.length).toBeGreaterThan(0);
    expect(logs).not.toContain('11032341882');
    expect(logs).not.toContain('Test@Example.com');
  });

  it.each([
    ['sucesso sem trade_no', { code: '10000', trade_status: 'PROCESSING' }],
    ['status desconhecido', { ...SANDBOX.created, trade_status: 'TELEPORTED' }],
    ['sem code', { trade_no: '1', trade_status: 'PROCESSING' }],
  ])('resposta fora do contrato (%s): GatewayInvalidResponseError', async (_case, body) => {
    const { gateway } = setup(jest.fn().mockResolvedValue(jsonResponse(body)));

    await expect(gateway.createCharge(chargeInput)).rejects.toBeInstanceOf(GatewayInvalidResponseError);
  });

  it('erros de transporte usam o mesmo tratamento do cliente HTTP compartilhado', async () => {
    const neverAnswers = jest.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const timeout = setup(neverAnswers, 30);
    await expect(timeout.gateway.createCharge(chargeInput)).rejects.toBeInstanceOf(GatewayTimeoutError);

    const rateLimited = setup(jest.fn().mockResolvedValue(jsonResponse({}, 429, { 'Retry-After': '9' })));
    await expect(rateLimited.gateway.createCharge(chargeInput)).rejects.toBeInstanceOf(GatewayRateLimitError);
  });
});

describe('PagsmileGateway.getCharge', () => {
  it('consulta pelo trade_no quando ele existe', async () => {
    const { gateway, fetchImpl } = setup(jest.fn().mockResolvedValue(jsonResponse(SANDBOX.queried)));

    const result = await gateway.getCharge({ reference: chargeInput.reference, gatewayTransactionId: '2026120317085200400' });

    const { url, body } = sentRequest(fetchImpl);
    expect(url).toBe('https://gateway-test.pagsmile.com/trade/query');
    expect(body).toEqual({ app_id: APP_ID, timestamp: '2026-12-03 17:08:52', trade_no: '2026120317085200400' });
    expect(result).toEqual({ gatewayTransactionId: '2026120317085200400', status: 'pending', rawStatus: 'PROCESSING' });
  });

  it('sem trade_no (criação terminou em timeout), consulta pela referência', async () => {
    const { gateway, fetchImpl } = setup(jest.fn().mockResolvedValue(jsonResponse(SANDBOX.queried)));

    await gateway.getCharge({ reference: chargeInput.reference, gatewayTransactionId: null });

    expect(sentRequest(fetchImpl).body).toEqual({
      app_id: APP_ID,
      timestamp: '2026-12-03 17:08:52',
      out_trade_no: chargeInput.reference,
    });
  });

  it('cobrança inexistente (not-exist): devolve null', async () => {
    const { gateway } = setup(jest.fn().mockResolvedValue(jsonResponse(SANDBOX.notExist)));

    await expect(gateway.getCharge({ reference: 'x', gatewayTransactionId: null })).resolves.toBeNull();
  });

  it.each([
    ['INITIAL', 'pending'],
    ['PROCESSING', 'pending'],
    ['RISK_CONTROLLING', 'pending'],
    ['SUCCESS', 'approved'],
    ['REFUND_VERIFYING', 'approved'],
    ['REFUND_PROCESSING', 'approved'],
    ['REFUND_REVOKE', 'approved'],
    ['REFUND_REFUSED', 'approved'],
    ['REFUNDED', 'refunded'],
    ['REFUSED', 'declined'],
    ['REFUSE_FAILED', 'declined'],
    ['CANCEL', 'failed'],
    ['EXPIRED', 'failed'],
  ])('mapeia %s para %s', async (rawStatus, status) => {
    const { gateway } = setup(jest.fn().mockResolvedValue(jsonResponse({ ...SANDBOX.queried, trade_status: rawStatus })));

    await expect(gateway.getCharge({ reference: 'x', gatewayTransactionId: '1' })).resolves.toMatchObject({
      status,
      rawStatus,
    });
  });
});

describe('PagsmileGateway.refundCharge', () => {
  it('pede o reembolso do valor total e devolve o status assíncrono', async () => {
    const { gateway, fetchImpl } = setup(
      jest.fn().mockResolvedValue(jsonResponse({ code: '10000', msg: 'Success', refund_status: 'REFUND_PROCESSING' })),
    );

    const result = await gateway.refundCharge({
      gatewayTransactionId: '2026120317085200400',
      amountInCents: 3990,
      currency: 'BRL',
      reason: 'Cliente desistiu',
    });

    const { url, body } = sentRequest(fetchImpl);
    expect(url).toBe('https://gateway-test.pagsmile.com/trade/refund');
    expect(body).toEqual({
      app_id: APP_ID,
      timestamp: '2026-12-03 17:08:52',
      trade_no: '2026120317085200400',
      refund_currency: 'BRL',
      refund_amount: '39.90',
      refund_reason: 'Cliente desistiu',
    });
    expect(result).toEqual({ gatewayTransactionId: '2026120317085200400', rawStatus: 'REFUND_PROCESSING' });
  });

  it('gateway recusa (trade-status-mismatch): GatewayRequestError', async () => {
    const { gateway } = setup(jest.fn().mockResolvedValue(jsonResponse(SANDBOX.refundNotAllowed)));

    await expect(
      gateway.refundCharge({ gatewayTransactionId: '1', amountInCents: 3990, currency: 'BRL' }),
    ).rejects.toBeInstanceOf(GatewayRequestError);
  });
});

describe('buyerIdFor', () => {
  it('é estável, ignora maiúsculas e não contém o e-mail', () => {
    expect(buyerIdFor('Test@Example.com')).toBe(buyerIdFor('test@example.com'));
    expect(buyerIdFor('test@example.com')).toMatch(/^buyer_[0-9a-f]{24}$/);
    expect(buyerIdFor('test@example.com')).not.toBe(buyerIdFor('outra@example.com'));
  });
});
