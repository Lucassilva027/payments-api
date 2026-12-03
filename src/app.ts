import Fastify, { type FastifyServerOptions } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { PrismaClient } from '@prisma/client';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { env } from './config/env';
import './config/zod';
import { healthRoutes } from './modules/health/health.routes';
import { pagsmileWebhookRoutes } from './modules/payments/controllers/pagsmile-webhook.controller';
import { paymentsRoutes } from './modules/payments/controllers/payments.controller';
import { PagsmileGateway } from './modules/payments/gateways/pagsmile.gateway';
import type { PaymentGateway } from './modules/payments/gateways/payment-gateway';
import { PaymentRepository } from './modules/payments/repositories/payment.repository';
import { WebhookEventRepository } from './modules/payments/repositories/webhook-event.repository';
import { PaymentService } from './modules/payments/services/payment.service';
import { ProductRepository } from './modules/products/product.repository';
import { productsRoutes } from './modules/products/products.routes';
import { API_KEY_HEADER, protectWithApiKey } from './shared/http/api-key-auth';
import { registerErrorHandler } from './shared/http/error-handler';
import { markNullableBodiesAsOptional } from './shared/http/openapi';
import { registerRateLimit, type RateLimitOptions } from './shared/http/rate-limit';

/**
 * Dependências externas do app. Recebê-las por parâmetro (em vez de importar
 * direto) permite que os testes troquem banco e gateway por versões controladas.
 */
export interface AppDependencies {
  prisma: PrismaClient;
  /** Opcional: se omitido, usa o gateway real (Pagsmile) configurado pelo .env. */
  gateway?: PaymentGateway;
}

export interface BuildAppOptions {
  logger?: FastifyServerOptions['logger'];
  /** Sobrescreve o limite de requisições (padrão: RATE_LIMIT_MAX por minuto). */
  rateLimit?: RateLimitOptions;
  /** Sobrescreve TRUST_PROXY (proxies confiáveis para definir o IP do cliente). */
  trustProxy?: boolean | string;
  /** Sobrescreve PAGSMILE_WEBHOOK_SECRET; null desativa o recebimento de webhooks. */
  webhookSecret?: string | null;
}

function defaultLogger(): FastifyServerOptions['logger'] {
  return {
    level: env.LOG_LEVEL,
    // Defesa em profundidade: mesmo que algum log inclua headers,
    // credenciais nunca são escritas.
    redact: {
      paths: ['req.headers.authorization', 'req.headers["x-api-key"]', 'req.headers.cookie'],
      censor: '[REDACTED]',
    },
    ...(env.NODE_ENV === 'development' && {
      transport: { target: 'pino-pretty', options: { translateTime: 'SYS:standard' } },
    }),
  };
}

export async function buildApp(deps: AppDependencies, options: BuildAppOptions = {}) {
  const app = Fastify({
    logger: options.logger ?? defaultLogger(),
    // Rejeita corpos grandes cedo: nenhum pedido legítimo passa de alguns KB.
    bodyLimit: 64 * 1024,
    trustProxy: options.trustProxy ?? env.TRUST_PROXY,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandler(app);

  await app.register(helmet, {
    contentSecurityPolicy: {
      // A API roda em HTTP localmente; forçar HTTPS quebraria o Swagger UI.
      directives: { upgradeInsecureRequests: null },
    },
  });
  await app.register(cors, { origin: false });

  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Payments API — Loja de produtos digitais',
        description:
          'API para criar e consultar pagamentos PIX de produtos digitais (e-books, cursos e templates), ' +
          'integrada ao gateway Pagsmile em ambiente sandbox.',
        version: '1.0.0',
      },
      // URL relativa: o "Try it out" do Swagger chama o mesmo endereço em que a
      // documentação foi aberta (localhost ou o domínio do deploy).
      servers: [{ url: '/', description: 'Este servidor' }],
      tags: [
        { name: 'Payments', description: 'Criação, consulta, histórico, sincronização e reembolso de pagamentos' },
        { name: 'Products', description: 'Catálogo de produtos digitais' },
        { name: 'Webhooks', description: 'Notificações recebidas do gateway (Pagsmile)' },
        { name: 'Health', description: 'Disponibilidade da API' },
      ],
      components: {
        securitySchemes: {
          apiKey: {
            type: 'apiKey',
            in: 'header',
            name: API_KEY_HEADER,
            description:
              'API_KEY (papel client): criar, consultar e listar. ADMIN_API_KEY (papel admin): também reembolsar.',
          },
        },
      },
      // Todas as rotas exigem a API key, exceto as que declaram `security: []` (health).
      security: [{ apiKey: [] }],
    },
    transform: jsonSchemaTransform,
    transformObject: (documentObject) =>
      'openapiObject' in documentObject
        ? markNullableBodiesAsOptional(documentObject.openapiObject)
        : documentObject.swaggerObject,
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    staticCSP: true,
    // A API roda em HTTP localmente; o CSP padrão do swagger-ui forçaria HTTPS.
    transformStaticCSP: (header) => header.replace(/\s*upgrade-insecure-requests;?/, ''),
    // persistAuthorization: a API key informada em "Authorize" sobrevive a recarregar a página.
    uiConfig: { docExpansion: 'list', deepLinking: true, persistAuthorization: true },
  });

  await app.register(healthRoutes, {
    checkDatabase: async () => {
      await deps.prisma.$queryRaw`SELECT 1`;
    },
  });

  const productRepository = new ProductRepository(deps.prisma);
  const gateway =
    deps.gateway ??
    new PagsmileGateway(
      {
        baseUrl: env.PAGSMILE_BASE_URL,
        appId: env.PAGSMILE_APP_ID,
        securityKey: env.PAGSMILE_SECURITY_KEY,
        notifyUrl: env.PAGSMILE_NOTIFY_URL,
        timeoutMs: env.GATEWAY_TIMEOUT_MS,
      },
      app.log.child({ module: 'gateway' }),
    );
  const paymentService = new PaymentService(
    new PaymentRepository(deps.prisma),
    productRepository,
    gateway,
    app.log.child({ module: 'payments' }),
    new WebhookEventRepository(deps.prisma),
  );

  // Rotas de negócio: exigem API key. Health e documentação ficam públicos.
  // Webhook da Pagsmile: autenticado pela assinatura HMAC, não pela API key.
  await app.register(pagsmileWebhookRoutes, {
    paymentService,
    secret: options.webhookSecret === undefined ? env.PAGSMILE_WEBHOOK_SECRET : (options.webhookSecret ?? undefined),
    appId: env.PAGSMILE_APP_ID,
  });

  await app.register(async (protectedScope) => {
    // O limite vem antes da autenticação: tentativas com chave inválida também contam.
    await registerRateLimit(
      protectedScope,
      options.rateLimit ?? { max: env.RATE_LIMIT_MAX, timeWindowMs: 60_000, clientIpHeader: env.CLIENT_IP_HEADER },
    );
    protectWithApiKey(protectedScope, [
      { key: env.API_KEY, role: 'client' },
      { key: env.ADMIN_API_KEY, role: 'admin' },
    ]);
    await protectedScope.register(productsRoutes, { productRepository });
    await protectedScope.register(paymentsRoutes, { paymentService });
  });

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;
