import { Prisma, type PaymentStatus, type Product } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import type { ProductRepository } from '../../products/product.repository';
import {
  GatewayInvalidResponseError,
  GatewayRequestError,
  GatewayTimeoutError,
  GatewayUnavailableError,
} from '../gateways/gateway.errors';
import type { PaymentGateway } from '../gateways/payment-gateway';
import { PaymentStatusChangedError, type PaymentRepository, type PaymentWithRelations } from '../repositories/payment.repository';
import type { WebhookEventRepository } from '../repositories/webhook-event.repository';
import type { CreatePaymentBody } from '../schemas/payment.schemas';
import { PaymentService, hashRequest, parseDateBoundary } from '../services/payment.service';

const EBOOK: Product = {
  id: 'a0000000-0000-4000-8000-000000000001',
  sku: 'EBOOK',
  name: 'E-book',
  type: 'ebook',
  priceInCents: 3990,
  active: true,
  createdAt: new Date(),
  updatedAt: new Date(),
};
const COURSE: Product = { ...EBOOK, id: 'a0000000-0000-4000-8000-000000000002', sku: 'COURSE', name: 'Curso', type: 'course', priceInCents: 19700 };

const input: CreatePaymentBody = {
  buyer: { name: 'Maria Silva', email: 'maria@example.com', document: '11032341882' },
  items: [
    { productId: EBOOK.id, quantity: 2 },
    { productId: COURSE.id, quantity: 1 },
  ],
  paymentMethod: 'pix',
};

function fakePayment(overrides: Partial<PaymentWithRelations> = {}): PaymentWithRelations {
  return {
    id: 'p-1',
    status: 'pending',
    method: 'pix',
    amountInCents: 27680,
    currency: 'BRL',
    buyerName: 'Maria Silva',
    buyerEmail: 'maria@example.com',
    buyerDocument: '11032341882',
    gatewayProvider: 'fake',
    idempotencyKey: null,
    requestHash: null,
    gatewayTransactionId: null,
    gatewayStatus: null,
    pixCode: null,
    failureCode: null,
    failureMessage: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    items: [],
    statusHistory: [],
    ...overrides,
  };
}

function setup() {
  const payments = {
    findById: jest.fn(),
    findByIdempotencyKey: jest.fn().mockResolvedValue(null),
    createPending: jest.fn().mockResolvedValue(fakePayment()),
    transition: jest.fn(async (id: string, _from: PaymentStatus, to: PaymentStatus) => fakePayment({ id, status: to })),
    update: jest.fn(async (id: string) => fakePayment({ id, status: 'processing' })),
    list: jest.fn(),
  };
  const products = { findActiveByIds: jest.fn().mockResolvedValue([EBOOK, COURSE]), listActive: jest.fn() };
  const gateway = {
    name: 'fake',
    createCharge: jest
      .fn()
      .mockResolvedValue({ gatewayTransactionId: 'gw-1', status: 'approved', rawStatus: 'SUCCESS', pixCode: 'PIX' }),
    refundCharge: jest.fn().mockResolvedValue({ gatewayTransactionId: 'gw-1', rawStatus: 'REFUND_PROCESSING' }),
    getCharge: jest
      .fn()
      .mockResolvedValue({ gatewayTransactionId: 'gw-1', status: 'approved', rawStatus: 'SUCCESS' }),
  };
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const webhookEvents = { exists: jest.fn().mockResolvedValue(false), record: jest.fn().mockResolvedValue(true) };

  const service = new PaymentService(
    payments as unknown as PaymentRepository,
    products as unknown as ProductRepository,
    gateway as unknown as PaymentGateway,
    logger as unknown as FastifyBaseLogger,
    webhookEvents as unknown as WebhookEventRepository,
  );
  return { service, payments, products, gateway, logger, webhookEvents };
}

async function captureError(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as Error & { statusCode?: number; code?: string; details?: Record<string, unknown> };
  }
  throw new Error('deveria ter lançado');
}

