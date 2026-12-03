import request from 'supertest';
import type { PrismaClient } from '@prisma/client';
import { buildApp, type App } from '../../../app';

function fakePrisma(queryRaw: jest.Mock) {
  return { $queryRaw: queryRaw } as unknown as PrismaClient;
}

describe('GET /health', () => {
  let app: App;

  afterEach(async () => {
    await app?.close();
  });

  it('retorna 200 quando o banco responde', async () => {
    app = await buildApp({ prisma: fakePrisma(jest.fn().mockResolvedValue([{ '?column?': 1 }])) }, { logger: false });
    await app.ready();

    const response = await request(app.server).get('/health');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'ok', database: 'up' });
  });

  it('retorna 503 quando o banco está indisponível', async () => {
    app = await buildApp({ prisma: fakePrisma(jest.fn().mockRejectedValue(new Error('connection refused'))) }, { logger: false });
    await app.ready();

    const response = await request(app.server).get('/health');

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ status: 'degraded', database: 'down' });
  });
});
