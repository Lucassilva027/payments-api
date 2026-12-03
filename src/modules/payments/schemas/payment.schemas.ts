import { z } from 'zod';
import { isValidCpf, normalizeCpf } from '../../../shared/validation/cpf';

/**
 * Schemas Zod dos pagamentos. Cada schema serve, ao mesmo tempo, para:
 * - validar a entrada (o Fastify rejeita com 400 o que não bater);
 * - tipar request/response nos handlers;
 * - gerar a documentação OpenAPI (Swagger) com exemplos.
 */

export const PAYMENT_STATUSES = ['pending', 'processing', 'paid', 'failed', 'refunded'] as const;
export const paymentStatusSchema = z.enum(PAYMENT_STATUSES).meta({
  description:
    'pending: registrado; processing: enviado ao gateway, aguardando resultado; paid: aprovado; ' +
    'failed: recusado ou falha de integração; refunded: reembolsado.',
  example: 'paid',
});

const EXAMPLE_PAYMENT_ID = '3f8e2b1a-7c4d-4e5f-9a6b-1c2d3e4f5a6b';
const EXAMPLE_PRODUCT_ID = '6f1c2a10-0002-4a5e-9c1a-000000000002';

// ---------------------------------------------------------------------------
// Entrada
// ---------------------------------------------------------------------------

const buyerSchema = z.strictObject({
  name: z.string().trim().min(2).max(120).meta({ example: 'Maria Silva' }),
  email: z
    .email()
    .max(254)
    .transform((email) => email.toLowerCase())
    .meta({ example: 'maria.silva@example.com' }),
  document: z
    .string()
    .trim()
    .max(14)
    .transform(normalizeCpf)
    .refine(isValidCpf, 'CPF inválido.')
    .meta({
      description:
        'CPF do comprador, com ou sem pontuação (exigido pela Pagsmile). Nas respostas aparece mascarado. ' +
        'O exemplo é o CPF de teste do sandbox da Pagsmile.',
      example: '11032341882',
    }),
});

const orderItemSchema = z.strictObject({
  productId: z.uuid().meta({ description: 'ID de um produto ativo (ver GET /products)', example: EXAMPLE_PRODUCT_ID }),
  quantity: z.int().min(1).max(10).meta({ example: 1 }),
});

export const createPaymentBodySchema = z
  .strictObject({
    buyer: buyerSchema,
    items: z
      .array(orderItemSchema)
      .min(1)
      .max(20)
      .refine((items) => new Set(items.map((item) => item.productId)).size === items.length, {
        message: 'Cada produto deve aparecer uma única vez; use `quantity` para mais unidades.',
      }),
    paymentMethod: z.enum(['pix']).meta({ description: 'Método de pagamento. Esta loja aceita apenas PIX.' }),
  })
  .meta({
    description: 'Dados do pedido. Preço e total são calculados pelo servidor a partir do catálogo.',
    example: {
      buyer: { name: 'Maria Silva', email: 'maria.silva@example.com', document: '11032341882' },
      items: [
        { productId: EXAMPLE_PRODUCT_ID, quantity: 1 },
        { productId: '6f1c2a10-0005-4a5e-9c1a-000000000005', quantity: 2 },
      ],
      paymentMethod: 'pix',
    },
  });

export type CreatePaymentBody = z.output<typeof createPaymentBodySchema>;

export const createPaymentHeadersSchema = z.looseObject({
  'idempotency-key': z
    .string()
    .min(8)
    .max(255)
    .regex(/^[\x21-\x7E]+$/, 'Use apenas caracteres ASCII visíveis, sem espaços.')
    .optional()
    // Sem `example` de propósito: o Swagger pré-preencheria o campo e todo
    // "Try it out" reutilizaria a mesma chave (outro corpo daria 422).
    .meta({
      description:
        'Opcional, recomendado. Reenviar a mesma chave com o mesmo corpo devolve o pagamento já criado ' +
        '(HTTP 200 + header Idempotent-Replayed) em vez de cobrar de novo. Gere um valor único (ex.: um UUID) ' +
        'por tentativa de compra, como c0a8012e-5b7d-4f3a-9d2e-8f1b2c3d4e5f.',
    }),
});

export const paymentIdParamsSchema = z.object({
  id: z.uuid().meta({ description: 'ID do pagamento (use o `id` devolvido por POST /payments ou GET /payments)' }),
});

const dateOrDateTime = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

