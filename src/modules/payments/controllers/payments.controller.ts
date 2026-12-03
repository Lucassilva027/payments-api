import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { authErrorResponses, errorResponse } from '../../../shared/http/error-response.schema';
import type { PaymentService } from '../services/payment.service';
import {
  createPaymentBodySchema,
  createPaymentHeadersSchema,
  listPaymentsQuerySchema,
  paymentIdParamsSchema,
  paymentListResponseSchema,
  paymentResponseSchema,
  refundPaymentBodySchema,
} from '../schemas/payment.schemas';
import { toPaymentResponse, toPaymentSummaryResponse } from './payment.presenter';

export interface PaymentsRoutesOptions {
  paymentService: PaymentService;
}

const gatewayErrorResponses = {
  502: errorResponse('Gateway respondeu com erro ou resposta inválida (GATEWAY_ERROR, GATEWAY_INVALID_RESPONSE)'),
  503: errorResponse('Gateway indisponível ou limitando requisições (GATEWAY_UNAVAILABLE, GATEWAY_RATE_LIMITED)'),
  504: errorResponse('Gateway não respondeu a tempo (GATEWAY_TIMEOUT)'),
};

/** Camada HTTP: valida entrada (via schema), chama o service e formata a saída. Sem regra de negócio. */
export const paymentsRoutes: FastifyPluginAsyncZod<PaymentsRoutesOptions> = async (app, { paymentService }) => {
  const present = (payment: Parameters<typeof toPaymentResponse>[0]) =>
    toPaymentResponse(payment, paymentService.gatewayName);

  app.post(
    '/payments',
    {
      schema: {
        tags: ['Payments'],
        summary: 'Cria um pagamento PIX e a cobrança no gateway Pagsmile',
        description:
          'Calcula o total a partir do catálogo, registra o pagamento, cria a cobrança PIX no gateway (sandbox) ' +
          'e devolve o resultado com o código PIX copia-e-cola. Na Pagsmile o PIX nasce aguardando pagamento ' +
          '(`status: "processing"`); use `POST /payments/{id}/sync` para atualizar. Uma recusa do gateway ' +
          '(ex.: CPF rejeitado) **não** é erro HTTP: o pagamento é criado (201) com `status: "failed"` e ' +
          '`failure.code: "PAYMENT_DECLINED"`.',
        headers: createPaymentHeadersSchema,
        body: createPaymentBodySchema,
        response: {
          201: paymentResponseSchema.describe('Pagamento criado (aprovado, recusado ou aguardando)'),
          200: paymentResponseSchema.describe(
            'Idempotency-Key repetida com o mesmo corpo: devolve o pagamento original (header Idempotent-Replayed: true)',
          ),
          ...authErrorResponses,
          400: errorResponse('Dados de entrada inválidos (VALIDATION_ERROR)'),
          422: errorResponse('Produto indisponível (PRODUCT_NOT_AVAILABLE) ou chave reutilizada (IDEMPOTENCY_KEY_REUSED)'),
          ...gatewayErrorResponses,
        },
      },
    },
    async (request, reply) => {
      const { payment, replayed } = await paymentService.createPayment(
        request.body,
        request.headers['idempotency-key'],
      );

      if (replayed) {
        void reply.header('Idempotent-Replayed', 'true');
      }
      return reply
        .status(replayed ? 200 : 201)
        .header('Location', `/payments/${payment.id}`)
        .send(present(payment));
    },
  );

  app.get(
    '/payments',
    {
      schema: {
        tags: ['Payments'],
        summary: 'Lista o histórico de pagamentos com filtros e paginação',
        description: 'Ordenado do mais recente para o mais antigo. Todos os filtros são opcionais e combináveis.',
        querystring: listPaymentsQuerySchema,
        response: {
          200: paymentListResponseSchema.describe('Página de pagamentos'),
          ...authErrorResponses,
          400: errorResponse('Filtro inválido (VALIDATION_ERROR)'),
        },
      },
    },
    async (request) => {
      const result = await paymentService.listPayments(request.query);
      return { data: result.data.map(toPaymentSummaryResponse), meta: result.meta };
    },
  );

  app.get(
    '/payments/:id',
    {
      schema: {
        tags: ['Payments'],
        summary: 'Consulta um pagamento: status atual, itens, dados do gateway e histórico de estados',
        params: paymentIdParamsSchema,
        response: {
          200: paymentResponseSchema.describe('Pagamento encontrado'),
          ...authErrorResponses,
          400: errorResponse('ID não é um UUID válido (VALIDATION_ERROR)'),
          404: errorResponse('Pagamento não encontrado (NOT_FOUND)'),
        },
      },
    },
    async (request) => present(await paymentService.getPayment(request.params.id)),
  );

  app.post(
    '/payments/:id/refund',
    {
      config: { requiredRole: 'admin' },
      schema: {
        tags: ['Payments'],
        summary: 'Reembolsa um pagamento aprovado',
        description:
          '**Exige a ADMIN_API_KEY.** Só pagamentos `paid` podem ser reembolsados. O reembolso é solicitado ao gateway; se ele falhar, ' +
          'o pagamento continua `paid`.',
        params: paymentIdParamsSchema,
        body: refundPaymentBodySchema,
        response: {
          200: paymentResponseSchema.describe('Pagamento reembolsado'),
          ...authErrorResponses,
          400: errorResponse('Dados de entrada inválidos (VALIDATION_ERROR)'),
          403: errorResponse('API key sem permissão: reembolso exige a chave de administrador (FORBIDDEN)'),
          404: errorResponse('Pagamento não encontrado (NOT_FOUND)'),
          409: errorResponse('Status alterado por outra operação simultânea (PAYMENT_STATUS_CHANGED)'),
          422: errorResponse('Pagamento não está `paid` (PAYMENT_NOT_REFUNDABLE)'),
          ...gatewayErrorResponses,
        },
      },
    },
    async (request) => present(await paymentService.refundPayment(request.params.id, request.body?.reason)),
  );

  app.post(
    '/payments/:id/sync',
    {
      schema: {
        tags: ['Payments'],
        summary: 'Sincroniza o status de um pagamento com o gateway (conciliação)',
        description:
          'Consulta o gateway e atualiza um pagamento em `processing`: PIX aguardando pagamento ou resultado ' +
          'incerto após timeout. Pago → `paid`; recusado, cancelado ou expirado → `failed`; ainda aguardando → ' +
          'continua `processing`; cobrança inexistente no gateway → `failed` (`GATEWAY_CHARGE_NOT_FOUND`). ' +
          'Pagamentos em outros status são devolvidos sem consultar o gateway.',
        params: paymentIdParamsSchema,
        response: {
          200: paymentResponseSchema.describe('Pagamento após a sincronização'),
          ...authErrorResponses,
          400: errorResponse('ID não é um UUID válido (VALIDATION_ERROR)'),
          404: errorResponse('Pagamento não encontrado (NOT_FOUND)'),
          409: errorResponse('Status alterado por outra operação simultânea (PAYMENT_STATUS_CHANGED)'),
          ...gatewayErrorResponses,
        },
      },
    },
    async (request) => present(await paymentService.syncPayment(request.params.id)),
  );
};
