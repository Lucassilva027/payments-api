import { createHash } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { GatewayInvalidResponseError, GatewayRequestError } from './gateway.errors';
import { centsToDecimalString, GatewayHttpClient, type FetchFn } from './gateway-http';
import type {
  CreateChargeInput,
  CreateChargeResult,
  GatewayChargeStatus,
  GetChargeInput,
  GetChargeResult,
  PaymentGateway,
  RefundChargeInput,
  RefundChargeResult,
} from './payment-gateway';

export interface PagsmileConfig {
  baseUrl: string;
  appId: string;
  securityKey: string;
  /** URL que a Pagsmile chama com as notificações de status (obrigatória na API deles). */
  notifyUrl: string;
  timeoutMs: number;
}

export interface PagsmileGatewayOptions {
  fetchFn?: FetchFn;
  /** Relógio injetável, para testes determinísticos do campo `timestamp`. */
  now?: () => Date;
}

/** Código de sucesso da Pagsmile. Os erros também chegam com HTTP 200, diferenciados por `code`. */
const SUCCESS_CODE = '10000';

/**
 * Envelope comum às respostas da Pagsmile. Só os campos que usamos são
 * validados; dados do pagador devolvidos pela API são descartados.
 */
const envelopeSchema = z.object({
  code: z.union([z.string(), z.number()]).transform(String),
  msg: z.string().optional(),
  sub_code: z.string().optional(),
  trade_no: z.string().min(1).max(255).optional(),
  trade_status: z.string().optional(),
  qr_code: z.string().optional(),
  refund_status: z.string().optional(),
});

type Envelope = z.infer<typeof envelopeSchema>;

/**
 * Vocabulário de status da Pagsmile -> status normalizado.
 * https://docs.pagsmile.com/reference/payin/data/payin-status.md
 */
const STATUS_MAP: Record<string, GatewayChargeStatus> = {
  INITIAL: 'pending',
  PROCESSING: 'pending',
  RISK_CONTROLLING: 'pending',
  SUCCESS: 'approved',
  // Reembolso em análise, em andamento, revertido ou recusado: a cobrança continua paga.
  REFUND_VERIFYING: 'approved',
  REFUND_PROCESSING: 'approved',
  REFUND_REVOKE: 'approved',
  REFUND_REFUSED: 'approved',
  REFUNDED: 'refunded',
  REFUSED: 'declined',
  REFUSE_FAILED: 'declined',
  CANCEL: 'failed',
  EXPIRED: 'failed',
};

/**
 * Adapter do gateway Pagsmile (ambiente sandbox), método PIX.
 * Documentação: https://docs.pagsmile.com/payin/submit-a-payin/brazil/pix
 *
 * Particularidades tratadas aqui:
 * - autenticação HTTP Basic com base64(app_id:security_key);
 * - valor como texto decimal ("39.90") e CPF do pagador obrigatório;
 * - erros de negócio chegam com HTTP 200 e `code` diferente de "10000";
 *   o resultado é decidido pelo `code`, não pelo status HTTP;
 * - cobrança recusada (ex.: CPF inválido) chega como erro, mas com
 *   `trade_no` e `trade_status: REFUSED`: é tratada como recusa, não como falha;
 * - o sandbox guarda estado: há consulta (getCharge) e o reembolso valida o status.
 */
export class PagsmileGateway implements PaymentGateway {
  readonly name = 'pagsmile';
  private readonly http: GatewayHttpClient;
  private readonly now: () => Date;

  constructor(
    private readonly config: PagsmileConfig,
    private readonly logger: FastifyBaseLogger,
    options: PagsmileGatewayOptions = {},
  ) {
    const credentials = Buffer.from(`${config.appId}:${config.securityKey}`).toString('base64');
    this.http = new GatewayHttpClient(
      {
        gateway: this.name,
        baseUrl: config.baseUrl,
        timeoutMs: config.timeoutMs,
        headers: { Authorization: `Basic ${credentials}` },
        credentialsHint: 'PAGSMILE_APP_ID e PAGSMILE_SECURITY_KEY',
      },
      logger,
      options.fetchFn,
    );
    this.now = options.now ?? (() => new Date());
  }

