import { createHash } from 'node:crypto';
import type { PaymentStatus } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import { BusinessRuleError, NotFoundError } from '../../../shared/errors/app-error';
import type { ProductRepository } from '../../products/product.repository';
import {
  GatewayInvalidResponseError,
  GatewayTimeoutError,
  PaymentGatewayError,
} from '../gateways/gateway.errors';
import type {
  CreateChargeResult,
  GatewayChargeStatus,
  GetChargeResult,
  PaymentGateway,
} from '../gateways/payment-gateway';
import {
  isUniqueViolation,
  type NewPaymentItem,
  type PaymentGatewayData,
  type PaymentRepository,
  type PaymentSummary,
  type PaymentWithRelations,
  PaymentStatusChangedError,
} from '../repositories/payment.repository';
import type { WebhookEventRepository } from '../repositories/webhook-event.repository';
import type { CreatePaymentBody, ListPaymentsQuery } from '../schemas/payment.schemas';

const CURRENCY = 'BRL';

const DECLINED = { failureCode: 'PAYMENT_DECLINED', failureMessage: 'Pagamento recusado pelo gateway.' };
const FAILED = { failureCode: 'PAYMENT_FAILED', failureMessage: 'O gateway não conseguiu processar o pagamento.' };

export interface CreatePaymentResult {
  payment: PaymentWithRelations;
  /** true quando a Idempotency-Key já tinha sido usada e devolvemos o pagamento existente. */
  replayed: boolean;
}

export interface PaymentListResult {
  data: PaymentSummary[];
  meta: { page: number; pageSize: number; total: number; totalPages: number };
}

/** Notificação de mudança de status enviada pelo gateway (webhook), já autenticada. */
export interface GatewayNotification {
  provider: string;
  /** Nossa referência enviada na criação da cobrança (= ID do pagamento). */
  reference: string;
  gatewayTransactionId: string;
  rawStatus: string;
  /** Status normalizado; null quando o status do gateway é desconhecido. */
  status: GatewayChargeStatus | null;
}

/**
 * applied: o pagamento mudou de status; ignored: nada a fazer (pagamento
 * inexistente, já em estado final, status desconhecido...); duplicate: evento
 * já recebido antes (reenvio do gateway).
 */
export type NotificationOutcome = 'applied' | 'ignored' | 'duplicate';

export interface NotificationResult {
  outcome: NotificationOutcome;
  paymentId: string | null;
  paymentStatus: PaymentStatus | null;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Regras de negócio dos pagamentos. Orquestra catálogo, banco e gateway;
 * não conhece HTTP (rotas) nem detalhes do gateway concreto.
 */
export class PaymentService {
  constructor(
    private readonly payments: PaymentRepository,
    private readonly products: ProductRepository,
    private readonly gateway: PaymentGateway,
    private readonly logger: FastifyBaseLogger,
    private readonly webhookEvents: WebhookEventRepository,
  ) {}

  get gatewayName(): string {
    return this.gateway.name;
  }

