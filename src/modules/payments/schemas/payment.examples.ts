import type { ErrorResponse } from '../../../shared/http/error-response.schema';
import type { PaymentResponse, PaymentSummaryResponse } from './payment.schemas';

/**
 * Exemplos coerentes para a documentação (Swagger), baseados em uma resposta
 * real do sandbox da Pagsmile. Cada rota mostra o estágio em que o pagamento
 * normalmente está: criado (processing), sincronizado (paid) ou reembolsado.
 */

export const EXAMPLE_PAYMENT_ID = '4ae5a1f0-6c86-4468-8518-5acb3e80cee0';

const CREATED_AT = '2026-12-03T17:53:38.912Z';
const SENT_AT = '2026-12-03T17:53:38.950Z';
const PAID_AT = '2026-12-03T18:02:11.301Z';
const REFUNDED_AT = '2026-12-03T18:30:47.115Z';

const summary: PaymentSummaryResponse = {
  id: EXAMPLE_PAYMENT_ID,
  status: 'processing',
  paymentMethod: 'pix',
  amountInCents: 9970,
  currency: 'BRL',
  buyer: { name: 'Maria Silva', email: 'maria.silva@example.com', document: '***.323.418-**' },
  failure: null,
  createdAt: CREATED_AT,
  updatedAt: SENT_AT,
};

const processing: PaymentResponse = {
  ...summary,
  items: [
    {
      productId: '6f1c2a10-0002-4a5e-9c1a-000000000002',
      productName: 'E-book: SQL Essencial',
      unitPriceInCents: 3990,
      quantity: 1,
      subtotalInCents: 3990,
    },
    {
      productId: '6f1c2a10-0005-4a5e-9c1a-000000000005',
      productName: 'Template: Planner Financeiro para Notion',
      unitPriceInCents: 2990,
      quantity: 2,
      subtotalInCents: 5980,
    },
  ],
  gateway: {
    provider: 'pagsmile',
    transactionId: '2026120317533900406',
    status: 'PROCESSING',
    pixCode: '00020126580014br.gov.bcb.pix013627a44d0a-0736-4bbf-a4a4-6e1106397331520400005303986…',
  },
  statusHistory: [
    { from: null, to: 'pending', reason: 'Pagamento registrado', at: CREATED_AT },
    { from: 'pending', to: 'processing', reason: 'Enviado ao gateway pagsmile', at: SENT_AT },
  ],
};

const paid: PaymentResponse = {
  ...processing,
  status: 'paid',
  updatedAt: PAID_AT,
  gateway: { ...processing.gateway, status: 'SUCCESS' },
  statusHistory: [
    ...processing.statusHistory,
    { from: 'processing', to: 'paid', reason: 'Aprovado pelo gateway', at: PAID_AT },
  ],
};

const refunded: PaymentResponse = {
  ...paid,
  status: 'refunded',
  updatedAt: REFUNDED_AT,
  gateway: { ...paid.gateway, status: 'REFUND_PROCESSING' },
  statusHistory: [
    ...paid.statusHistory,
    { from: 'paid', to: 'refunded', reason: 'Reembolsado: Cliente desistiu da compra', at: REFUNDED_AT },
  ],
};

export const paymentExamples = { processing, paid, refunded };

export const paymentListExample = {
  data: [
    summary,
    {
      ...summary,
      id: '9d2c7b31-58e4-4f0a-b6a2-3c1e8f7d9a04',
      status: 'failed' as const,
      amountInCents: 19700,
      buyer: { name: 'Bruno Lima', email: 'bruno@example.com', document: '***.341.188-**' },
      failure: { code: 'PAYMENT_DECLINED', message: 'Pagamento recusado pelo gateway.' },
      createdAt: '2026-12-03T16:20:05.004Z',
      updatedAt: '2026-12-03T16:20:05.781Z',
    },
  ],
  meta: { page: 1, pageSize: 20, total: 2, totalPages: 1 },
};

const withPayment = (example: ErrorResponse): ErrorResponse => ({
  ...example,
  details: { ...(example.details as object | undefined), paymentId: EXAMPLE_PAYMENT_ID },
});

/** Exemplos de erro específicos dos pagamentos. */
export const paymentErrorExamples = {
  notFound: {
    code: 'NOT_FOUND',
    message: 'Pagamento não encontrado(a).',
    details: { resource: 'Pagamento', id: EXAMPLE_PAYMENT_ID },
  },
  productNotAvailable: {
    code: 'PRODUCT_NOT_AVAILABLE',
    message: 'Um ou mais produtos não existem ou não estão à venda.',
    details: { productIds: ['11111111-1111-4111-8111-111111111111'] },
  },
  notRefundable: {
    code: 'PAYMENT_NOT_REFUNDABLE',
    message: 'Apenas pagamentos com status "paid" podem ser reembolsados (status atual: "processing").',
    details: { paymentId: EXAMPLE_PAYMENT_ID, status: 'processing' },
  },
  statusChanged: {
    code: 'PAYMENT_STATUS_CHANGED',
    message: 'O status do pagamento foi alterado por outra operação. Consulte o pagamento e tente novamente.',
    details: { paymentId: EXAMPLE_PAYMENT_ID, expectedStatus: 'paid' },
  },
  forbidden: { code: 'FORBIDDEN', message: 'Esta operação exige a API key de administrador.' },
  gatewayError: withPayment({
    code: 'GATEWAY_ERROR',
    message: 'O gateway de pagamento retornou um erro ao processar a solicitação.',
  }),
  gatewayUnavailable: withPayment({
    code: 'GATEWAY_UNAVAILABLE',
    message: 'O gateway de pagamento está indisponível. Tente novamente mais tarde.',
  }),
  gatewayTimeout: withPayment({
    code: 'GATEWAY_TIMEOUT',
    message: 'O gateway de pagamento não respondeu a tempo. Tente novamente.',
    details: { timeoutMs: 8000 },
  }),
} satisfies Record<string, ErrorResponse>;
