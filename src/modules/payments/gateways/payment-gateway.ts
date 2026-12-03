/**
 * Contrato que a camada de negócio usa para falar com um gateway de pagamento.
 *
 * O PaymentService depende só desta interface, nunca da implementação
 * concreta. Isso permite trocar de gateway sem mexer nas regras de negócio
 * e, nos testes, usar um gateway falso sem chamar a rede.
 */

/** Status que o gateway pode devolver ao criar uma cobrança. */
export type GatewayChargeStatus = 'pending' | 'approved' | 'declined' | 'failed';

/**
 * Resultado forçado no ambiente de staging. O Juntos Se Faz aceita o campo
 * `status` na criação para simular aprovação, recusa ou falha.
 */
export type SimulatedOutcome = 'approved' | 'declined' | 'failed';

export interface CreateChargeInput {
  /** ID do pagamento na nossa base; vai como `reference` para rastreabilidade. */
  reference: string;
  amountInCents: number;
  currency: string;
  method: 'pix';
  description: string;
  buyer: { name: string; email: string };
  simulatedOutcome?: SimulatedOutcome;
}

export interface CreateChargeResult {
  gatewayTransactionId: string;
  status: GatewayChargeStatus;
  pixCode: string | null;
}

export interface RefundChargeInput {
  gatewayTransactionId: string;
  reason?: string;
}

export interface RefundChargeResult {
  gatewayTransactionId: string;
  status: 'refunded';
}

export interface PaymentGateway {
  /** Nome do gateway, para logs e documentação. */
  readonly name: string;
  createCharge(input: CreateChargeInput): Promise<CreateChargeResult>;
  refundCharge(input: RefundChargeInput): Promise<RefundChargeResult>;
}
