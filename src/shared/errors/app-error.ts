/**
 * Erro de aplicação com status HTTP e código estável.
 *
 * Toda falha esperada (validação, recurso inexistente, regra de negócio,
 * falha de integração) é representada por uma subclasse deste erro.
 * O error handler central converte qualquer AppError em
 * `{ code, message, details }` com o status HTTP correspondente.
 */
export class AppError extends Error {
  /** Headers HTTP extras a enviar com a resposta de erro (ex.: Retry-After). */
  readonly headers: Record<string, string> = {};

  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = new.target.name;
  }

  /** Acrescenta contexto ao erro (ex.: o ID do pagamento afetado). */
  withDetails(extra: Record<string, unknown>): this {
    const current = this.details && typeof this.details === 'object' ? this.details : {};
    this.details = { ...current, ...extra };
    return this;
  }
}

export class UnauthorizedError extends AppError {
  constructor() {
    super(401, 'UNAUTHORIZED', 'API key ausente ou inválida. Envie-a no header x-api-key.');
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Esta API key não tem permissão para esta operação.') {
    super(403, 'FORBIDDEN', message);
  }
}

export class RateLimitedError extends AppError {
  constructor(limit: number, retryAfterSeconds: number) {
    super(429, 'RATE_LIMITED', 'Limite de requisições excedido. Tente novamente em instantes.', {
      limit,
      retryAfterSeconds,
    });
    this.headers['Retry-After'] = String(retryAfterSeconds);
  }
}

export class NotFoundError extends AppError {
  constructor(resource: string, id: string) {
    super(404, 'NOT_FOUND', `${resource} não encontrado(a).`, { resource, id });
  }
}

/** Requisição válida no formato, mas que viola uma regra de negócio. */
export class BusinessRuleError extends AppError {
  constructor(code: string, message: string, details?: unknown) {
    super(422, code, message, details);
  }
}

export class ConflictError extends AppError {
  constructor(code: string, message: string, details?: unknown) {
    super(409, code, message, details);
  }
}
