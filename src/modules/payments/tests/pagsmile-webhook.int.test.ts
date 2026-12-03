import request from 'supertest';
import { buildApp, type App } from '../../../app';
import { ADMIN_API_KEY, CLIENT_API_KEY } from '../../../../test/helpers/api-keys';
import { buildTestApp } from '../../../../test/helpers/app';
import { PRODUCTS, resetDatabase, testPrisma } from '../../../../test/helpers/database';
import { FakeGateway } from '../../../../test/helpers/fake-gateway';
import { signPagsmileWebhook } from '../gateways/pagsmile-signature';
import type { GatewayChargeStatus } from '../gateways/payment-gateway';

const SECRET = process.env.PAGSMILE_WEBHOOK_SECRET!;
const APP_ID = process.env.PAGSMILE_APP_ID!;

describe('Webhook da Pagsmile (integração)', () => {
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

  async function createPayment(outcome: GatewayChargeStatus = 'pending') {
    gateway.nextChargeStatus(outcome);
    const response = await request(app.server)
      .post('/payments')
      .set('x-api-key', CLIENT_API_KEY)
      .send({
        buyer: { name: 'Maria Silva', email: 'maria@example.com', document: '11032341882' },
        items: [{ productId: PRODUCTS.ebook.id, quantity: 1 }],
        paymentMethod: 'pix',
      })
      .expect(201);
    return response.body as { id: string; gateway: { transactionId: string } };
  }

  function notification(payment: { id: string; gateway: { transactionId: string } }, tradeStatus: string, extra = {}) {
    return JSON.stringify({
      app_id: APP_ID,
      trade_no: payment.gateway.transactionId,
      out_trade_no: payment.id,
      trade_status: tradeStatus,
      amount: '39.90',
      method: 'PIX',
      currency: 'BRL',
      ...extra,
    });
  }

  function deliver(rawBody: string, signature: string | null = signPagsmileWebhook(rawBody, SECRET), target = app) {
    const req = request(target.server).post('/webhooks/pagsmile').set('Content-Type', 'application/json');
    if (signature !== null) req.set('Pagsmile-Signature', signature);
    return req.send(rawBody);
  }

  const getPayment = (id: string) =>
    request(app.server).get(`/payments/${id}`).set('x-api-key', CLIENT_API_KEY).expect(200);

  describe('aplicação do status', () => {
    it('SUCCESS: processing -> paid, respondendo { result: "success" }', async () => {
      const payment = await createPayment();

      const response = await deliver(notification(payment, 'SUCCESS')).expect(200);

      expect(response.body).toEqual({ result: 'success', outcome: 'applied' });
      const stored = await getPayment(payment.id);
      expect(stored.body).toMatchObject({ status: 'paid', gateway: { status: 'SUCCESS' } });
      expect(stored.body.statusHistory.at(-1)).toMatchObject({ from: 'processing', to: 'paid' });
    });

    it.each([
      ['REFUSED', 'PAYMENT_DECLINED'],
      ['EXPIRED', 'PAYMENT_FAILED'],
      ['CANCEL', 'PAYMENT_FAILED'],
    ])('%s: processing -> failed (%s)', async (tradeStatus, failureCode) => {
      const payment = await createPayment();

      await deliver(notification(payment, tradeStatus)).expect(200);

      expect((await getPayment(payment.id)).body).toMatchObject({ status: 'failed', failure: { code: failureCode } });
    });

    it('fluxo completo ao vivo: PIX pago (webhook) -> reembolso (admin) -> reembolso confirmado (webhook)', async () => {
      const payment = await createPayment();
      await deliver(notification(payment, 'SUCCESS')).expect(200);

      await request(app.server).post(`/payments/${payment.id}/refund`).set('x-api-key', ADMIN_API_KEY).expect(200);
      const confirmation = await deliver(notification(payment, 'REFUNDED')).expect(200);

      // O reembolso já tinha sido gravado ao ser aceito; a confirmação é registrada e ignorada.
      expect(confirmation.body.outcome).toBe('ignored');
      const stored = await getPayment(payment.id);
      expect(stored.body.status).toBe('refunded');
      expect(stored.body.statusHistory.map((h: { to: string }) => h.to)).toEqual([
        'pending',
        'processing',
        'paid',
        'refunded',
      ]);
    });

    it('REFUNDED de um pagamento pago (reembolso feito direto no gateway): paid -> refunded', async () => {
      const payment = await createPayment('approved');

      const response = await deliver(notification(payment, 'REFUNDED')).expect(200);

      expect(response.body.outcome).toBe('applied');
      expect((await getPayment(payment.id)).body.statusHistory.at(-1)).toMatchObject({
        from: 'paid',
        to: 'refunded',
        reason: 'Reembolso confirmado pelo gateway',
      });
    });

    it.each([
      ['PROCESSING em pagamento ainda processing', 'pending', 'PROCESSING', 'processing'],
      ['SUCCESS em pagamento já recusado (fora de ordem)', 'declined', 'SUCCESS', 'failed'],
      ['status desconhecido', 'pending', 'TELEPORTED', 'processing'],
    ] as const)('%s: ignorado, sem mudar o pagamento', async (_case, outcome, tradeStatus, expectedStatus) => {
      const payment = await createPayment(outcome);

      const response = await deliver(notification(payment, tradeStatus)).expect(200);

      expect(response.body.outcome).toBe('ignored');
      expect((await getPayment(payment.id)).body.status).toBe(expectedStatus);
    });

    it('cobrança diferente da gravada no pagamento: ignorado', async () => {
      const payment = await createPayment();

      const response = await deliver(notification(payment, 'SUCCESS', { trade_no: 'outra-cobranca' })).expect(200);

      expect(response.body.outcome).toBe('ignored');
      expect((await getPayment(payment.id)).body.status).toBe('processing');
    });

    it('pagamento inexistente: registra e responde 200 (não adianta o gateway reenviar)', async () => {
      const response = await deliver(
        notification({ id: '11111111-1111-4111-8111-111111111111', gateway: { transactionId: 'x' } }, 'SUCCESS'),
      ).expect(200);

      expect(response.body.outcome).toBe('ignored');
      expect(await testPrisma.webhookEvent.count()).toBe(1);
    });
  });

  describe('idempotência', () => {
    it('o mesmo evento reenviado é reconhecido e não é reaplicado', async () => {
      const payment = await createPayment();
      const body = notification(payment, 'SUCCESS');

      const first = await deliver(body).expect(200);
      const second = await deliver(body).expect(200);

      expect(first.body.outcome).toBe('applied');
      expect(second.body.outcome).toBe('duplicate');
      expect((await getPayment(payment.id)).body.statusHistory).toHaveLength(3);
      expect(await testPrisma.webhookEvent.count()).toBe(1);
    });

    it('entregas simultâneas do mesmo evento aplicam a mudança uma única vez', async () => {
      const payment = await createPayment();
      const body = notification(payment, 'SUCCESS');

      const responses = await Promise.all(Array.from({ length: 4 }, () => deliver(body)));

      responses.forEach((response) => expect(response.status).toBe(200));
      expect(responses.filter((response) => response.body.outcome === 'applied')).toHaveLength(1);
      const paidTransitions = await testPrisma.paymentStatusHistory.count({
        where: { paymentId: payment.id, toStatus: 'paid' },
      });
      expect(paidTransitions).toBe(1);
    });
  });

  describe('segurança', () => {
    it.each([
      ['sem assinatura', null, 'missing'],
      ['assinatura em formato inválido', 'qualquer-coisa', 'malformed'],
      ['assinada com outra chave', signPagsmileWebhook('{}', 'outra-chave-secreta-123'), 'invalid'],
    ])('%s: 401 INVALID_SIGNATURE e nada muda', async (_case, signature, reason) => {
      const payment = await createPayment();

      const response = await deliver(notification(payment, 'SUCCESS'), signature);

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'INVALID_SIGNATURE', details: { reason } });
      expect((await getPayment(payment.id)).body.status).toBe('processing');
      expect(await testPrisma.webhookEvent.count()).toBe(0);
    });

    it('corpo alterado depois de assinado: 401', async () => {
      const payment = await createPayment();
      const original = notification(payment, 'REFUSED');
      const signature = signPagsmileWebhook(original, SECRET);

      const response = await deliver(original.replace('REFUSED', 'SUCCESS'), signature);

      expect(response.status).toBe(401);
      expect((await getPayment(payment.id)).body.status).toBe('processing');
    });

    it('assinatura antiga (replay após 5 minutos): 401 expired', async () => {
      const payment = await createPayment();
      const body = notification(payment, 'SUCCESS');
      const tenMinutesAgo = Math.floor(Date.now() / 1000) - 600;

      const response = await deliver(body, signPagsmileWebhook(body, SECRET, tenMinutesAgo));

      expect(response.status).toBe(401);
      expect(response.body.details.reason).toBe('expired');
    });

    it('a assinatura é verificada antes da validação: corpo inválido sem assinatura dá 401, não 400', async () => {
      const response = await deliver(JSON.stringify({ lixo: true }), null);

      expect(response.status).toBe(401);
    });

    it('assinatura válida com corpo fora do formato: 400', async () => {
      const response = await deliver(JSON.stringify({ app_id: APP_ID }));

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
    });

    it('notificação de outro app da Pagsmile: 422 WEBHOOK_APP_MISMATCH', async () => {
      const payment = await createPayment();

      const response = await deliver(notification(payment, 'SUCCESS', { app_id: 'outro-app' }));

      expect(response.status).toBe(422);
      expect(response.body.code).toBe('WEBHOOK_APP_MISMATCH');
    });

    it('não exige API key (a autenticação é a assinatura)', async () => {
      const payment = await createPayment();

      await deliver(notification(payment, 'SUCCESS')).expect(200);
    });

    it('sem PAGSMILE_WEBHOOK_SECRET configurado: 503 WEBHOOK_NOT_CONFIGURED', async () => {
      const unconfigured = await buildApp({ prisma: testPrisma, gateway }, { logger: false, webhookSecret: null });
      await unconfigured.ready();

      const response = await deliver('{}', signPagsmileWebhook('{}', SECRET), unconfigured);

      expect(response.status).toBe(503);
      expect(response.body.code).toBe('WEBHOOK_NOT_CONFIGURED');
      await unconfigured.close();
    });
  });
});