  /**
   * Fluxo de criação:
   * 1. Idempotência: mesma chave + mesmo corpo devolve o pagamento existente.
   * 2. Busca os produtos no catálogo e calcula o total no servidor.
   * 3. Grava o pagamento como `pending` (com itens e histórico).
   * 4. Passa para `processing` e envia a cobrança ao gateway.
   * 5. Aplica o resultado: approved -> paid; declined/failed -> failed;
   *    pending -> continua processing (até o PIX ser pago; ver syncPayment).
   * 6. Falha de integração: grava o motivo e devolve o erro (502/503/504)
   *    com o ID do pagamento em `details`.
   */
  async createPayment(input: CreatePaymentBody, idempotencyKey?: string): Promise<CreatePaymentResult> {
    const requestHash = idempotencyKey ? hashRequest(input) : undefined;

    if (idempotencyKey) {
      const existing = await this.payments.findByIdempotencyKey(idempotencyKey);
      if (existing) return this.replay(existing, requestHash);
    }

    const items = await this.priceItems(input.items);
    const amountInCents = items.reduce((total, item) => total + item.unitPriceInCents * item.quantity, 0);

    let payment: PaymentWithRelations;
    try {
      payment = await this.payments.createPending({
        method: input.paymentMethod,
        amountInCents,
        currency: CURRENCY,
        buyerName: input.buyer.name,
        buyerEmail: input.buyer.email,
        buyerDocument: input.buyer.document,
        gatewayProvider: this.gateway.name,
        idempotencyKey,
        requestHash,
        items,
      });
    } catch (error) {
      // Duas requisições simultâneas com a mesma chave: a segunda perde no UNIQUE
      // do banco e devolve o pagamento criado pela primeira.
      if (idempotencyKey && isUniqueViolation(error, 'idempotency_key')) {
        const existing = await this.payments.findByIdempotencyKey(idempotencyKey);
        if (existing) return this.replay(existing, requestHash);
      }
      throw error;
    }

    payment = await this.payments.transition(payment.id, 'pending', 'processing', {
      reason: `Enviado ao gateway ${this.gateway.name}`,
    });

    let charge: CreateChargeResult;
    try {
      charge = await this.gateway.createCharge({
        reference: payment.id,
        amountInCents,
        currency: CURRENCY,
        method: input.paymentMethod,
        description: describeOrder(items),
        buyer: { name: input.buyer.name, email: input.buyer.email, document: input.buyer.document },
      });
    } catch (error) {
      if (error instanceof PaymentGatewayError) {
        await this.recordIntegrationFailure(payment.id, error);
        throw error.withDetails({ paymentId: payment.id });
      }
      throw error;
    }

    payment = await this.applyGatewayStatus(payment.id, charge, {
      gatewayTransactionId: charge.gatewayTransactionId,
      gatewayStatus: charge.rawStatus,
      pixCode: charge.pixCode,
    });
    this.logger.info({ paymentId: payment.id, status: payment.status }, 'pagamento processado');
    return { payment, replayed: false };
  }

  async getPayment(id: string): Promise<PaymentWithRelations> {
    const payment = await this.payments.findById(id);
    if (!payment) throw new NotFoundError('Pagamento', id);
    return payment;
  }

  async listPayments(query: ListPaymentsQuery): Promise<PaymentListResult> {
    const { data, total } = await this.payments.list({
      status: query.status,
      buyerEmail: query.buyerEmail,
      createdFrom: query.createdFrom ? parseDateBoundary(query.createdFrom, 'start') : undefined,
      createdTo: query.createdTo ? parseDateBoundary(query.createdTo, 'end') : undefined,
      page: query.page,
      pageSize: query.pageSize,
    });

    return {
      data,
      meta: { page: query.page, pageSize: query.pageSize, total, totalPages: Math.ceil(total / query.pageSize) },
    };
  }

  /**
   * Conciliação: consulta o gateway e atualiza um pagamento que está
   * `processing` (PIX aguardando pagamento, ou resultado incerto após timeout).
   * - approved -> paid; declined/failed -> failed; pending -> continua processing;
   * - cobrança inexistente no gateway (a criação nunca chegou lá) -> failed.
   * Pagamentos em outros status são devolvidos sem consultar o gateway.
   */
  async syncPayment(id: string): Promise<PaymentWithRelations> {
    const payment = await this.getPayment(id);

    if (payment.status !== 'processing') {
      return payment;
    }

    let charge: GetChargeResult | null;
    try {
      charge = await this.gateway.getCharge({ reference: payment.id, gatewayTransactionId: payment.gatewayTransactionId });
    } catch (error) {
      if (error instanceof PaymentGatewayError) throw error.withDetails({ paymentId: id });
      throw error;
    }

    if (!charge) {
      return this.payments.transition(id, 'processing', 'failed', {
        reason: 'Sincronização: a cobrança não existe no gateway',
        data: {
          failureCode: 'GATEWAY_CHARGE_NOT_FOUND',
          failureMessage: 'A cobrança não chegou a ser criada no gateway.',
        },
      });
    }

    const synced = await this.applyGatewayStatus(id, charge, {
      gatewayTransactionId: charge.gatewayTransactionId,
      gatewayStatus: charge.rawStatus,
    });
    this.logger.info({ paymentId: id, status: synced.status }, 'pagamento sincronizado com o gateway');
    return synced;
  }

