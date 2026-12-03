import type {
  CreateChargeInput,
  CreateChargeResult,
  PaymentGateway,
  RefundChargeInput,
  RefundChargeResult,
} from '../../src/modules/payments/gateways/payment-gateway';

/**
 * Gateway falso para os testes: nunca acessa a rede.
 *
 * Por padrão imita o staging do Juntos Se Faz: devolve o `simulatedOutcome`
 * pedido (ou "pending" se nenhum). Cada teste pode trocar o comportamento com
 * `mockRejectedValueOnce`, `mockResolvedValueOnce` etc., e conferir as chamadas.
 */
export class FakeGateway implements PaymentGateway {
  readonly name = 'fake-gateway';

  readonly createCharge = jest.fn(
    async (input: CreateChargeInput): Promise<CreateChargeResult> => ({
      gatewayTransactionId: `fake_${input.reference}`,
      status: input.simulatedOutcome ?? 'pending',
      pixCode: `SIMULATED_PIX_${input.reference}`,
    }),
  );

  readonly refundCharge = jest.fn(
    async (input: RefundChargeInput): Promise<RefundChargeResult> => ({
      gatewayTransactionId: input.gatewayTransactionId,
      status: 'refunded',
    }),
  );
}