  async createCharge(input: CreateChargeInput): Promise<CreateChargeResult> {
    const body = {
      ...this.baseFields(),
      method: 'PIX',
      out_trade_no: input.reference,
      notify_url: this.config.notifyUrl,
      subject: input.description.slice(0, 128),
      content: input.description.slice(0, 255),
      order_amount: centsToDecimalString(input.amountInCents),
      order_currency: input.currency,
      buyer_id: buyerIdFor(input.buyer.email),
      customer: {
        name: input.buyer.name,
        email: input.buyer.email,
        identify: { type: 'CPF', number: input.buyer.document },
      },
    };

    const envelope = await this.http.postJson('createCharge', '/trade/pay', body, envelopeSchema);

    // Recusas (ex.: CPF inválido) chegam com code de erro, mas já criaram a cobrança.
    if (envelope.trade_no && envelope.trade_status) {
      return {
        gatewayTransactionId: envelope.trade_no,
        status: this.mapStatus(envelope.trade_status, 'createCharge'),
        rawStatus: envelope.trade_status,
        pixCode: envelope.qr_code ?? null,
      };
    }

    throw this.businessFailure('createCharge', envelope);
  }

  async getCharge(input: GetChargeInput): Promise<GetChargeResult | null> {
    const body = {
      ...this.baseFields(),
      ...(input.gatewayTransactionId ? { trade_no: input.gatewayTransactionId } : { out_trade_no: input.reference }),
    };

    const envelope = await this.http.postJson('getCharge', '/trade/query', body, envelopeSchema);

    if (envelope.code === SUCCESS_CODE && envelope.trade_no && envelope.trade_status) {
      return {
        gatewayTransactionId: envelope.trade_no,
        status: this.mapStatus(envelope.trade_status, 'getCharge'),
        rawStatus: envelope.trade_status,
      };
    }
    if (envelope.sub_code === 'not-exist') {
      return null;
    }

    throw this.businessFailure('getCharge', envelope);
  }

  async refundCharge(input: RefundChargeInput): Promise<RefundChargeResult> {
    const body = {
      ...this.baseFields(),
      trade_no: input.gatewayTransactionId,
      refund_currency: input.currency,
      refund_amount: centsToDecimalString(input.amountInCents),
      refund_reason: input.reason ?? 'requested_by_customer',
    };

    const envelope = await this.http.postJson('refundCharge', '/trade/refund', body, envelopeSchema);

    if (envelope.code === SUCCESS_CODE) {
      // A Pagsmile aceita o pedido e conclui o reembolso de forma assíncrona.
      return { gatewayTransactionId: input.gatewayTransactionId, rawStatus: envelope.refund_status ?? 'REFUND_PROCESSING' };
    }

    throw this.businessFailure('refundCharge', envelope);
  }

  /** Campos exigidos em toda chamada: app_id e timestamp "yyyy-MM-dd HH:mm:ss" (UTC). */
  private baseFields() {
    return {
      app_id: this.config.appId,
      timestamp: this.now().toISOString().replace('T', ' ').slice(0, 19),
    };
  }

  private mapStatus(rawStatus: string, operation: string): GatewayChargeStatus {
    const status = toPagsmileChargeStatus(rawStatus);
    if (!status) {
      this.logger.error({ gateway: this.name, operation, rawStatus }, 'gateway: status desconhecido');
      throw new GatewayInvalidResponseError();
    }
    return status;
  }

  /** Erro de negócio da Pagsmile (HTTP 200 com code != 10000) -> 502 genérico; detalhe só no log. */
  private businessFailure(operation: string, envelope: Envelope) {
    const context = { gateway: this.name, operation, upstreamCode: envelope.code, upstreamSubCode: envelope.sub_code };

    if (envelope.code === SUCCESS_CODE) {
      // "Sucesso" sem os campos essenciais: fora do contrato.
      this.logger.error(context, 'gateway: resposta de sucesso sem trade_no/trade_status');
      return new GatewayInvalidResponseError();
    }

    if (envelope.sub_code === 'invalid-signature') {
      this.logger.error(context, 'gateway: credenciais recusadas, verifique PAGSMILE_APP_ID e PAGSMILE_SECURITY_KEY');
      return new GatewayRequestError(401);
    }

    this.logger.error(context, 'gateway: operação recusada pelo gateway');
    return new GatewayRequestError(400);
  }
}

/** Converte um status da Pagsmile para o status normalizado; null se for desconhecido. */
export function toPagsmileChargeStatus(rawStatus: string): GatewayChargeStatus | null {
  return Object.hasOwn(STATUS_MAP, rawStatus) ? STATUS_MAP[rawStatus]! : null;
}

/**
 * A Pagsmile exige um ID do comprador no sistema do lojista. Como a loja não
 * tem cadastro de usuários, derivamos um ID estável do e-mail, sem expô-lo.
 */
export function buyerIdFor(email: string): string {
  return `buyer_${createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 24)}`;
}
