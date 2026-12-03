import { z } from 'zod';

/**
 * Formato único de erro de toda a API:
 * { "code": "NOT_FOUND", "message": "...", "details": { ... } }
 *
 * - code: identificador estável, para o cliente tratar por programa;
 * - message: texto legível em português;
 * - details: contexto opcional (campos inválidos, IDs, transições permitidas).
 */
export const errorResponseSchema = z.object({
  code: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
});

export type ErrorResponse = z.infer<typeof errorResponseSchema>;

/**
 * Resposta de erro documentada, com descrição e exemplo próprios de cada caso
 * (o Swagger mostra o exemplo exato que a API devolve naquela situação).
 */
export function errorResponse(description: string, example: ErrorResponse) {
  return errorResponseSchema.meta({ description, example });
}

/** Exemplos reutilizados por várias rotas. */
export const errorExamples = {
  validation: (field: string, message: string, location = 'body'): ErrorResponse => ({
    code: 'VALIDATION_ERROR',
    message: 'Dados de entrada inválidos.',
    details: { location, issues: [{ field, message }] },
  }),
  unauthorized: {
    code: 'UNAUTHORIZED',
    message: 'API key ausente ou inválida. Envie-a no header x-api-key.',
  },
} satisfies Record<string, ErrorResponse | ((...args: string[]) => ErrorResponse)>;

/** Respostas de autenticação comuns a todas as rotas protegidas por API key. */
export const authErrorResponses = {
  401: errorResponse('API key ausente ou inválida (UNAUTHORIZED)', errorExamples.unauthorized),
};
