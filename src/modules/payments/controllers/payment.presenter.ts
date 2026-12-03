import { maskCpf } from '../../../shared/validation/cpf';
import type { PaymentSummary, PaymentWithRelations } from '../repositories/payment.repository';
import type { PaymentResponse, PaymentSummaryResponse } from '../schemas/payment.schemas';

/**
 * Converte o modelo do banco para o contrato público da API.
 * Campos internos (hash e chave de idempotência) nunca saem daqui, e o CPF sai mascarado.
 */
export function toPaymentSummaryResponse(payment: PaymentSummary): PaymentSummaryResponse {
  return {
    id: payment.id,
    status: payment.status,
    paymentMethod: payment.method,
    amountInCents: payment.amountInCents,
    currency: payment.currency,
    buyer: {
      name: payment.buyerName,
      email: payment.buyerEmail,
      document: payment.buyerDocument ? maskCpf(payment.buyerDocument) : null,
    },
    failure:
      payment.failureCode && payment.failureMessage
        ? { code: payment.failureCode, message: payment.failureMessage }
        : null,
    createdAt: payment.createdAt.toISOString(),
    updatedAt: payment.updatedAt.toISOString(),
  };
}

/** `fallbackProvider`: gateway ativo, usado para pagamentos antigos que não gravaram o gateway. */
export function toPaymentResponse(payment: PaymentWithRelations, fallbackProvider: string): PaymentResponse {
  return {
    ...toPaymentSummaryResponse(payment),
    items: payment.items.map((item) => ({
      productId: item.productId,
      productName: item.productName,
      unitPriceInCents: item.unitPriceInCents,
      quantity: item.quantity,
      subtotalInCents: item.unitPriceInCents * item.quantity,
    })),
    gateway: {
      provider: payment.gatewayProvider ?? fallbackProvider,
      transactionId: payment.gatewayTransactionId,
      status: payment.gatewayStatus,
      pixCode: payment.pixCode,
    },
    statusHistory: payment.statusHistory.map((entry) => ({
      from: entry.fromStatus,
      to: entry.toStatus,
      reason: entry.reason,
      at: entry.createdAt.toISOString(),
    })),
  };
}
