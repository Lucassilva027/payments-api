import type { PaymentStatus } from '@prisma/client';
import {
  InvalidStatusTransitionError,
  allowedTransitionsFrom,
  assertTransition,
  canTransition,
  isFinalStatus,
} from '../services/payment-state-machine';

const ALL_STATUSES: PaymentStatus[] = ['pending', 'processing', 'paid', 'failed', 'refunded'];

const VALID: Array<[PaymentStatus, PaymentStatus]> = [
  ['pending', 'processing'],
  ['processing', 'paid'],
  ['processing', 'failed'],
  ['paid', 'refunded'],
];

const INVALID: Array<[PaymentStatus, PaymentStatus]> = ALL_STATUSES.flatMap((from) =>
  ALL_STATUSES.filter((to) => !VALID.some(([f, t]) => f === from && t === to)).map(
    (to) => [from, to] as [PaymentStatus, PaymentStatus],
  ),
);

describe('máquina de estados do pagamento', () => {
  it.each(VALID)('permite %s -> %s', (from, to) => {
    expect(canTransition(from, to)).toBe(true);
    expect(() => assertTransition(from, to)).not.toThrow();
  });

  it.each(INVALID)('bloqueia %s -> %s', (from, to) => {
    expect(canTransition(from, to)).toBe(false);
    expect(() => assertTransition(from, to)).toThrow(InvalidStatusTransitionError);
  });

  it('cobre todas as 25 combinações de estados', () => {
    expect(VALID.length + INVALID.length).toBe(ALL_STATUSES.length ** 2);
  });

  it('o erro de transição inválida é 422 e informa as transições permitidas', () => {
    try {
      assertTransition('paid', 'pending');
      throw new Error('deveria ter lançado');
    } catch (error) {
      expect(error).toMatchObject({
        statusCode: 422,
        code: 'INVALID_STATUS_TRANSITION',
        details: { from: 'paid', to: 'pending', allowed: ['refunded'] },
      });
    }
  });

  it('failed e refunded são estados finais', () => {
    expect(ALL_STATUSES.filter(isFinalStatus)).toEqual(['failed', 'refunded']);
    expect(allowedTransitionsFrom('failed')).toEqual([]);
  });
});