export const listPaymentsQuerySchema = z
  .object({
    status: paymentStatusSchema.optional(),
    buyerEmail: z
      .email()
      .transform((email) => email.toLowerCase())
      .optional()
      .meta({ description: 'Filtra pelo e-mail do comprador', example: 'maria.silva@example.com' }),
    createdFrom: dateOrDateTime
      .optional()
      .meta({ description: 'Criados a partir de (YYYY-MM-DD ou ISO 8601)', example: '2026-12-01' }),
    createdTo: dateOrDateTime
      .optional()
      .meta({ description: 'Criados até (inclusive; YYYY-MM-DD considera o dia inteiro)', example: '2026-12-31' }),
    page: z.coerce.number().int().min(1).default(1).meta({ example: 1 }),
    pageSize: z.coerce.number().int().min(1).max(100).default(20).meta({ example: 20 }),
  })
  .refine((query) => !query.createdFrom || !query.createdTo || query.createdFrom <= query.createdTo, {
    message: '`createdFrom` deve ser anterior ou igual a `createdTo`.',
    path: ['createdFrom'],
  });

export type ListPaymentsQuery = z.output<typeof listPaymentsQuerySchema>;

export const refundPaymentBodySchema = z
  .strictObject({
    reason: z.string().trim().min(3).max(200).optional().meta({ example: 'Cliente desistiu da compra' }),
  })
  // Sem corpo, o Fastify entrega `null`: o corpo inteiro é opcional.
  .nullish();

// ---------------------------------------------------------------------------
// Saída
// ---------------------------------------------------------------------------

const failureSchema = z
  .object({
    code: z.string().meta({ example: 'PAYMENT_DECLINED' }),
    message: z.string().meta({ example: 'Pagamento recusado pelo gateway.' }),
  })
  .nullable()
  .meta({ description: 'Preenchido quando o pagamento falhou ou o resultado no gateway é incerto.' });

const paymentSummarySchema = z.object({
  id: z.uuid().meta({ example: EXAMPLE_PAYMENT_ID }),
  status: paymentStatusSchema,
  paymentMethod: z.enum(['pix']),
  amountInCents: z.int().meta({ description: 'Total em centavos (9970 = R$ 99,70)', example: 9970 }),
  currency: z.string().meta({ example: 'BRL' }),
  buyer: z.object({
    name: z.string().meta({ example: 'Maria Silva' }),
    email: z.string().meta({ example: 'maria.silva@example.com' }),
    document: z.string().nullable().meta({ description: 'CPF mascarado', example: '***.323.418-**' }),
  }),
  failure: failureSchema,
  createdAt: z.iso.datetime().meta({ example: '2026-12-03T15:04:05.000Z' }),
  updatedAt: z.iso.datetime().meta({ example: '2026-12-03T15:04:06.000Z' }),
});

export const paymentResponseSchema = paymentSummarySchema.extend({
  items: z.array(
    z.object({
      productId: z.uuid().meta({ example: EXAMPLE_PRODUCT_ID }),
      productName: z.string().meta({ example: 'E-book: SQL Essencial' }),
      unitPriceInCents: z.int().meta({ example: 3990 }),
      quantity: z.int().meta({ example: 1 }),
      subtotalInCents: z.int().meta({ example: 3990 }),
    }),
  ),
  gateway: z.object({
    provider: z.string().meta({ example: 'pagsmile' }),
    transactionId: z.string().nullable().meta({ example: '2026120317085200400' }),
    status: z.string().nullable().meta({ description: 'Status original devolvido pelo gateway', example: 'PROCESSING' }),
    pixCode: z.string().nullable().meta({
      description: 'Código PIX copia-e-cola gerado pelo gateway (no sandbox, não movimenta dinheiro).',
      example: '00020126580014br.gov.bcb.pix0136…',
    }),
  }),
  statusHistory: z
    .array(
      z.object({
        from: paymentStatusSchema.nullable(),
        to: paymentStatusSchema,
        reason: z.string().nullable().meta({ example: 'Aprovado pelo gateway' }),
        at: z.iso.datetime().meta({ example: '2026-12-03T15:04:06.000Z' }),
      }),
    )
    .meta({ description: 'Todas as transições de estado, da mais antiga para a mais recente.' }),
});

export type PaymentResponse = z.input<typeof paymentResponseSchema>;
export type PaymentSummaryResponse = z.input<typeof paymentSummarySchema>;

export const paymentListResponseSchema = z.object({
  data: z.array(paymentSummarySchema),
  meta: z.object({
    page: z.int().meta({ example: 1 }),
    pageSize: z.int().meta({ example: 20 }),
    total: z.int().meta({ example: 42 }),
    totalPages: z.int().meta({ example: 3 }),
  }),
});