  /**
   * Reembolso: só pagamentos `paid`. Primeiro o gateway aceita o reembolso;
   * só então gravamos `refunded`. Se o gateway falhar, o pagamento continua `paid`.
   */
  async refundPayment(id: string, reason?: string): Promise<PaymentWithRelations> {
    const payment = await this.getPayment(id);

    if (payment.status !== 'paid') {
      throw new BusinessRuleError(
        'PAYMENT_NOT_REFUNDABLE',
        `Apenas pagamentos com status "paid" podem ser reembolsados (status atual: "${payment.status}").`,
        { paymentId: id, status: payment.status },
      );
    }
    if (!payment.gatewayTransactionId) {
      // Não deveria acontecer: todo pagamento `paid` veio de uma aprovação do gateway.
      throw new Error(`Pagamento ${id} está paid sem gatewayTransactionId`);
    }

    let refund;
    try {
      refund = await this.gateway.refundCharge({
        gatewayTransactionId: payment.gatewayTransactionId,
        amountInCents: payment.amountInCents,
        currency: payment.currency,
        reason,
      });
    } catch (error) {
      if (error instanceof PaymentGatewayError) throw error.withDetails({ paymentId: id });
      throw error;
    }

    const refunded = await this.payments.transition(id, 'paid', 'refunded', {
      reason: reason ? `Reembolsado: ${reason}` : 'Reembolsado',
      data: { gatewayStatus: refund.rawStatus },
    });
    this.logger.info({ paymentId: id }, 'pagamento reembolsado');
    return refunded;
  }

  /**
   * Aplica uma notificação (webhook) do gateway, de forma idempotente:
   * - o mesmo evento (cobrança + status) reenviado é reconhecido e não reaplicado;
   * - processing -> paid / failed conforme o status (mesma regra do sync);
   * - paid + REFUNDED -> refunded (confirmação de reembolso);
   * - qualquer outra combinação é registrada e ignorada (ex.: pagamento já em
   *   estado final, notificação fora de ordem, cobrança de outro pagamento).
   */
  async handleGatewayNotification(notification: GatewayNotification): Promise<NotificationResult> {
    const eventKey = `${notification.gatewayTransactionId}:${notification.rawStatus}`;
    const duplicate = (payment: PaymentWithRelations | null): NotificationResult => ({
      outcome: 'duplicate',
      paymentId: payment?.id ?? null,
      paymentStatus: payment?.status ?? null,
    });

    if (await this.webhookEvents.exists(notification.provider, eventKey)) {
      return duplicate(null);
    }

    const payment = UUID_PATTERN.test(notification.reference)
      ? await this.payments.findById(notification.reference)
      : null;
    let current = payment;
    let outcome: 'applied' | 'ignored' = 'ignored';

    // A cobrança notificada precisa ser a mesma que gravamos para este pagamento.
    const sameCharge =
      payment && (!payment.gatewayTransactionId || payment.gatewayTransactionId === notification.gatewayTransactionId);

    if (payment && sameCharge && notification.status) {
      try {
        if (payment.status === 'processing') {
          current = await this.applyGatewayStatus(
            payment.id,
            { status: notification.status, rawStatus: notification.rawStatus },
            { gatewayTransactionId: notification.gatewayTransactionId, gatewayStatus: notification.rawStatus },
          );
        } else if (payment.status === 'paid' && notification.status === 'refunded') {
          current = await this.payments.transition(payment.id, 'paid', 'refunded', {
            reason: 'Reembolso confirmado pelo gateway',
            data: { gatewayStatus: notification.rawStatus },
          });
        }
        outcome = current!.status !== payment.status ? 'applied' : 'ignored';
      } catch (error) {
        // Outra entrega simultânea do mesmo evento mudou o pagamento primeiro.
        if (error instanceof PaymentStatusChangedError) return duplicate(payment);
        throw error;
      }
    }

    const recorded = await this.webhookEvents.record({
      provider: notification.provider,
      eventKey,
      paymentId: payment?.id ?? null,
      rawStatus: notification.rawStatus,
      outcome,
    });
    if (!recorded) return duplicate(current);

    this.logger.info(
      { paymentId: payment?.id ?? null, rawStatus: notification.rawStatus, outcome },
      'notificação do gateway processada',
    );
    return { outcome, paymentId: payment?.id ?? null, paymentStatus: current?.status ?? null };
  }

  // -------------------------------------------------------------------------

  private replay(existing: PaymentWithRelations, requestHash: string | undefined): CreatePaymentResult {
    if (existing.requestHash !== requestHash) {
      throw new BusinessRuleError(
        'IDEMPOTENCY_KEY_REUSED',
        'Esta Idempotency-Key já foi usada com um corpo de requisição diferente. Gere uma nova chave para um novo pagamento.',
      );
    }
    this.logger.info({ paymentId: existing.id }, 'requisição idempotente repetida: devolvendo pagamento existente');
    return { payment: existing, replayed: true };
  }

