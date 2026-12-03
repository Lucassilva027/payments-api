import type { PaymentStatus } from '@prisma/client';
import { BusinessRuleError } from '../../../shared/errors/app-error';

/**
 * Máquina de estados do pagamento.
 *
 *   pending ──► processing ──► paid ──► refunded
 *                    │
 *                    └──────► failed
 *
 * - pending:    registrado na nossa base, ainda não enviado ao gateway;
 * - processing: enviado ao gateway, aguardando resultado definitivo;
 * - paid:       aprovado pelo gateway;
 * - failed:     recusado pelo gateway ou falha definitiva de integração;
 * - refunded:   reembolsado após ter sido pago.
 *
 * `failed` e `refunded` são estados finais. Qualquer transição fora desta
 * tabela (ex.: paid -> pending) é rejeitada.
 */
const ALLOWED_TRANSITIONS: Readonly<Record<PaymentStatus, readonly PaymentStatus[]>> = {
  pending: ['processing'],
  processing: ['paid', 'failed'],
  paid: ['refunded'],
  failed: [],
  refunded: [],
};

export function canTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function allowedTransitionsFrom(from: PaymentStatus): readonly PaymentStatus[] {
  return ALLOWED_TRANSITIONS[from];
}

export function isFinalStatus(status: PaymentStatus): boolean {
  return ALLOWED_TRANSITIONS[status].length === 0;
}

export class InvalidStatusTransitionError extends BusinessRuleError {
  constructor(from: PaymentStatus, to: PaymentStatus) {
    super('INVALID_STATUS_TRANSITION', `Não é possível alterar um pagamento de "${from}" para "${to}".`, {
      from,
      to,
      allowed: ALLOWED_TRANSITIONS[from],
    });
  }
}

export function assertTransition(from: PaymentStatus, to: PaymentStatus): void {
  if (!canTransition(from, to)) {
    throw new InvalidStatusTransitionError(from, to);
  }
}
