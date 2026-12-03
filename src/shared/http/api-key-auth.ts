import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ForbiddenError, UnauthorizedError } from '../errors/app-error';

/**
 * Papéis de acesso:
 * - client: sistema da loja (cria, consulta e lista pagamentos);
 * - admin:  backoffice (tudo do client + operações sensíveis, como reembolso).
 */
export type ApiRole = 'client' | 'admin';

export interface ApiKeyConfig {
  key: string;
  role: ApiRole;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Papel da API key que autenticou a requisição. */
    apiRole: ApiRole | null;
  }
  interface FastifyContextConfig {
    /** Papel mínimo exigido pela rota. Padrão: client. */
    requiredRole?: ApiRole;
  }
}

export const API_KEY_HEADER = 'x-api-key';

const sha256 = (value: string) => createHash('sha256').update(value).digest();

/**
 * Descobre o papel de uma API key. A comparação é feita em tempo constante
 * (timingSafeEqual sobre hashes de mesmo tamanho) e percorre todas as chaves,
 * para que o tempo de resposta não revele quantos caracteres estão certos.
 */
export function createApiKeyResolver(keys: ApiKeyConfig[]) {
  const hashed = keys.map(({ key, role }) => ({ role, hash: sha256(key) }));

  return (provided: unknown): ApiRole | null => {
    if (typeof provided !== 'string' || provided.length === 0) return null;
    const providedHash = sha256(provided);

    let role: ApiRole | null = null;
    for (const candidate of hashed) {
      if (timingSafeEqual(providedHash, candidate.hash)) role = candidate.role;
    }
    return role;
  };
}

/**
 * Protege todas as rotas registradas em `scope`.
 *
 * Roda no `preParsing`: antes de ler o corpo e validar a entrada (quem não está
 * autenticado recebe 401 sem descobrir nada sobre o formato esperado), mas
 * depois do `onRequest`, onde o limite de requisições conta a tentativa. Assim,
 * tentativas com chave inválida também consomem o limite.
 */
export function protectWithApiKey(scope: FastifyInstance, keys: ApiKeyConfig[]): void {
  const resolveRole = createApiKeyResolver(keys);

  scope.decorateRequest('apiRole', null);
  scope.addHook('preParsing', async (request: FastifyRequest, _reply, payload) => {
    const role = resolveRole(request.headers[API_KEY_HEADER]);
    if (!role) throw new UnauthorizedError();

    request.apiRole = role;
    if (request.routeOptions.config.requiredRole === 'admin' && role !== 'admin') {
      throw new ForbiddenError('Esta operação exige a API key de administrador.');
    }
    return payload;
  });
}
