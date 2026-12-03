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

describe('Limite de requisições atrás de proxy (IP do cliente via X-Forwarded-For)', () => {
  const RENDER_BALANCER = '10.0.0.5';
  const CLOUDFLARE_EDGE = '173.245.48.10';
  const TRUSTED_PROXIES = 'uniquelocal,173.245.48.0/20';

  async function appTrusting(trustProxy: boolean | string) {
    const app = await buildApp(
      { prisma: testPrisma, gateway: new FakeGateway() },
      { logger: false, trustProxy, rateLimit: { max: 2, timeWindowMs: 60_000 } },
    );
    await app.ready();
    return app;
  }

  /** Requisição como chega no Render: cliente -> Cloudflare -> balanceador -> API. */
  function viaProxies(app: App, realClient: string, forgedByClient?: string) {
    const forwardedFor = [forgedByClient, realClient, CLOUDFLARE_EDGE].filter(Boolean).join(', ');
    return app.inject({
      method: 'GET',
      url: '/products',
      remoteAddress: RENDER_BALANCER,
      headers: { 'x-api-key': CLIENT_API_KEY, 'x-forwarded-for': forwardedFor },
    });
  }

  afterAll(async () => {
    await testPrisma.$disconnect();
  });

  it('com a lista de proxies, X-Forwarded-For forjado não cria um limite novo', async () => {
    const app = await appTrusting(TRUSTED_PROXIES);

    const statuses = [];
    for (const forged of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) {
      statuses.push((await viaProxies(app, '203.0.113.7', forged)).statusCode);
    }

    expect(statuses).toEqual([200, 200, 429]);
    await app.close();
  });

  it('com a lista de proxies, cada cliente real tem o seu próprio limite', async () => {
    const app = await appTrusting(TRUSTED_PROXIES);

    await viaProxies(app, '203.0.113.7');
    await viaProxies(app, '203.0.113.7');
    expect((await viaProxies(app, '203.0.113.7')).statusCode).toBe(429);
    expect((await viaProxies(app, '198.51.100.9')).statusCode).toBe(200);
    await app.close();
  });

  it('por que não usar TRUST_PROXY=true: o cliente forja um IP novo e contorna o limite', async () => {
    const app = await appTrusting(true);

    const statuses = [];
    for (const forged of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) {
      statuses.push((await viaProxies(app, '203.0.113.7', forged)).statusCode);
    }

    expect(statuses).toEqual([200, 200, 200]);
    await app.close();
  });
});

describe('Limite de requisições pelo header de IP da Cloudflare (CLIENT_IP_HEADER)', () => {
  async function appWithClientIpHeader() {
    const app = await buildApp(
      { prisma: testPrisma, gateway: new FakeGateway() },
      { logger: false, rateLimit: { max: 2, timeWindowMs: 60_000, clientIpHeader: 'cf-connecting-ip' } },
    );
    await app.ready();
    return app;
  }

  function fromClient(app: App, cfConnectingIp: string, forwardedFor = '9.9.9.9') {
    return app.inject({
      method: 'GET',
      url: '/products',
      headers: { 'x-api-key': CLIENT_API_KEY, 'cf-connecting-ip': cfConnectingIp, 'x-forwarded-for': forwardedFor },
    });
  }

  afterAll(async () => {
    await testPrisma.$disconnect();
  });

  it('cada IP real (CF-Connecting-IP) tem o seu limite; X-Forwarded-For é ignorado', async () => {
    const app = await appWithClientIpHeader();

    expect((await fromClient(app, '203.0.113.7', '1.1.1.1')).statusCode).toBe(200);
    expect((await fromClient(app, '203.0.113.7', '2.2.2.2')).statusCode).toBe(200);
    expect((await fromClient(app, '203.0.113.7', '3.3.3.3')).statusCode).toBe(429);
    expect((await fromClient(app, '198.51.100.9')).statusCode).toBe(200);
    await app.close();
  });

  it('valor que não é um IP no header não vira chave: cai no IP da conexão', async () => {
    const app = await appWithClientIpHeader();

    const statuses = [];
    for (const junk of ['lixo-1', 'lixo-2', 'lixo-3']) {
      statuses.push((await fromClient(app, junk)).statusCode);
    }

    expect(statuses).toEqual([200, 200, 429]);
    await app.close();
  });
});
