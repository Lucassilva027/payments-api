import type {
  CreateChargeInput,
  CreateChargeResult,
  GatewayChargeStatus,
  GetChargeInput,
  GetChargeResult,
  PaymentGateway,
  RefundChargeInput,
  RefundChargeResult,
} from '../../src/modules/payments/gateways/payment-gateway';

/** Status no vocabulário da Pagsmile correspondente a cada status normalizado. */
const RAW_STATUS: Record<GatewayChargeStatus, string> = {
  pending: 'PROCESSING',
  approved: 'SUCCESS',
  declined: 'REFUSED',
  failed: 'EXPIRED',
  refunded: 'REFUNDED',
};

/**
 * Gateway falso para os testes: nunca acessa a rede.
 *
 * Por padrão a cobrança é aprovada na criação e a consulta responde "approved".
 * Para outro resultado na próxima cobrança, use `nextChargeStatus('declined')`;
 * para falhas, `createCharge.mockRejectedValueOnce(...)`. Os mocks permitem
 * conferir as chamadas.
 */
export class FakeGateway implements PaymentGateway {
  readonly name = 'fake-gateway';

  readonly createCharge = jest.fn(
    async (input: CreateChargeInput): Promise<CreateChargeResult> => this.chargeWith('approved', input),
  );

  readonly getCharge = jest.fn(
    async (input: GetChargeInput): Promise<GetChargeResult | null> => ({
      gatewayTransactionId: input.gatewayTransactionId ?? `fake_${input.reference}`,
      status: 'approved',
      rawStatus: RAW_STATUS.approved,
    }),
  );

  readonly refundCharge = jest.fn(
    async (input: RefundChargeInput): Promise<RefundChargeResult> => ({
      gatewayTransactionId: input.gatewayTransactionId,
      rawStatus: 'REFUND_PROCESSING',
    }),
  );

  /** Faz a próxima cobrança criada terminar com o status informado. */
  nextChargeStatus(status: GatewayChargeStatus): void {
    this.createCharge.mockImplementationOnce(async (input) => this.chargeWith(status, input));
  }

  private chargeWith(status: GatewayChargeStatus, input: CreateChargeInput): CreateChargeResult {
    return {
      gatewayTransactionId: `fake_${input.reference}`,
      status,
      rawStatus: RAW_STATUS[status],
      pixCode: `SIMULATED_PIX_${input.reference}`,
    };
  }
}
