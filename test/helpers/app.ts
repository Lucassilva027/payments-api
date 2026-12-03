import { buildApp, type App } from '../../src/app';
import type { PaymentGateway } from '../../src/modules/payments/gateways/payment-gateway';
import { testPrisma } from './database';

/** Sobe o app completo (rotas, validação, error handler, Swagger) com o banco de testes e o gateway informado. */
export async function buildTestApp(gateway: PaymentGateway): Promise<App> {
  const app = await buildApp({ prisma: testPrisma, gateway }, { logger: false });
  await app.ready();
  return app;
}