describe('PaymentService.createPayment', () => {
  it('calcula o total pelo catálogo e congela nome e preço de cada item', async () => {
    const { service, payments } = setup();

    await service.createPayment(input);

    expect(payments.createPending).toHaveBeenCalledWith(
      expect.objectContaining({
        amountInCents: 2 * 3990 + 19700,
        currency: 'BRL',
        items: [
          { productId: EBOOK.id, productName: 'E-book', unitPriceInCents: 3990, quantity: 2 },
          { productId: COURSE.id, productName: 'Curso', unitPriceInCents: 19700, quantity: 1 },
        ],
      }),
    );
  });

  it('passa por pending -> processing antes de chamar o gateway', async () => {
    const { service, payments, gateway } = setup();

    await service.createPayment(input);

    expect(payments.transition).toHaveBeenNthCalledWith(1, 'p-1', 'pending', 'processing', expect.any(Object));
    const processingOrder = payments.transition.mock.invocationCallOrder[0]!;
    expect(processingOrder).toBeLessThan(gateway.createCharge.mock.invocationCallOrder[0]!);
  });

  it.each([
    ['approved', 'paid', undefined],
    ['declined', 'failed', 'PAYMENT_DECLINED'],
    ['failed', 'failed', 'PAYMENT_FAILED'],
  ])('resultado "%s" do gateway leva a "%s"', async (gatewayStatus, finalStatus, failureCode) => {
    const { service, payments, gateway } = setup();
    gateway.createCharge.mockResolvedValueOnce({
      gatewayTransactionId: 'gw-1',
      status: gatewayStatus,
      rawStatus: gatewayStatus.toUpperCase(),
      pixCode: null,
    });

    await service.createPayment(input);

    expect(payments.transition).toHaveBeenLastCalledWith(
      'p-1',
      'processing',
      finalStatus,
      expect.objectContaining({
        data: expect.objectContaining({
          gatewayTransactionId: 'gw-1',
          gatewayStatus: gatewayStatus.toUpperCase(),
          ...(failureCode && { failureCode }),
        }),
      }),
    );
  });

  it('resultado "pending" mantém o pagamento em processing, só gravando os dados do gateway', async () => {
    const { service, payments, gateway } = setup();
    gateway.createCharge.mockResolvedValueOnce({
      gatewayTransactionId: 'gw-1',
      status: 'pending',
      rawStatus: 'PROCESSING',
      pixCode: 'PIX',
    });

    await service.createPayment(input);

    expect(payments.transition).toHaveBeenCalledTimes(1); // só pending -> processing
    expect(payments.update).toHaveBeenCalledWith('p-1', {
      gatewayTransactionId: 'gw-1',
      gatewayStatus: 'PROCESSING',
      pixCode: 'PIX',
    });
  });

  it('produto indisponível: 422 sem gravar nada nem chamar o gateway', async () => {
    const { service, payments, products, gateway } = setup();
    products.findActiveByIds.mockResolvedValueOnce([EBOOK]);

    const error = await captureError(service.createPayment(input));

    expect(error).toMatchObject({ statusCode: 422, code: 'PRODUCT_NOT_AVAILABLE', details: { productIds: [COURSE.id] } });
    expect(payments.createPending).not.toHaveBeenCalled();
    expect(gateway.createCharge).not.toHaveBeenCalled();
  });

  describe('falhas de integração', () => {
    it.each([
      ['timeout', new GatewayTimeoutError(8000)],
      ['resposta inválida', new GatewayInvalidResponseError()],
    ])('%s: resultado incerto, mantém processing e registra o motivo', async (_case, gatewayError) => {
      const { service, payments, gateway } = setup();
      gateway.createCharge.mockRejectedValueOnce(gatewayError);

      const error = await captureError(service.createPayment(input));

      expect(error).toBe(gatewayError);
      expect(error.details).toMatchObject({ paymentId: 'p-1' });
      expect(payments.update).toHaveBeenCalledWith('p-1', expect.objectContaining({ failureCode: gatewayError.code }));
      expect(payments.transition).toHaveBeenCalledTimes(1); // não foi para failed
    });

    it.each([
      ['indisponível', new GatewayUnavailableError()],
      ['erro HTTP', new GatewayRequestError(500)],
    ])('%s: o gateway não processou, então o pagamento vai para failed', async (_case, gatewayError) => {
      const { service, payments, gateway } = setup();
      gateway.createCharge.mockRejectedValueOnce(gatewayError);

      await captureError(service.createPayment(input));

      expect(payments.transition).toHaveBeenLastCalledWith(
        'p-1',
        'processing',
        'failed',
        expect.objectContaining({ data: expect.objectContaining({ failureCode: gatewayError.code }) }),
      );
    });

    it('se gravar a falha também falhar, devolve o erro original do gateway e registra no log', async () => {
      const { service, payments, gateway, logger } = setup();
      const gatewayError = new GatewayUnavailableError();
      gateway.createCharge.mockRejectedValueOnce(gatewayError);
      payments.transition
        .mockImplementationOnce(async (id: string) => fakePayment({ id, status: 'processing' }))
        .mockRejectedValueOnce(new Error('banco caiu'));

      const error = await captureError(service.createPayment(input));

      expect(error).toBe(gatewayError);
      expect(logger.error).toHaveBeenCalled();
    });
  });

  describe('idempotência', () => {
    it('mesma chave e mesmo corpo: devolve o existente sem recalcular nem cobrar', async () => {
      const { service, payments, products, gateway } = setup();
      const existing = fakePayment({ status: 'paid', idempotencyKey: 'key-1', requestHash: hashRequest(input) });
      payments.findByIdempotencyKey.mockResolvedValueOnce(existing);

      const result = await service.createPayment(input, 'key-1');

      expect(result).toEqual({ payment: existing, replayed: true });
      expect(products.findActiveByIds).not.toHaveBeenCalled();
      expect(gateway.createCharge).not.toHaveBeenCalled();
    });

    it('mesma chave com corpo diferente: 422 IDEMPOTENCY_KEY_REUSED', async () => {
      const { service, payments } = setup();
      payments.findByIdempotencyKey.mockResolvedValueOnce(fakePayment({ requestHash: 'outro-hash' }));

      const error = await captureError(service.createPayment(input, 'key-1'));

      expect(error).toMatchObject({ statusCode: 422, code: 'IDEMPOTENCY_KEY_REUSED' });
    });

    it('corrida na mesma chave (UNIQUE violado): devolve o pagamento criado pela outra requisição', async () => {
      const { service, payments, gateway } = setup();
      const winner = fakePayment({ id: 'p-winner', idempotencyKey: 'key-1', requestHash: hashRequest(input) });
      payments.findByIdempotencyKey.mockResolvedValueOnce(null).mockResolvedValueOnce(winner);
      payments.createPending.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
          meta: { target: ['idempotency_key'] },
        }),
      );

      const result = await service.createPayment(input, 'key-1');

      expect(result).toEqual({ payment: winner, replayed: true });
      expect(gateway.createCharge).not.toHaveBeenCalled();
    });

    it('grava a chave e o hash do corpo no novo pagamento', async () => {
      const { service, payments } = setup();

      await service.createPayment(input, 'key-1');

      expect(payments.createPending).toHaveBeenCalledWith(
        expect.objectContaining({ idempotencyKey: 'key-1', requestHash: hashRequest(input) }),
      );
    });
  });
});

