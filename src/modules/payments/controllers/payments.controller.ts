import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { authErrorResponses, errorExamples, errorResponse } from '../../../shared/http/error-response.schema';
import type { PaymentService } from '../services/payment.service';
import { paymentErrorExamples, paymentExamples, paymentListExample } from '../schemas/payment.examples';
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
  502: errorResponse(
    'Gateway respondeu com erro ou resposta inválida (GATEWAY_ERROR, GATEWAY_INVALID_RESPONSE)',
    paymentErrorExamples.gatewayError,
  ),
  503: errorResponse(
    'Gateway indisponível ou limitando requisições (GATEWAY_UNAVAILABLE, GATEWAY_RATE_LIMITED)',
    paymentErrorExamples.gatewayUnavailable,
  ),
  504: errorResponse('Gateway não respondeu a tempo (GATEWAY_TIMEOUT)', paymentErrorExamples.gatewayTimeout),
};

const invalidIdResponse = errorResponse(
  'ID não é um UUID válido (VALIDATION_ERROR)',
  errorExamples.validation('id', 'Formato do UUID inválido', 'params'),
);
const notFoundResponse = errorResponse('Pagamento não encontrado (NOT_FOUND)', paymentErrorExamples.notFound);
const statusChangedResponse = errorResponse(
  'Status alterado por outra operação simultânea (PAYMENT_STATUS_CHANGED)',
  paymentErrorExamples.statusChanged,
);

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
          201: paymentResponseSchema.meta({
            description: 'Pagamento criado; o PIX aguarda pagamento (`processing`)',
            example: paymentExamples.processing,
          }),
          200: paymentResponseSchema.meta({
            description:
              'Idempotency-Key repetida com o mesmo corpo: devolve o pagamento original (header Idempotent-Replayed: true)',
            example: paymentExamples.processing,
          }),
          ...authErrorResponses,
          400: errorResponse(
            'Dados de entrada inválidos (VALIDATION_ERROR)',
            errorExamples.validation('buyer.document', 'CPF inválido.'),
          ),
          422: errorResponse(
            'Produto indisponível (PRODUCT_NOT_AVAILABLE) ou chave reutilizada (IDEMPOTENCY_KEY_REUSED)',
            paymentErrorExamples.productNotAvailable,
          ),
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
          200: paymentListResponseSchema.meta({ description: 'Página de pagamentos', example: paymentListExample }),
          ...authErrorResponses,
          400: errorResponse(
            'Filtro inválido (VALIDATION_ERROR)',
            errorExamples.validation(
              'status',
              'Opção inválida: esperava uma das seguintes opções: "pending"|"processing"|"paid"|"failed"|"refunded"',
              'querystring',
            ),
          ),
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
          200: paymentResponseSchema.meta({ description: 'Pagamento encontrado', example: paymentExamples.processing }),
          ...authErrorResponses,
          400: invalidIdResponse,
          404: notFoundResponse,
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
          200: paymentResponseSchema.meta({ description: 'Pagamento reembolsado', example: paymentExamples.refunded }),
          ...authErrorResponses,
          400: errorResponse(
            'Dados de entrada inválidos (VALIDATION_ERROR)',
            errorExamples.validation('reason', 'Pequeno demais: esperava que o texto tivesse >= 3 caracteres'),
          ),
          403: errorResponse(
            'API key sem permissão: reembolso exige a chave de administrador (FORBIDDEN)',
            paymentErrorExamples.forbidden,
          ),
          404: notFoundResponse,
          409: statusChangedResponse,
          422: errorResponse('Pagamento não está `paid` (PAYMENT_NOT_REFUNDABLE)', paymentErrorExamples.notRefundable),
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
          200: paymentResponseSchema.meta({
            description: 'Pagamento após a sincronização (no exemplo, o PIX foi pago)',
            example: paymentExamples.paid,
          }),
          ...authErrorResponses,
          400: invalidIdResponse,
          404: notFoundResponse,
          409: statusChangedResponse,
          ...gatewayErrorResponses,
        },
      },
    },
    async (request) => present(await paymentService.syncPayment(request.params.id)),
  );
};
