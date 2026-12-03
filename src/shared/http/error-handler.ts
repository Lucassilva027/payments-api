import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors, isResponseSerializationError } from 'fastify-type-provider-zod';
import { AppError } from '../errors/app-error';
import type { ErrorResponse } from './error-response.schema';

/**
 * Tratamento centralizado de erros. Toda resposta de erro da API sai daqui,
 * sempre no formato { code, message, details }.
 *
 * Erros inesperados (bugs) viram 500 com mensagem genérica: o detalhe técnico
 * vai só para o log, nunca para o cliente.
 */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError, request: FastifyRequest, reply: FastifyReply) => {
    // 1. Validação de entrada (schemas Zod das rotas) -> 400
    if (hasZodFastifySchemaValidationErrors(error)) {
      return send(reply, 400, {
        code: 'VALIDATION_ERROR',
        message: 'Dados de entrada inválidos.',
        details: {
          location: error.validationContext,
          issues: error.validation.flatMap(toValidationIssues),
        },
      });
    }

    // 2. Erros de domínio e de integração (AppError e subclasses)
    if (error instanceof AppError) {
      void reply.headers(error.headers);
      if (error.statusCode >= 500) {
        request.log.warn({ code: error.code, details: error.details }, 'requisição falhou por dependência externa');
      }
      return send(reply, error.statusCode, {
        code: error.code,
        message: error.message,
        ...(error.details !== undefined && { details: error.details }),
      });
    }

    // 3. Resposta que não bate com o schema documentado: bug nosso -> 500
    if (isResponseSerializationError(error)) {
      request.log.error({ err: error, issues: error.cause.issues }, 'resposta fora do schema documentado');
      return sendInternalError(reply);
    }

    // 4. Erros do próprio Fastify com status 4xx (JSON malformado, corpo grande demais,
    //    Content-Type não suportado...) -> mantém o status, padroniza o formato
    if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
      const known = error.code ? FASTIFY_ERRORS[error.code] : undefined;
      return send(reply, error.statusCode, {
        code: known?.code ?? 'BAD_REQUEST',
        message: known?.message ?? error.message,
      });
    }

    // 5. Qualquer outra coisa é inesperada -> 500 genérico
    request.log.error({ err: error }, 'erro não tratado');
    return sendInternalError(reply);
  });

  app.setNotFoundHandler((request, reply) =>
    send(reply, 404, {
      code: 'ROUTE_NOT_FOUND',
      message: `Rota ${request.method} ${request.url.split('?')[0]} não existe.`,
    }),
  );
}

function send(reply: FastifyReply, statusCode: number, body: ErrorResponse) {
  return reply.status(statusCode).type('application/json').send(body);
}

function sendInternalError(reply: FastifyReply) {
  return send(reply, 500, {
    code: 'INTERNAL_ERROR',
    message: 'Erro interno inesperado. Tente novamente mais tarde.',
  });
}

const FASTIFY_ERRORS: Record<string, { code: string; message: string }> = {
  FST_ERR_CTP_INVALID_JSON_BODY: { code: 'INVALID_JSON', message: 'O corpo da requisição não é um JSON válido.' },
  FST_ERR_CTP_EMPTY_JSON_BODY: {
    code: 'INVALID_JSON',
    message: 'O corpo está vazio, mas o Content-Type é application/json.',
  },
  FST_ERR_CTP_BODY_TOO_LARGE: { code: 'PAYLOAD_TOO_LARGE', message: 'O corpo da requisição excede o tamanho máximo.' },
  FST_ERR_CTP_INVALID_MEDIA_TYPE: {
    code: 'UNSUPPORTED_MEDIA_TYPE',
    message: 'Content-Type não suportado. Use application/json.',
  },
};

interface ValidationIssue {
  instancePath: string;
  message?: string;
  params?: Record<string, unknown>;
}

/** Converte um erro de validação em itens { field, message }, um por campo afetado. */
function toValidationIssues(issue: ValidationIssue): Array<{ field: string | null; message: string }> {
  const basePath = issue.instancePath.replace(/^\//, '').replaceAll('/', '.');
  const unknownKeys = issue.params?.keys;

  // Campo não previsto no schema (objetos estritos): aponta cada campo extra.
  if (Array.isArray(unknownKeys) && unknownKeys.length > 0) {
    return unknownKeys.map((key) => ({
      field: basePath ? `${basePath}.${String(key)}` : String(key),
      message: 'Campo não permitido.',
    }));
  }

  return [{ field: basePath || null, message: issue.message ?? 'Valor inválido.' }];
}