describe('PaymentService.refundPayment', () => {
  it('reembolsa no gateway e só depois grava refunded', async () => {
    const { service, payments, gateway } = setup();
    payments.findById.mockResolvedValueOnce(fakePayment({ status: 'paid', gatewayTransactionId: 'gw-1' }));

    await service.refundPayment('p-1', 'motivo');

    expect(gateway.refundCharge).toHaveBeenCalledWith({
      gatewayTransactionId: 'gw-1',
      amountInCents: 27680,
      currency: 'BRL',
      reason: 'motivo',
    });
    expect(payments.transition).toHaveBeenCalledWith('p-1', 'paid', 'refunded', expect.any(Object));
    expect(gateway.refundCharge.mock.invocationCallOrder[0]!).toBeLessThan(payments.transition.mock.invocationCallOrder[0]!);
  });

  it.each<PaymentStatus>(['pending', 'processing', 'failed', 'refunded'])(
    'status %s: 422 PAYMENT_NOT_REFUNDABLE sem chamar o gateway',
    async (status) => {
      const { service, payments, gateway } = setup();
      payments.findById.mockResolvedValueOnce(fakePayment({ status }));

      const error = await captureError(service.refundPayment('p-1'));

      expect(error).toMatchObject({ statusCode: 422, code: 'PAYMENT_NOT_REFUNDABLE' });
      expect(gateway.refundCharge).not.toHaveBeenCalled();
    },
  );

  it('falha do gateway: não muda o status e informa o paymentId', async () => {
    const { service, payments, gateway } = setup();
    payments.findById.mockResolvedValueOnce(fakePayment({ status: 'paid', gatewayTransactionId: 'gw-1' }));
    gateway.refundCharge.mockRejectedValueOnce(new GatewayUnavailableError());

    const error = await captureError(service.refundPayment('p-1'));

    expect(error).toMatchObject({ statusCode: 503, details: { paymentId: 'p-1' } });
    expect(payments.transition).not.toHaveBeenCalled();
  });

  it('pagamento inexistente: 404', async () => {
    const { service, payments } = setup();
    payments.findById.mockResolvedValueOnce(null);

    await expect(service.refundPayment('nope')).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('PaymentService.listPayments', () => {
  it('converte o período em limites do dia e calcula o total de páginas', async () => {
    const { service, payments } = setup();
    payments.list.mockResolvedValueOnce({ data: [], total: 41 });

    const result = await service.listPayments({ page: 2, pageSize: 20, createdFrom: '2026-12-01', createdTo: '2026-12-03' });

    expect(payments.list).toHaveBeenCalledWith(
      expect.objectContaining({
        createdFrom: new Date('2026-12-01T00:00:00.000Z'),
        createdTo: new Date('2026-12-03T23:59:59.999Z'),
        page: 2,
        pageSize: 20,
      }),
    );
    expect(result.meta).toEqual({ page: 2, pageSize: 20, total: 41, totalPages: 3 });
  });
});

describe('helpers', () => {
  it('hashRequest ignora a ordem das chaves e campos undefined', () => {
    expect(hashRequest({ a: 1, b: { c: 2, d: 3 } })).toBe(hashRequest({ b: { d: 3, c: 2 }, a: 1, e: undefined }));
  });

  it('hashRequest muda quando qualquer valor muda', () => {
    expect(hashRequest(input)).not.toBe(hashRequest({ ...input, paymentMethod: 'pix', items: [{ productId: EBOOK.id, quantity: 3 }] }));
    expect(hashRequest(input)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('parseDateBoundary trata data simples e mantém data-hora ISO', () => {
    expect(parseDateBoundary('2026-12-03', 'start').toISOString()).toBe('2026-12-03T00:00:00.000Z');
    expect(parseDateBoundary('2026-12-03', 'end').toISOString()).toBe('2026-12-03T23:59:59.999Z');
    expect(parseDateBoundary('2026-12-03T10:30:00-03:00', 'end').toISOString()).toBe('2026-12-03T13:30:00.000Z');
  });
});

describe('PaymentService.handleGatewayNotification', () => {
  const PAYMENT_ID = '0b9a3c1e-1111-4222-8333-444455556666';
  const base = {
    provider: 'pagsmile',
    reference: PAYMENT_ID,
    gatewayTransactionId: 'gw-1',
    rawStatus: 'SUCCESS',
    status: 'approved' as const,
  };

  it('evento já registrado: duplicate, sem consultar nem alterar o pagamento', async () => {
    const { service, payments, webhookEvents } = setup();
    webhookEvents.exists.mockResolvedValueOnce(true);

    const result = await service.handleGatewayNotification(base);

    expect(result.outcome).toBe('duplicate');
    expect(payments.findById).not.toHaveBeenCalled();
    expect(webhookEvents.record).not.toHaveBeenCalled();
  });

  it('processing + SUCCESS: aplica, grava o evento com a chave trade_no:status', async () => {
    const { service, payments, webhookEvents } = setup();
    payments.findById.mockResolvedValueOnce(
      fakePayment({ id: PAYMENT_ID, status: 'processing', gatewayTransactionId: 'gw-1' }),
    );

    const result = await service.handleGatewayNotification(base);

    expect(result).toEqual({ outcome: 'applied', paymentId: PAYMENT_ID, paymentStatus: 'paid' });
    expect(payments.transition).toHaveBeenCalledWith(PAYMENT_ID, 'processing', 'paid', expect.any(Object));
    expect(webhookEvents.record).toHaveBeenCalledWith({
      provider: 'pagsmile',
      eventKey: 'gw-1:SUCCESS',
      paymentId: PAYMENT_ID,
      rawStatus: 'SUCCESS',
      outcome: 'applied',
    });
  });

  it('referência que não é UUID: ignored, sem consultar o banco', async () => {
    const { service, payments, webhookEvents } = setup();

    const result = await service.handleGatewayNotification({ ...base, reference: 'pedido-123' });

    expect(result.outcome).toBe('ignored');
    expect(payments.findById).not.toHaveBeenCalled();
    expect(webhookEvents.record).toHaveBeenCalledWith(expect.objectContaining({ paymentId: null, outcome: 'ignored' }));
  });

  it('corrida: outra entrega mudou o pagamento antes (409 interno) -> duplicate, sem gravar o evento', async () => {
    const { service, payments, webhookEvents } = setup();
    payments.findById.mockResolvedValueOnce(fakePayment({ id: PAYMENT_ID, status: 'processing' }));
    payments.transition.mockRejectedValueOnce(new PaymentStatusChangedError(PAYMENT_ID, 'processing'));

    const result = await service.handleGatewayNotification(base);

    expect(result.outcome).toBe('duplicate');
    expect(webhookEvents.record).not.toHaveBeenCalled();
  });

  it('corrida: outra entrega gravou o evento primeiro (UNIQUE) -> duplicate', async () => {
    const { service, payments, webhookEvents } = setup();
    payments.findById.mockResolvedValueOnce(fakePayment({ id: PAYMENT_ID, status: 'failed' }));
    webhookEvents.record.mockResolvedValueOnce(false);

    const result = await service.handleGatewayNotification(base);

    expect(result.outcome).toBe('duplicate');
  });
});
