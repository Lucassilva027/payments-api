import { z } from 'zod';

/**
 * Formato único de erro de toda a API:
 * { "code": "NOT_FOUND", "message": "...", "details": { ... } }
 *
 * - code: identificador estável, para o cliente tratar por programa;
 * - message: texto legível em português;
 * - details: contexto opcional (campos inválidos, IDs, transições permitidas).
 */
export const errorResponseSchema = z
  .object({
    code: z.string().meta({ example: 'VALIDATION_ERROR' }),
    message: z.string().meta({ example: 'Dados de entrada inválidos.' }),
    details: z.unknown().optional(),
  });

export type ErrorResponse = z.infer<typeof errorResponseSchema>;

/** Gera a resposta de erro documentada com uma descrição específica do endpoint. */
export function errorResponse(description: string) {
  return errorResponseSchema.describe(description);
}

/** Respostas de autenticação comuns a todas as rotas protegidas por API key. */
export const authErrorResponses = {
  401: errorResponse('API key ausente ou inválida (UNAUTHORIZED)'),
};