  /** Busca os produtos e congela nome e preço do catálogo em cada item. */
  private async priceItems(requested: CreatePaymentBody['items']): Promise<NewPaymentItem[]> {
    const products = await this.products.findActiveByIds(requested.map((item) => item.productId));
    const byId = new Map(products.map((product) => [product.id, product]));

    const unavailable = requested.filter((item) => !byId.has(item.productId)).map((item) => item.productId);
    if (unavailable.length > 0) {
      throw new BusinessRuleError('PRODUCT_NOT_AVAILABLE', 'Um ou mais produtos não existem ou não estão à venda.', {
        productIds: unavailable,
      });
    }

    return requested.map((item) => {
      const product = byId.get(item.productId)!;
      return {
        productId: product.id,
        productName: product.name,
        unitPriceInCents: product.priceInCents,
        quantity: item.quantity,
      };
    });
  }

  /**
   * Aplica o status normalizado do gateway a um pagamento em `processing`
   * (usado na criação e na sincronização).
   */
  private async applyGatewayStatus(
    paymentId: string,
    charge: Pick<CreateChargeResult, 'status' | 'rawStatus'>,
    gatewayData: PaymentGatewayData,
  ): Promise<PaymentWithRelations> {
    switch (charge.status) {
      case 'approved':
        return this.payments.transition(paymentId, 'processing', 'paid', {
          reason: 'Aprovado pelo gateway',
          // Limpa um eventual motivo de falha provisório (ex.: timeout que depois se confirmou pago).
          data: { ...gatewayData, failureCode: null, failureMessage: null },
        });
      case 'declined':
        return this.payments.transition(paymentId, 'processing', 'failed', {
          reason: 'Recusado pelo gateway',
          data: { ...gatewayData, ...DECLINED },
        });
      case 'failed':
        return this.payments.transition(paymentId, 'processing', 'failed', {
          reason: 'Falha informada pelo gateway',
          data: { ...gatewayData, ...FAILED },
        });
      case 'pending':
        // Aguardando o pagamento do PIX: continua em processing.
        return this.payments.update(paymentId, gatewayData);
      case 'refunded':
        // Um pagamento em processing não pode estar reembolsado: registra e não muda o status.
        this.logger.warn({ paymentId, rawStatus: charge.rawStatus }, 'gateway informou reembolso de cobrança não paga');
        return this.payments.update(paymentId, gatewayData);
    }
  }

  /**
   * Timeout ou resposta ilegível: a cobrança PODE ter sido criada no gateway,
   * então o resultado é incerto e o pagamento continua `processing` (pode ser
   * conciliado depois com POST /payments/:id/sync). Nos demais erros o gateway
   * claramente não processou a cobrança: o pagamento vai para `failed`.
   */
  private async recordIntegrationFailure(paymentId: string, error: PaymentGatewayError): Promise<void> {
    try {
      const outcomeUnknown = error instanceof GatewayTimeoutError || error instanceof GatewayInvalidResponseError;
      if (outcomeUnknown) {
        await this.payments.update(paymentId, {
          failureCode: error.code,
          failureMessage: 'Resultado incerto no gateway; o pagamento aguarda conciliação.',
        });
      } else {
        await this.payments.transition(paymentId, 'processing', 'failed', {
          reason: `Falha de integração: ${error.code}`,
          data: { failureCode: error.code, failureMessage: error.message },
        });
      }
    } catch (persistError) {
      // Não esconde o erro original do gateway por causa de uma falha secundária.
      this.logger.error({ err: persistError, paymentId }, 'não foi possível registrar a falha de integração');
    }
  }
}

/** SHA-256 do corpo com chaves ordenadas: o mesmo conteúdo sempre gera o mesmo hash. */
export function hashRequest(body: unknown): string {
  return createHash('sha256').update(stableStringify(body)).digest('hex');
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function describeOrder(items: NewPaymentItem[]): string {
  return items
    .map((item) => `${item.quantity}x ${item.productName}`)
    .join(', ')
    .slice(0, 255);
}

/** "2026-12-03" vira o início (00:00) ou o fim (23:59:59.999 UTC) do dia; data-hora ISO é usada como está. */
export function parseDateBoundary(value: string, edge: 'start' | 'end'): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return new Date(`${value}T${edge === 'start' ? '00:00:00.000' : '23:59:59.999'}Z`);
  }
  return new Date(value);
}
