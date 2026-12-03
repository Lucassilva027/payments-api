interface RequestBodyLike {
  required?: boolean;
  content?: Record<string, { schema?: { nullable?: boolean } }>;
}

/**
 * Ajuste final na especificação OpenAPI gerada.
 *
 * O @fastify/swagger marca `requestBody.required: true` em toda rota com schema
 * de corpo. Aqui, um corpo cujo schema aceita `null` (corpo opcional, como o do
 * reembolso) passa a constar como não obrigatório.
 */
export function markNullableBodiesAsOptional<T extends { paths?: unknown }>(document: T): T {
  const paths = (document.paths ?? {}) as Record<string, Record<string, { requestBody?: RequestBodyLike }>>;

  for (const pathItem of Object.values(paths)) {
    for (const operation of Object.values(pathItem ?? {})) {
      const requestBody = operation?.requestBody;
      if (requestBody?.content?.['application/json']?.schema?.nullable) {
        requestBody.required = false;
      }
    }
  }
  return document;
}
