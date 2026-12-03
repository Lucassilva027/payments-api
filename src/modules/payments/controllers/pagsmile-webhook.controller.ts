import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { AppError, BusinessRuleError } from '../../../shared/errors/app-error';
import { errorExamples, errorResponse } from '../../../shared/http/error-response.schema';
import { PAGSMILE_SIGNATURE_HEADER, verifyPagsmileSignature, type SignatureCheck } from '../gateways/pagsmile-signature';
import { toPagsmileChargeStatus } from '../gateways/pagsmile.gateway';
import type { PaymentService } from '../services/payment.service';

declare module 'fastify' {
  interface FastifyRequest {
    /** Corpo exatamente como recebido; necessário para conferir a assinatura do webhook. */
    rawBody?: string;
  }
}

export class InvalidSignatureError extends AppError {
  constructor(reason: Exclude<SignatureCheck, 'valid'>) {
    super(401, 'INVALID_SIGNATURE', 'Assinatura do webhook ausente, inválida ou expirada.', { reason });
  }
}

export class WebhookNotConfiguredError extends AppError {
  constructor() {
    super(503, 'WEBHOOK_NOT_CONFIGURED', 'O recebimento de webhooks não está configurado (PAGSMILE_WEBHOOK_SECRET).');
  }
}

/**
 * Corpo da notificação de payin da Pagsmile (campos que usamos).
 * https://docs.pagsmile.com/reference/payin/notification.md
 */
const notificationSchema = z
  .looseObject({
    app_id: z.string().min(1).meta({ example: '16258292145316638' }),
    trade_no: z.string().min(1).max(255).meta({ example: '2026120317533900406' }),
    out_trade_no: z
      .string()
      .min(1)
      .max(255)
      .meta({ description: 'ID do pagamento nesta API', example: '4ae5a1f0-6c86-4468-8518-5acb3e80cee0' }),
    trade_status: z.string().min(1).max(50).meta({ example: 'SUCCESS' }),
    method: z.string().optional().meta({ example: 'PIX' }),
    amount: z.union([z.string(), z.number()]).optional().meta({ example: '99.70' }),
    currency: z.string().optional().meta({ example: 'BRL' }),
    timestamp: z.union([z.string(), z.number()]).optional().meta({ example: '1796318946' }),
  })
  .meta({ description: 'Notificação enviada pela Pagsmile quando o status de uma cobrança muda.' });

const acknowledgementSchema = z
  .object({
    result: z.literal('success'),
    outcome: z.enum(['applied', 'ignored', 'duplicate']).meta({
      description:
        'applied: o pagamento mudou de status; ignored: nada a fazer; duplicate: evento já recebido (reenvio)',
    }),
  })
  .meta({ example: { result: 'success', outcome: 'applied' } });

export interface PagsmileWebhookOptions {
  paymentService: PaymentService;
  /** Chave de assinatura dos webhooks; sem ela a rota responde 503. */
  secret: string | undefined;
  /** App da Pagsmile desta loja: notificações de outro app são recusadas. */
  appId: string;
}

/**
 * Receptor das notificações da Pagsmile (POST para a `notify_url`).
 *
 * Não usa API key: a autenticidade vem da assinatura HMAC do corpo, conferida
 * antes de qualquer validação. Responde `{ "result": "success" }` (o formato
 * que a Pagsmile espera) inclusive para eventos repetidos, para que ela pare
 * de reenviá-los.
 */
export const pagsmileWebhookRoutes: FastifyPluginAsyncZod<PagsmileWebhookOptions> = async (app, options) => {
  // Neste escopo, o JSON é lido como texto e guardado intacto: a assinatura é
  // calculada sobre o corpo original, não sobre um objeto re-serializado.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    request.rawBody = body as string;
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(Object.assign(new Error('JSON inválido'), { statusCode: 400, code: 'FST_ERR_CTP_INVALID_JSON_BODY' }), undefined);
    }
  });

  app.post(
    '/webhooks/pagsmile',
    {
      preValidation: async (request) => {
        if (!options.secret) throw new WebhookNotConfiguredError();
        const header = request.headers[PAGSMILE_SIGNATURE_HEADER];
        const check = verifyPagsmileSignature(
          request.rawBody ?? '',
          typeof header === 'string' ? header : undefined,
          options.secret,
        );
        if (check !== 'valid') {
          request.log.warn({ reason: check }, 'webhook pagsmile: assinatura recusada');
          throw new InvalidSignatureError(check);
        }
      },
      schema: {
        tags: ['Webhooks'],
        summary: 'Recebe notificações de status da Pagsmile (webhook)',
        description:
          'Chamado pela Pagsmile, não pelo cliente da API. Autenticado pela assinatura HMAC-SHA256 do corpo no ' +
          'header `Pagsmile-Signature: t=<unix>,v2=<hex>` (timestamp com tolerância de 5 minutos). Idempotente: ' +
          'o mesmo evento reenviado é reconhecido (`outcome: "duplicate"`) e não é reaplicado. Para testar ' +
          'localmente, use `npm run webhook:simulate` (ver README).',
        security: [],
        headers: z.looseObject({
          [PAGSMILE_SIGNATURE_HEADER]: z
            .string()
            .optional()
            .meta({ description: 'Assinatura no formato t=<unix>,v2=<hmac-sha256 hex do corpo>' }),
        }),
        body: notificationSchema,
        response: {
          200: acknowledgementSchema.describe('Notificação recebida (aplicada, ignorada ou repetida)'),
          400: errorResponse(
            'Corpo inválido (VALIDATION_ERROR, INVALID_JSON)',
            errorExamples.validation('trade_status', 'Entrada inválida: esperava um texto, recebeu um valor "undefined"'),
          ),
          401: errorResponse('Assinatura ausente, inválida ou expirada (INVALID_SIGNATURE)', {
            code: 'INVALID_SIGNATURE',
            message: 'Assinatura do webhook ausente, inválida ou expirada.',
            details: { reason: 'invalid' },
          }),
          422: errorResponse('Notificação de outro app da Pagsmile (WEBHOOK_APP_MISMATCH)', {
            code: 'WEBHOOK_APP_MISMATCH',
            message: 'A notificação pertence a outro app da Pagsmile.',
          }),
          503: errorResponse('Webhook não configurado (WEBHOOK_NOT_CONFIGURED)', {
            code: 'WEBHOOK_NOT_CONFIGURED',
            message: 'O recebimento de webhooks não está configurado (PAGSMILE_WEBHOOK_SECRET).',
          }),
        },
      },
    },
    async (request) => {
      const notification = request.body;
      if (notification.app_id !== options.appId) {
        throw new BusinessRuleError('WEBHOOK_APP_MISMATCH', 'A notificação pertence a outro app da Pagsmile.');
      }

      const result = await options.paymentService.handleGatewayNotification({
        provider: 'pagsmile',
        reference: notification.out_trade_no,
        gatewayTransactionId: notification.trade_no,
        rawStatus: notification.trade_status,
        status: toPagsmileChargeStatus(notification.trade_status),
      });

      return { result: 'success' as const, outcome: result.outcome };
    },
  );
};
