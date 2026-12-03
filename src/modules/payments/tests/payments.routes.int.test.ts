import request from 'supertest';
import type { App } from '../../../app';
import { ADMIN_API_KEY, CLIENT_API_KEY } from '../../../../test/helpers/api-keys';
import { buildTestApp } from '../../../../test/helpers/app';
import { PRODUCTS, resetDatabase, testPrisma } from '../../../../test/helpers/database';
import { FakeGateway } from '../../../../test/helpers/fake-gateway';
import type { GatewayChargeStatus } from '../gateways/payment-gateway';
import {
  GatewayInvalidResponseError,
  GatewayRateLimitError,
  GatewayRequestError,
  GatewayTimeoutError,
  GatewayUnavailableError,
  type PaymentGatewayError,
} from '../gateways/gateway.errors';

const UNKNOWN_ID = '11111111-1111-4111-8111-111111111111';

function validBody(overrides: Record<string, unknown> = {}) {
  return {
    buyer: { name: 'Maria Silva', email: 'Maria.Silva@Example.com', document: '11032341882' },
    items: [
      { productId: PRODUCTS.ebook.id, quantity: 2 },
      { productId: PRODUCTS.course.id, quantity: 1 },
    ],
    paymentMethod: 'pix',
    ...overrides,
  };
}

/** 2 x 39,90 + 1 x 197,00 */
const EXPECTED_TOTAL = 2 * PRODUCTS.ebook.priceInCents + PRODUCTS.course.priceInCents;

