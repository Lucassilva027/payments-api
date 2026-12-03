/**
 * Erro de aplicação com status HTTP e código estável.
 *
 * Toda falha esperada (validação, recurso inexistente, regra de negócio,
 * falha de integração) é representada por uma subclasse deste erro.
 * O error handler central converte qualquer AppError em
 * `{ code, message, details }` com o status HTTP correspondente.
 */
export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = new.target.name;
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
