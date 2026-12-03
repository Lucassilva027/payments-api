import { Prisma, type PaymentMethod, type PaymentStatus, type PrismaClient } from '@prisma/client';
import { ConflictError } from '../../../shared/errors/app-error';
import { assertTransition } from '../services/payment-state-machine';

const paymentInclude = {
  items: { orderBy: { productName: 'asc' } },
  statusHistory: { orderBy: { createdAt: 'asc' } },
} satisfies Prisma.PaymentInclude;

export type PaymentWithRelations = Prisma.PaymentGetPayload<{ include: typeof paymentInclude }>;
export type PaymentSummary = Prisma.PaymentGetPayload<object>;

export interface NewPaymentItem {
  productId: string;
  productName: string;
  unitPriceInCents: number;
  quantity: number;
}

export interface CreatePendingPaymentData {
  method: PaymentMethod;
  amountInCents: number;
  currency: string;
  buyerName: string;
  buyerEmail: string;
  buyerDocument: string;
  gatewayProvider: string;
  idempotencyKey?: string;
  requestHash?: string;
  items: NewPaymentItem[];
}

/** Campos que podem ser gravados junto com uma transição ou atualização. */
export type PaymentGatewayData = Pick<
  Prisma.PaymentUpdateManyMutationInput,
  'gatewayTransactionId' | 'gatewayStatus' | 'pixCode' | 'failureCode' | 'failureMessage'
>;

export interface PaymentListFilters {
  status?: PaymentStatus;
  buyerEmail?: string;
  createdFrom?: Date;
  createdTo?: Date;
  page: number;
  pageSize: number;
}

/** Outra requisição alterou o status do pagamento entre a leitura e a escrita. */
export class PaymentStatusChangedError extends ConflictError {
  constructor(paymentId: string, expectedStatus: PaymentStatus) {
    super(
      'PAYMENT_STATUS_CHANGED',
      'O status do pagamento foi alterado por outra operação. Consulte o pagamento e tente novamente.',
      { paymentId, expectedStatus },
    );
  }
}

export class PaymentRepository {
  constructor(private readonly prisma: PrismaClient) {}

  findById(id: string): Promise<PaymentWithRelations | null> {
    return this.prisma.payment.findUnique({ where: { id }, include: paymentInclude });
  }

  findByIdempotencyKey(idempotencyKey: string): Promise<PaymentWithRelations | null> {
    return this.prisma.payment.findUnique({ where: { idempotencyKey }, include: paymentInclude });
  }

  /** Cria o pagamento em `pending`, com itens e o primeiro registro do histórico, numa única transação. */
  createPending(data: CreatePendingPaymentData): Promise<PaymentWithRelations> {
    const { items, ...payment } = data;
    return this.prisma.payment.create({
      data: {
        ...payment,
        status: 'pending',
        items: { create: items },
        statusHistory: { create: { fromStatus: null, toStatus: 'pending', reason: 'Pagamento registrado' } },
      },
      include: paymentInclude,
    });
  }

  /**
   * Muda o status respeitando a máquina de estados e registra a transição no
   * histórico, na mesma transação.
   *
   * O UPDATE só acontece se o status no banco ainda for `from` (controle de
   * concorrência otimista). Se outra requisição mudou antes, nada é gravado e
   * PaymentStatusChangedError (409) é lançado.
   */
  async transition(
    id: string,
    from: PaymentStatus,
    to: PaymentStatus,
    options: { reason: string; data?: PaymentGatewayData },
  ): Promise<PaymentWithRelations> {
    assertTransition(from, to);

    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.payment.updateMany({
        where: { id, status: from },
        data: { ...options.data, status: to },
      });
      if (count === 0) {
        throw new PaymentStatusChangedError(id, from);
      }

      await tx.paymentStatusHistory.create({
        data: { paymentId: id, fromStatus: from, toStatus: to, reason: options.reason },
      });

      return tx.payment.findUniqueOrThrow({ where: { id }, include: paymentInclude });
    });
  }

  /** Atualiza dados do gateway sem mudar o status. */
  update(id: string, data: PaymentGatewayData): Promise<PaymentWithRelations> {
    return this.prisma.payment.update({ where: { id }, data, include: paymentInclude });
  }

  async list(filters: PaymentListFilters): Promise<{ data: PaymentSummary[]; total: number }> {
    const where: Prisma.PaymentWhereInput = {
      status: filters.status,
      buyerEmail: filters.buyerEmail ? { equals: filters.buyerEmail, mode: 'insensitive' } : undefined,
      createdAt:
        filters.createdFrom || filters.createdTo ? { gte: filters.createdFrom, lte: filters.createdTo } : undefined,
    };

    const [data, total] = await this.prisma.$transaction([
      this.prisma.payment.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (filters.page - 1) * filters.pageSize,
        take: filters.pageSize,
      }),
      this.prisma.payment.count({ where }),
    ]);

    return { data, total };
  }
}

/** true se o erro for violação de UNIQUE no campo informado (ex.: corrida na mesma Idempotency-Key). */
export function isUniqueViolation(error: unknown, field: string): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }
  const target = error.meta?.target;
  return Array.isArray(target) ? target.some((t) => String(t).includes(field)) : String(target).includes(field);
}
