import request from 'supertest';
import { buildApp, type App } from '../../../app';
import { CLIENT_API_KEY } from '../../../../test/helpers/api-keys';
import { resetDatabase, testPrisma } from '../../../../test/helpers/database';
import { FakeGateway } from '../../../../test/helpers/fake-gateway';

const LIMIT = 3;

describe('Limite de requisições por IP (integração)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDatabase();
    // App novo a cada teste: o contador do limite começa zerado.
    app = await buildApp(
      { prisma: testPrisma, gateway: new FakeGateway() },
      { logger: false, rateLimit: { max: LIMIT, timeWindowMs: 60_000 } },
    );
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  afterAll(async () => {
    await testPrisma.$disconnect();
  });

  const get = (url: string, apiKey?: string) => {
    const req = request(app.server).get(url);
    return apiKey ? req.set('x-api-key', apiKey) : req;
  };

  it('acima do limite responde 429 RATE_LIMITED com Retry-After, no formato padrão de erro', async () => {
    for (let i = 0; i < LIMIT; i++) {
      const ok = await get('/products', CLIENT_API_KEY).expect(200);
      expect(ok.headers['x-ratelimit-remaining']).toBe(String(LIMIT - i - 1));
    }

    const response = await get('/products', CLIENT_API_KEY);

    expect(response.status).toBe(429);
    expect(response.body).toEqual({
      code: 'RATE_LIMITED',
      message: expect.any(String),
      details: { limit: LIMIT, retryAfterSeconds: expect.any(Number) },
    });
    expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('tentativas com API key inválida também contam (protege contra força bruta de chaves)', async () => {
    for (let i = 0; i < LIMIT; i++) {
      await get('/payments', `chave-inventada-${i}`).expect(401);
    }

    await get('/payments', 'mais-uma-chave-inventada').expect(429);
  });

  it('health check e documentação não são limitados', async () => {
    for (let i = 0; i < LIMIT + 2; i++) {
      await get('/health').expect(200);
      await get('/docs/json').expect(200);
    }
  });
});
