import request from 'supertest';
import type { App } from '../../../app';
import { ADMIN_API_KEY, CLIENT_API_KEY } from '../../../../test/helpers/api-keys';
import { buildTestApp } from '../../../../test/helpers/app';
import { PRODUCTS, resetDatabase, testPrisma } from '../../../../test/helpers/database';
import { FakeGateway } from '../../../../test/helpers/fake-gateway';

const paymentBody = {
  buyer: { name: 'Maria Silva', email: 'maria@example.com' },
  items: [{ productId: PRODUCTS.ebook.id, quantity: 1 }],
  paymentMethod: 'pix',
  simulatedOutcome: 'approved',
};

describe('Autenticação e autorização por API key (integração)', () => {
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

  const http = () => request(app.server);

  describe('autenticação', () => {
    it.each([
      ['GET', '/payments'],
      ['GET', '/payments/11111111-1111-4111-8111-111111111111'],
      ['POST', '/payments'],
      ['POST', '/payments/11111111-1111-4111-8111-111111111111/refund'],
      ['GET', '/products'],
    ])('%s %s sem API key: 401', async (method, url) => {
      const response = await http()[method.toLowerCase() as 'get' | 'post'](url);

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ code: 'UNAUTHORIZED', message: expect.any(String) });
    });

    it('API key inválida: 401', async () => {
      const response = await http().get('/payments').set('x-api-key', 'chave-que-nao-existe');

      expect(response.status).toBe(401);
    });

    it('autentica antes de validar: corpo inválido sem chave dá 401, não 400', async () => {
      const response = await http().post('/payments').send({ lixo: true });

      expect(response.status).toBe(401);
      expect(gateway.createCharge).not.toHaveBeenCalled();
    });

    it('a chave não aparece na resposta de erro', async () => {
      const response = await http().get('/payments').set('x-api-key', 'chave-secreta-tentativa');

      expect(JSON.stringify(response.body)).not.toContain('chave-secreta-tentativa');
    });

    it.each([['/health'], ['/docs/json']])('%s é público', async (url) => {
      await http().get(url).expect(200);
    });
  });

  describe('autorização por papel', () => {
    it('client pode criar, consultar e listar', async () => {
      const created = await http().post('/payments').set('x-api-key', CLIENT_API_KEY).send(paymentBody).expect(201);
      await http().get(`/payments/${created.body.id}`).set('x-api-key', CLIENT_API_KEY).expect(200);
      await http().get('/payments').set('x-api-key', CLIENT_API_KEY).expect(200);
      await http().get('/products').set('x-api-key', CLIENT_API_KEY).expect(200);
    });

    it('client não pode reembolsar: 403, sem chamar o gateway nem mudar o status', async () => {
      const created = await http().post('/payments').set('x-api-key', CLIENT_API_KEY).send(paymentBody).expect(201);

      const response = await http().post(`/payments/${created.body.id}/refund`).set('x-api-key', CLIENT_API_KEY);

      expect(response.status).toBe(403);
      expect(response.body.code).toBe('FORBIDDEN');
      expect(gateway.refundCharge).not.toHaveBeenCalled();
      const stored = await testPrisma.payment.findUniqueOrThrow({ where: { id: created.body.id } });
      expect(stored.status).toBe('paid');
    });

    it('admin pode reembolsar e também usar as rotas de client', async () => {
      const created = await http().post('/payments').set('x-api-key', ADMIN_API_KEY).send(paymentBody).expect(201);

      const response = await http().post(`/payments/${created.body.id}/refund`).set('x-api-key', ADMIN_API_KEY);

      expect(response.status).toBe(200);
      expect(response.body.status).toBe('refunded');
    });
  });

  describe('documentação', () => {
    it('OpenAPI declara o esquema apiKey, global, e o health como público', async () => {
      const { body: spec } = await http().get('/docs/json').expect(200);

      expect(spec.components.securitySchemes.apiKey).toMatchObject({ type: 'apiKey', in: 'header', name: 'x-api-key' });
      expect(spec.security).toEqual([{ apiKey: [] }]);
      expect(spec.paths['/health'].get.security).toEqual([]);
      expect(spec.paths['/payments/{id}/refund'].post.responses).toHaveProperty('403');
      expect(spec.paths['/payments'].post.responses).toHaveProperty('401');
    });
  });
});