describe('Payments API (integração)', () => {
  let app: App;
  let gateway: FakeGateway;

  beforeAll(async () => {
    gateway = new FakeGateway();
    app = await buildTestApp(gateway);
  });

  beforeEach(async () => {
    await resetDatabase();
  });

  afterAll(async () => {
    await app.close();
    await testPrisma.$disconnect();
  });

  /** Requisições com a API key de cliente (papel client). */
  const api = () => request.agent(app.server).set('x-api-key', CLIENT_API_KEY);
  /** Requisições com a API key de administrador (necessária para reembolso). */
  const admin = () => request.agent(app.server).set('x-api-key', ADMIN_API_KEY);

  /** Cria um pagamento via API; `outcome` define o resultado da cobrança no gateway falso (padrão: aprovado). */
  async function createPayment(overrides: Record<string, unknown> = {}, outcome?: GatewayChargeStatus) {
    if (outcome) gateway.nextChargeStatus(outcome);
    const response = await api().post('/payments').send(validBody(overrides)).expect(201);
    return response.body;
  }

  // -------------------------------------------------------------------------
  describe('POST /payments', () => {
    it('201: cria o pagamento aprovado, com total calculado pelo catálogo', async () => {
      const response = await api().post('/payments').send(validBody());

      expect(response.status).toBe(201);
      expect(response.headers.location).toBe(`/payments/${response.body.id}`);
      expect(response.body).toMatchObject({
        status: 'paid',
        paymentMethod: 'pix',
        amountInCents: EXPECTED_TOTAL,
        currency: 'BRL',
        buyer: { name: 'Maria Silva', email: 'maria.silva@example.com', document: '***.323.418-**' },
        failure: null,
        gateway: {
          provider: 'fake-gateway',
          transactionId: `fake_${response.body.id}`,
          status: 'SUCCESS',
          pixCode: `SIMULATED_PIX_${response.body.id}`,
        },
      });
      expect(response.body.items).toEqual(
        expect.arrayContaining([
          {
            productId: PRODUCTS.ebook.id,
            productName: PRODUCTS.ebook.name,
            unitPriceInCents: 3990,
            quantity: 2,
            subtotalInCents: 7980,
          },
          {
            productId: PRODUCTS.course.id,
            productName: PRODUCTS.course.name,
            unitPriceInCents: 19700,
            quantity: 1,
            subtotalInCents: 19700,
          },
        ]),
      );
      expect(response.body.statusHistory.map((h: { from: string; to: string }) => [h.from, h.to])).toEqual([
        [null, 'pending'],
        ['pending', 'processing'],
        ['processing', 'paid'],
      ]);
    });

    it('envia ao gateway o valor do catálogo e o ID do pagamento como referência', async () => {
      const { id } = await createPayment();

      expect(gateway.createCharge).toHaveBeenCalledTimes(1);
      expect(gateway.createCharge).toHaveBeenCalledWith(
        expect.objectContaining({
          reference: id,
          amountInCents: EXPECTED_TOTAL,
          currency: 'BRL',
          method: 'pix',
          buyer: { name: 'Maria Silva', email: 'maria.silva@example.com', document: '11032341882' },
        }),
      );
    });

    it('persiste o pagamento, os itens e cada transição com timestamp', async () => {
      const { id } = await createPayment();

      const stored = await testPrisma.payment.findUniqueOrThrow({
        where: { id },
        include: { items: true, statusHistory: { orderBy: { createdAt: 'asc' } } },
      });
      expect(stored.status).toBe('paid');
      expect(stored.items).toHaveLength(2);
      expect(stored.statusHistory.map((h) => h.toStatus)).toEqual(['pending', 'processing', 'paid']);
      stored.statusHistory.forEach((h) => expect(h.createdAt).toBeInstanceOf(Date));
    });

    it('201: pagamento recusado pelo gateway é criado com status "failed" (não é erro HTTP)', async () => {
      gateway.nextChargeStatus('declined');

      const response = await api().post('/payments').send(validBody()).expect(201);

      expect(response.body.status).toBe('failed');
      expect(response.body.failure).toEqual({
        code: 'PAYMENT_DECLINED',
        message: 'Pagamento recusado pelo gateway.',
      });
      expect(response.body.gateway.status).toBe('REFUSED');
    });

    it('201: falha informada pelo gateway gera status "failed" com PAYMENT_FAILED', async () => {
      gateway.nextChargeStatus('failed');

      const response = await api().post('/payments').send(validBody()).expect(201);

      expect(response.body).toMatchObject({ status: 'failed', failure: { code: 'PAYMENT_FAILED' } });
    });

    it('201: PIX aguardando pagamento fica "processing", com o código PIX', async () => {
      gateway.nextChargeStatus('pending');

      const response = await api().post('/payments').send(validBody()).expect(201);

      expect(response.body).toMatchObject({ status: 'processing', failure: null, gateway: { status: 'PROCESSING' } });
      expect(response.body.gateway.pixCode).toEqual(expect.any(String));
    });

    it('aceita CPF com pontuação, grava só os dígitos e nunca devolve o CPF completo', async () => {
      const response = await api()
        .post('/payments')
        .send(validBody({ buyer: { name: 'Maria Silva', email: 'maria@example.com', document: '110.323.418-82' } }))
        .expect(201);

      expect(response.body.buyer.document).toBe('***.323.418-**');
      expect(JSON.stringify(response.body)).not.toContain('11032341882');
      const stored = await testPrisma.payment.findUniqueOrThrow({ where: { id: response.body.id } });
      expect(stored.buyerDocument).toBe('11032341882');
      expect(stored.gatewayProvider).toBe('fake-gateway');
    });

    it('nunca expõe a chave de idempotência nem o hash da requisição', async () => {
      const response = await api()
        .post('/payments')
        .set('Idempotency-Key', 'secret-key-123456')
        .send(validBody())
        .expect(201);

      const body = JSON.stringify(response.body);
      expect(body).not.toContain('secret-key-123456');
      expect(response.body).not.toHaveProperty('idempotencyKey');
      expect(response.body).not.toHaveProperty('requestHash');
    });

    describe('400: validação de entrada', () => {
      it.each([
        ['sem comprador', { buyer: undefined }, 'buyer'],
        ['e-mail inválido', { buyer: { name: 'Maria', email: 'nao-e-email' } }, 'buyer.email'],
        ['nome curto demais', { buyer: { name: 'M', email: 'm@example.com' } }, 'buyer.name'],
        ['sem itens', { items: [] }, 'items'],
        ['quantidade zero', { items: [{ productId: PRODUCTS.ebook.id, quantity: 0 }] }, 'items.0.quantity'],
        ['quantidade fracionada', { items: [{ productId: PRODUCTS.ebook.id, quantity: 1.5 }] }, 'items.0.quantity'],
        ['productId não-UUID', { items: [{ productId: '123', quantity: 1 }] }, 'items.0.productId'],
        [
          'produto repetido',
          {
            items: [
              { productId: PRODUCTS.ebook.id, quantity: 1 },
              { productId: PRODUCTS.ebook.id, quantity: 1 },
            ],
          },
          'items',
        ],
        ['sem CPF', { buyer: { name: 'Maria', email: 'm@example.com' } }, 'buyer.document'],
        ['CPF com dígito errado', { buyer: { name: 'Maria', email: 'm@example.com', document: '11032341883' } }, 'buyer.document'],
        ['CPF repetido', { buyer: { name: 'Maria', email: 'm@example.com', document: '11111111111' } }, 'buyer.document'],
        ['método não suportado', { paymentMethod: 'credit_card' }, 'paymentMethod'],
        ['campo de simulação (não existe nesta API)', { simulatedOutcome: 'approved' }, 'simulatedOutcome'],
        ['tentativa de enviar o preço', { amountInCents: 1 }, 'amountInCents'],
        [
          'preço dentro do item',
          { items: [{ productId: PRODUCTS.ebook.id, quantity: 1, priceInCents: 1 }] },
          'items.0.priceInCents',
        ],
      ])('%s', async (_case, overrides, field) => {
        const response = await api().post('/payments').send(validBody(overrides));

        expect(response.status).toBe(400);
        expect(response.body.code).toBe('VALIDATION_ERROR');
        expect(response.body.details.location).toBe('body');
        expect(response.body.details.issues).toEqual(expect.arrayContaining([expect.objectContaining({ field })]));
        expect(gateway.createCharge).not.toHaveBeenCalled();
        expect(await testPrisma.payment.count()).toBe(0);
      });

      it('JSON malformado', async () => {
        const response = await api()
          .post('/payments')
          .set('Content-Type', 'application/json')
          .send('{"buyer": ');

        expect(response.status).toBe(400);
        expect(response.body).toEqual({ code: 'INVALID_JSON', message: expect.any(String) });
      });

      it('Idempotency-Key fora do formato', async () => {
        const response = await api().post('/payments').set('Idempotency-Key', 'curta').send(validBody());

        expect(response.status).toBe(400);
        expect(response.body.details).toMatchObject({ location: 'headers' });
      });
    });

    describe('422: regras de negócio', () => {
      it('produto inexistente', async () => {
        const response = await api()
          .post('/payments')
          .send(validBody({ items: [{ productId: UNKNOWN_ID, quantity: 1 }] }));

        expect(response.status).toBe(422);
        expect(response.body).toEqual({
          code: 'PRODUCT_NOT_AVAILABLE',
          message: expect.any(String),
          details: { productIds: [UNKNOWN_ID] },
        });
        expect(gateway.createCharge).not.toHaveBeenCalled();
      });

      it('produto inativo não pode ser comprado', async () => {
        const response = await api()
          .post('/payments')
          .send(validBody({ items: [{ productId: PRODUCTS.inactive.id, quantity: 1 }] }));

        expect(response.status).toBe(422);
        expect(response.body.details.productIds).toEqual([PRODUCTS.inactive.id]);
      });
    });

    describe('idempotência (header Idempotency-Key)', () => {
      const key = 'order-7f3c2a1b-retry-safe';

      it('mesma chave e mesmo corpo: devolve o pagamento original sem cobrar de novo', async () => {
        const first = await api().post('/payments').set('Idempotency-Key', key).send(validBody()).expect(201);
        const second = await api().post('/payments').set('Idempotency-Key', key).send(validBody());

        expect(second.status).toBe(200);
        expect(second.headers['idempotent-replayed']).toBe('true');
        expect(second.body).toEqual(first.body);
        expect(gateway.createCharge).toHaveBeenCalledTimes(1);
        expect(await testPrisma.payment.count()).toBe(1);
      });

      it('mesma chave com outro corpo: 422 IDEMPOTENCY_KEY_REUSED', async () => {
        await api().post('/payments').set('Idempotency-Key', key).send(validBody()).expect(201);

        const response = await api()
          .post('/payments')
          .set('Idempotency-Key', key)
          .send(validBody({ items: [{ productId: PRODUCTS.ebook.id, quantity: 1 }] }));

        expect(response.status).toBe(422);
        expect(response.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
        expect(await testPrisma.payment.count()).toBe(1);
      });

      it('requisições simultâneas com a mesma chave criam um único pagamento', async () => {
        const responses = await Promise.all(
          Array.from({ length: 5 }, () => api().post('/payments').set('Idempotency-Key', key).send(validBody())),
        );

        const statuses = responses.map((r) => r.status).sort();
        expect(statuses).toEqual([200, 200, 200, 200, 201]);
        expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);
        expect(await testPrisma.payment.count()).toBe(1);
      });

      it('chaves diferentes criam pagamentos diferentes', async () => {
        await api().post('/payments').set('Idempotency-Key', `${key}-a`).send(validBody()).expect(201);
        await api().post('/payments').set('Idempotency-Key', `${key}-b`).send(validBody()).expect(201);

        expect(await testPrisma.payment.count()).toBe(2);
      });
    });

    describe('falhas de integração com o gateway', () => {
      it.each<[string, () => PaymentGatewayError, number, string, string]>([
        ['indisponível', () => new GatewayUnavailableError(), 503, 'GATEWAY_UNAVAILABLE', 'failed'],
        ['rate limit (429)', () => new GatewayRateLimitError(30), 503, 'GATEWAY_RATE_LIMITED', 'failed'],
        ['erro 5xx', () => new GatewayRequestError(500), 502, 'GATEWAY_ERROR', 'failed'],
        ['credenciais recusadas (401)', () => new GatewayRequestError(401), 502, 'GATEWAY_ERROR', 'failed'],
        ['resposta inválida', () => new GatewayInvalidResponseError(), 502, 'GATEWAY_INVALID_RESPONSE', 'processing'],
        ['timeout', () => new GatewayTimeoutError(8000), 504, 'GATEWAY_TIMEOUT', 'processing'],
      ])('%s: responde %i e o pagamento fica registrado', async (_case, makeError, httpStatus, code, finalStatus) => {
        gateway.createCharge.mockRejectedValueOnce(makeError());

        const response = await api().post('/payments').send(validBody());

        expect(response.status).toBe(httpStatus);
        expect(response.body.code).toBe(code);
        expect(response.body.details.paymentId).toEqual(expect.any(String));

        const stored = await api().get(`/payments/${response.body.details.paymentId}`).expect(200);
        expect(stored.body.status).toBe(finalStatus);
        expect(stored.body.failure.code).toBe(code);
      });

      it('rate limit devolve o header Retry-After', async () => {
        gateway.createCharge.mockRejectedValueOnce(new GatewayRateLimitError(30));

        const response = await api().post('/payments').send(validBody());

        expect(response.headers['retry-after']).toBe('30');
      });

      it('erro inesperado vira 500 genérico, sem vazar detalhes internos', async () => {
        gateway.createCharge.mockRejectedValueOnce(new Error('segredo interno: conexão xyz'));

        const response = await api().post('/payments').send(validBody());

        expect(response.status).toBe(500);
        expect(response.body).toEqual({ code: 'INTERNAL_ERROR', message: expect.any(String) });
        expect(JSON.stringify(response.body)).not.toContain('segredo');
      });
    });
  });

  // -------------------------------------------------------------------------
  describe('GET /payments/:id', () => {
    it('200: devolve detalhes, itens e histórico', async () => {
      const created = await createPayment();

      const response = await api().get(`/payments/${created.id}`).expect(200);

      expect(response.body).toEqual(created);
    });

    it('404: pagamento inexistente', async () => {
      const response = await api().get(`/payments/${UNKNOWN_ID}`);

      expect(response.status).toBe(404);
      expect(response.body).toEqual({
        code: 'NOT_FOUND',
        message: expect.any(String),
        details: { resource: 'Pagamento', id: UNKNOWN_ID },
      });
    });

    it('400: ID que não é UUID', async () => {
      const response = await api().get('/payments/123');

      expect(response.status).toBe(400);
      expect(response.body.details).toMatchObject({ location: 'params' });
    });
  });

  // -------------------------------------------------------------------------
  describe('GET /payments', () => {
    async function seedPayments() {
      const paid1 = await createPayment({ buyer: { name: 'Ana Souza', email: 'ana@example.com', document: '11032341882' } });
      const paid2 = await createPayment({ buyer: { name: 'Ana Souza', email: 'ana@example.com', document: '11032341882' } });
      const failed = await createPayment(
        { buyer: { name: 'Bruno Lima', email: 'bruno@example.com', document: '11032341882' } },
        'declined',
      );
      const processing = await createPayment(
        { buyer: { name: 'Carla Dias', email: 'carla@example.com', document: '11032341882' } },
        'pending',
      );
      // Datas controladas para testar os filtros por período.
      await testPrisma.payment.update({ where: { id: paid1.id }, data: { createdAt: new Date('2026-11-10T12:00:00Z') } });
      await testPrisma.payment.update({ where: { id: paid2.id }, data: { createdAt: new Date('2026-11-20T12:00:00Z') } });
      await testPrisma.payment.update({ where: { id: failed.id }, data: { createdAt: new Date('2026-11-30T23:59:00Z') } });
      await testPrisma.payment.update({
        where: { id: processing.id },
        data: { createdAt: new Date('2026-12-02T08:00:00Z') },
      });
      return { paid1, paid2, failed, processing };
    }

    it('lista do mais recente para o mais antigo, com metadados de paginação', async () => {
      const { paid1, paid2, failed, processing } = await seedPayments();

      const response = await api().get('/payments').expect(200);

      expect(response.body.data.map((p: { id: string }) => p.id)).toEqual([
        processing.id,
        failed.id,
        paid2.id,
        paid1.id,
      ]);
      expect(response.body.meta).toEqual({ page: 1, pageSize: 20, total: 4, totalPages: 1 });
      expect(response.body.data[0]).not.toHaveProperty('items');
    });

    it('pagina os resultados', async () => {
      const { paid1, paid2 } = await seedPayments();

      const response = await api().get('/payments?page=2&pageSize=2').expect(200);

      expect(response.body.data.map((p: { id: string }) => p.id)).toEqual([paid2.id, paid1.id]);
      expect(response.body.meta).toEqual({ page: 2, pageSize: 2, total: 4, totalPages: 2 });
    });

    it('página além do fim devolve lista vazia', async () => {
      await seedPayments();

      const response = await api().get('/payments?page=10&pageSize=2').expect(200);

      expect(response.body.data).toEqual([]);
      expect(response.body.meta.total).toBe(4);
    });

    it('filtra por status', async () => {
      const { failed } = await seedPayments();

      const response = await api().get('/payments?status=failed').expect(200);

      expect(response.body.data.map((p: { id: string }) => p.id)).toEqual([failed.id]);
    });

    it('filtra por e-mail do comprador, sem diferenciar maiúsculas', async () => {
      await seedPayments();

      const response = await api().get('/payments?buyerEmail=ANA@Example.com').expect(200);

      expect(response.body.meta.total).toBe(2);
      response.body.data.forEach((p: { buyer: { email: string } }) => expect(p.buyer.email).toBe('ana@example.com'));
    });

    it('filtra por período; data sem hora inclui o dia inteiro', async () => {
      const { paid2, failed } = await seedPayments();

      const response = await api().get('/payments?createdFrom=2026-11-15&createdTo=2026-11-30').expect(200);

      expect(response.body.data.map((p: { id: string }) => p.id)).toEqual([failed.id, paid2.id]);
    });

    it('combina filtros', async () => {
      const { paid2 } = await seedPayments();

      const response = await api()
        .get('/payments?status=paid&buyerEmail=ana@example.com&createdFrom=2026-11-15T00:00:00Z')
        .expect(200);

      expect(response.body.data.map((p: { id: string }) => p.id)).toEqual([paid2.id]);
    });

    it.each([
      ['status desconhecido', 'status=approved'],
      ['pageSize acima do limite', 'pageSize=101'],
      ['página zero', 'page=0'],
      ['data inválida', 'createdFrom=30-11-2026'],
      ['período invertido', 'createdFrom=2026-12-31&createdTo=2026-12-01'],
      ['e-mail inválido', 'buyerEmail=ana'],
    ])('400: %s', async (_case, query) => {
      const response = await api().get(`/payments?${query}`);

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(response.body.details.location).toBe('querystring');
    });
  });

  // -------------------------------------------------------------------------
  describe('POST /payments/:id/refund', () => {
    it('200: reembolsa um pagamento pago e registra a transição', async () => {
      const { id } = await createPayment();

      const response = await admin().post(`/payments/${id}/refund`).send({ reason: 'Cliente desistiu' }).expect(200);

      expect(response.body.status).toBe('refunded');
      expect(response.body.gateway.status).toBe('REFUND_PROCESSING');
      expect(response.body.statusHistory.at(-1)).toMatchObject({
        from: 'paid',
        to: 'refunded',
        reason: 'Reembolsado: Cliente desistiu',
      });
      expect(gateway.refundCharge).toHaveBeenCalledWith({
        gatewayTransactionId: `fake_${id}`,
        amountInCents: EXPECTED_TOTAL,
        currency: 'BRL',
        reason: 'Cliente desistiu',
      });
    });

    it('200: o corpo é opcional', async () => {
      const { id } = await createPayment();

      await admin().post(`/payments/${id}/refund`).expect(200);
    });

    it.each([
      ['recusado', 'declined', 'failed'],
      ['aguardando', 'pending', 'processing'],
    ] as const)('422: pagamento %s não pode ser reembolsado', async (_case, outcome, status) => {
      const { id } = await createPayment({}, outcome);

      const response = await admin().post(`/payments/${id}/refund`).send({});

      expect(response.status).toBe(422);
      expect(response.body).toMatchObject({ code: 'PAYMENT_NOT_REFUNDABLE', details: { paymentId: id, status } });
      expect(gateway.refundCharge).not.toHaveBeenCalled();
    });

    it('422: não reembolsa duas vezes', async () => {
      const { id } = await createPayment();
      await admin().post(`/payments/${id}/refund`).expect(200);

      const response = await admin().post(`/payments/${id}/refund`);

      expect(response.status).toBe(422);
      expect(gateway.refundCharge).toHaveBeenCalledTimes(1);
    });

    it('404: pagamento inexistente', async () => {
      await admin().post(`/payments/${UNKNOWN_ID}/refund`).expect(404);
    });

    it('falha do gateway no reembolso: responde 503 e o pagamento continua "paid"', async () => {
      const { id } = await createPayment();
      gateway.refundCharge.mockRejectedValueOnce(new GatewayUnavailableError());

      const response = await admin().post(`/payments/${id}/refund`);

      expect(response.status).toBe(503);
      expect(response.body.details.paymentId).toBe(id);
      const stored = await api().get(`/payments/${id}`).expect(200);
      expect(stored.body.status).toBe('paid');
    });

    it('reembolsos simultâneos: só um vence, o outro é rejeitado (409 ou 422)', async () => {
      const { id } = await createPayment();

      const responses = await Promise.all([
        admin().post(`/payments/${id}/refund`),
        admin().post(`/payments/${id}/refund`),
      ]);

      const statuses = responses.map((r) => r.status).sort();
      expect(statuses[0]).toBe(200);
      expect([409, 422]).toContain(statuses[1]);
      const refundTransitions = await testPrisma.paymentStatusHistory.count({
        where: { paymentId: id, toStatus: 'refunded' },
      });
      expect(refundTransitions).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  describe('POST /payments/:id/sync', () => {
    async function createProcessing() {
      return createPayment({}, 'pending');
    }

    it('PIX pago no gateway: processing -> paid', async () => {
      const { id } = await createProcessing();

      const response = await api().post(`/payments/${id}/sync`).expect(200);

      expect(response.body).toMatchObject({ status: 'paid', gateway: { status: 'SUCCESS' }, failure: null });
      expect(response.body.statusHistory.at(-1)).toMatchObject({ from: 'processing', to: 'paid' });
      expect(gateway.getCharge).toHaveBeenCalledWith({ reference: id, gatewayTransactionId: `fake_${id}` });
    });

    it.each([
      ['declined', 'REFUSED', 'PAYMENT_DECLINED'],
      ['failed', 'EXPIRED', 'PAYMENT_FAILED'],
    ] as const)('cobrança %s no gateway: processing -> failed', async (status, rawStatus, failureCode) => {
      const { id } = await createProcessing();
      gateway.getCharge.mockResolvedValueOnce({ gatewayTransactionId: `fake_${id}`, status, rawStatus });

      const response = await api().post(`/payments/${id}/sync`).expect(200);

      expect(response.body).toMatchObject({ status: 'failed', failure: { code: failureCode } });
    });

    it('PIX ainda não pago: continua processing', async () => {
      const { id } = await createProcessing();
      gateway.getCharge.mockResolvedValueOnce({ gatewayTransactionId: `fake_${id}`, status: 'pending', rawStatus: 'PROCESSING' });

      const response = await api().post(`/payments/${id}/sync`).expect(200);

      expect(response.body.status).toBe('processing');
    });

    it('concilia um timeout: busca pela referência e limpa o motivo provisório quando pago', async () => {
      gateway.createCharge.mockRejectedValueOnce(new GatewayTimeoutError(8000));
      const created = await api().post('/payments').send(validBody()).expect(504);
      const id = created.body.details.paymentId;

      const response = await api().post(`/payments/${id}/sync`).expect(200);

      expect(gateway.getCharge).toHaveBeenCalledWith({ reference: id, gatewayTransactionId: null });
      expect(response.body).toMatchObject({ status: 'paid', failure: null, gateway: { transactionId: `fake_${id}` } });
    });

    it('cobrança inexistente no gateway: processing -> failed (GATEWAY_CHARGE_NOT_FOUND)', async () => {
      const { id } = await createProcessing();
      gateway.getCharge.mockResolvedValueOnce(null);

      const response = await api().post(`/payments/${id}/sync`).expect(200);

      expect(response.body).toMatchObject({ status: 'failed', failure: { code: 'GATEWAY_CHARGE_NOT_FOUND' } });
    });

    it('pagamento que não está processing é devolvido sem consultar o gateway', async () => {
      const { id } = await createPayment();

      const response = await api().post(`/payments/${id}/sync`).expect(200);

      expect(response.body.status).toBe('paid');
      expect(gateway.getCharge).not.toHaveBeenCalled();
    });

    it('falha do gateway na consulta: 503 e o pagamento não muda', async () => {
      const { id } = await createProcessing();
      gateway.getCharge.mockRejectedValueOnce(new GatewayUnavailableError());

      const response = await api().post(`/payments/${id}/sync`);

      expect(response.status).toBe(503);
      expect(response.body.details.paymentId).toBe(id);
      expect((await api().get(`/payments/${id}`)).body.status).toBe('processing');
    });

    it('404: pagamento inexistente', async () => {
      await api().post(`/payments/${UNKNOWN_ID}/sync`).expect(404);
    });
  });

  // -------------------------------------------------------------------------
  describe('GET /products', () => {
    it('lista só os produtos ativos', async () => {
      const response = await api().get('/products').expect(200);

      const ids = response.body.data.map((p: { id: string }) => p.id);
      expect(ids).toEqual(expect.arrayContaining([PRODUCTS.ebook.id, PRODUCTS.course.id]));
      expect(ids).not.toContain(PRODUCTS.inactive.id);
    });
  });

  // -------------------------------------------------------------------------
  describe('infraestrutura HTTP', () => {
    it('404 padronizado para rota inexistente', async () => {
      const response = await api().get('/nao-existe');

      expect(response.status).toBe(404);
      expect(response.body.code).toBe('ROUTE_NOT_FOUND');
    });

    it('a especificação OpenAPI documenta todos os endpoints', async () => {
      const response = await api().get('/docs/json').expect(200);

      expect(Object.keys(response.body.paths)).toEqual(
        expect.arrayContaining([
          '/payments',
          '/payments/{id}',
          '/payments/{id}/refund',
          '/payments/{id}/sync',
          '/products',
          '/health',
        ]),
      );
      // Corpo opcional (reembolso) não aparece como obrigatório; o de criação sim.
      expect(response.body.paths['/payments/{id}/refund'].post.requestBody.required).toBe(false);
      expect(response.body.paths['/payments'].post.requestBody.required).toBe(true);
    });

    it('envia cabeçalhos de segurança (helmet)', async () => {
      const response = await api().get('/health');

      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['x-frame-options']).toBeDefined();
    });
  });
});
