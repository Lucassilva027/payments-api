/**
 * Contrato que a camada de negócio usa para falar com o gateway de pagamento.
 *
 * O PaymentService depende só desta interface, nunca da implementação
 * concreta (PagsmileGateway). Isso isola as regras de negócio dos detalhes do
 * gateway e permite, nos testes, usar um gateway falso sem chamar a rede.
 */

/**
 * Status normalizado de uma cobrança, independente do vocabulário do gateway:
 * - pending:  aguardando pagamento (ex.: PIX gerado e não pago);
 * - approved: paga;
 * - declined: recusada (ex.: dados do pagador inválidos);
 * - failed:   cancelada, expirada ou com falha no processamento;
 * - refunded: reembolsada.
 */
export type GatewayChargeStatus = 'pending' | 'approved' | 'declined' | 'failed' | 'refunded';

export interface CreateChargeInput {
  /** ID do pagamento na nossa base; vai como referência da cobrança (out_trade_no). */
  reference: string;
  amountInCents: number;
  currency: string;
  method: 'pix';
  description: string;
  buyer: { name: string; email: string; document: string };
}

export interface CreateChargeResult {
  gatewayTransactionId: string;
  status: GatewayChargeStatus;
  /** Status original do gateway, guardado para auditoria. */
  rawStatus: string;
  pixCode: string | null;
}

export interface GetChargeInput {
  reference: string;
  /** Pode faltar quando a criação terminou em timeout: a busca é feita pela referência. */
  gatewayTransactionId: string | null;
}

export interface GetChargeResult {
  gatewayTransactionId: string;
  status: GatewayChargeStatus;
  rawStatus: string;
}

export interface RefundChargeInput {
  gatewayTransactionId: string;
  amountInCents: number;
  currency: string;
  reason?: string;
}

export interface RefundChargeResult {
  gatewayTransactionId: string;
  /** Status do reembolso no gateway (ex.: REFUND_PROCESSING). */
  rawStatus: string;
}

export interface PaymentGateway {
  /** Identificador do gateway, gravado em cada pagamento. */
  readonly name: string;

  createCharge(input: CreateChargeInput): Promise<CreateChargeResult>;

  /**
   * Consulta o status atual da cobrança no gateway. Devolve `null` se o gateway
   * não conhece a cobrança (ex.: a criação nunca chegou a ele).
   */
  getCharge(input: GetChargeInput): Promise<GetChargeResult | null>;

  refundCharge(input: RefundChargeInput): Promise<RefundChargeResult>;
}
