# Payments API — Loja de produtos digitais

[![CI](https://github.com/Lucassilva027/payments-api/actions/workflows/ci.yml/badge.svg)](https://github.com/Lucassilva027/payments-api/actions/workflows/ci.yml)

API back-end para **criar, consultar e reembolsar pagamentos** de uma loja de produtos digitais (e-books, cursos e templates), integrada ao gateway **Juntos Se Faz** em ambiente de **staging**.

Desenvolvida como solução do desafio técnico para a vaga de Desenvolvedor Back-end Júnior. O objetivo é demonstrar uma API simples, funcional, segura e bem documentada, com:

- integração isolada e resiliente com um gateway de pagamentos externo;
- consistência dos dados (máquina de estados, histórico de transições, idempotência);
- validação de entrada, tratamento centralizado de erros e códigos HTTP adequados;
- testes automatizados, inclusive dos cenários de erro.

---

## Sumário

- [Execução rápida (Docker)](#execução-rápida-docker)
- [Tecnologias](#tecnologias)
- [Arquitetura](#arquitetura)
- [Integração com o Juntos Se Faz](#integração-com-o-juntos-se-faz)
- [Fluxo de pagamento e máquina de estados](#fluxo-de-pagamento-e-máquina-de-estados)
- [Endpoints](#endpoints)
- [Swagger UI: consultar e testar a API](#swagger-ui-consultar-e-testar-a-api)
- [Variáveis de ambiente](#variáveis-de-ambiente)
- [Execução local sem Docker](#execução-local-sem-docker)
- [Testes](#testes)
- [Segurança](#segurança)
- [Decisões e limitações conhecidas](#decisões-e-limitações-conhecidas)
- [Uso de inteligência artificial](#uso-de-inteligência-artificial)

---

## Execução rápida (Docker)

Pré-requisitos: **Docker** e **Docker Compose**.

```bash
git clone https://github.com/Lucassilva027/payments-api.git
cd payments-api
cp .env.example .env
# edite o .env e preencha JUNTOS_SE_FAZ_TOKEN com o seu token de staging
docker compose up -d --build
```

O Compose sobe três serviços, nesta ordem:

| Serviço    | O que faz                                                                                     |
|------------|-----------------------------------------------------------------------------------------------|
| `postgres` | PostgreSQL 17, com volume persistente e healthcheck                                          |
| `migrate`  | Aplica as migrations e o seed do catálogo (idempotente) e termina                             |
| `app`      | A API, que só sobe depois do `migrate` concluir com sucesso; tem healthcheck em `/health`     |

Depois que `docker compose ps` mostrar o `app` como `healthy`:

- **Swagger UI:** http://localhost:3333/docs
- **Health check:** http://localhost:3333/health
- **Especificação OpenAPI (JSON):** http://localhost:3333/docs/json

> O token do gateway é obtido criando uma conta em https://www.juntosefaz.com.br/gateway/conta (o token de staging é liberado após a ativação da conta). Sem um token válido, a API funciona normalmente, mas a criação de pagamentos responde `502 GATEWAY_ERROR`, que é exatamente o comportamento esperado quando o gateway recusa as credenciais.

Para parar: `docker compose down` (os dados ficam no volume). Para apagar também o banco: `docker compose down -v`.

---

## Tecnologias

| Camada              | Escolha                                                                 |
|---------------------|-------------------------------------------------------------------------|
| Linguagem / runtime | TypeScript 5.9 (modo estrito) + Node.js 22                              |
| Framework HTTP      | Fastify 5                                                               |
| Validação           | Zod 4 (mensagens em pt-BR) via `fastify-type-provider-zod`              |
| Documentação        | OpenAPI 3 gerado a partir dos schemas Zod: `@fastify/swagger` + `@fastify/swagger-ui` |
| Banco de dados      | PostgreSQL 17 + Prisma ORM 6                                            |
| Testes              | Jest 30 + Supertest                                                     |
| Logs                | Pino (nativo do Fastify), JSON estruturado, com redação de credenciais |
| Segurança HTTP      | `@fastify/helmet`, `@fastify/cors`                                      |
| Infraestrutura      | Dockerfile multi-stage + Docker Compose                                 |

Por que Fastify + Zod: um único schema Zod valida a entrada, tipa o handler e gera a documentação OpenAPI. A documentação não fica dessincronizada do código, porque é o próprio código.

---

## Arquitetura

Organização por módulo de domínio, com camadas bem separadas: **controller → service → gateway / repository**.

```text
src/
├── app.ts                     # monta o app (plugins, Swagger, auth, rotas); recebe dependências por parâmetro
├── server.ts                  # inicia o servidor e faz o encerramento gracioso
├── config/
│   ├── env.ts                 # variáveis de ambiente validadas com Zod (fail fast)
│   └── zod.ts                 # mensagens de validação em pt-BR
├── database/prisma.ts         # Prisma Client
├── modules/
│   ├── payments/
│   │   ├── controllers/       # rotas HTTP + presenter (modelo do banco -> contrato da API)
│   │   ├── services/          # regras de negócio e máquina de estados
│   │   ├── repositories/      # acesso ao banco (Prisma)
│   │   ├── gateways/          # contrato PaymentGateway + adapter do Juntos Se Faz + erros de integração
│   │   ├── schemas/           # schemas Zod (validação + OpenAPI)
│   │   └── tests/             # testes de unidade e de integração do módulo
│   ├── products/              # catálogo (repositório + GET /products)
│   └── health/                # GET /health
└── shared/
    ├── errors/                # AppError e subclasses (404, 409, 422, 401, 403)
    └── http/                  # error handler central, autenticação por API key, schema de erro
prisma/                        # schema, migrations e seed
test/                          # infraestrutura de testes (banco de teste, gateway falso, helpers)
```

| Camada         | Responsabilidade                                                                                          | Não conhece          |
|----------------|-----------------------------------------------------------------------------------------------------------|----------------------|
| **Controller** | Declarar a rota e seus schemas, chamar o service, formatar a resposta                                     | Regras de negócio    |
| **Service**    | Regras: preço pelo catálogo, idempotência, orquestração com o gateway, mapeamento de resultados           | HTTP, Prisma, `fetch` |
| **Repository** | Persistência; toda transição de status passa pela máquina de estados                                     | HTTP, gateway        |
| **Gateway**    | Comunicação com o Juntos Se Faz: formato, timeout, tradução de erros, validação da resposta               | Banco, regras        |

O `PaymentService` depende da **interface** `PaymentGateway`, não do Juntos Se Faz. Trocar de gateway significa escrever outro adapter, e nos testes um gateway falso é injetado sem chamar a rede.

### Modelo de dados

| Tabela                   | Conteúdo                                                                                                       |
|--------------------------|----------------------------------------------------------------------------------------------------------------|
| `products`               | Catálogo. **O preço cobrado sempre vem daqui**, nunca do cliente.                                              |
| `payments`               | Status, método, total em centavos, comprador, chave e hash de idempotência, dados do gateway, motivo de falha. |
| `payment_items`          | Itens com **cópia** do nome e do preço no momento da compra (mudanças no catálogo não alteram pedidos antigos). |
| `payment_status_history` | Uma linha por transição (`from`, `to`, motivo, timestamp): trilha de auditoria.                                |

Valores monetários são inteiros em **centavos** (sem erro de arredondamento). Status, método e tipo de produto são `ENUM`s no Postgres, e `CHECK` constraints garantem valores e quantidades positivos no próprio banco.

---

## Integração com o Juntos Se Faz

**Gateway escolhido:** [Juntos Se Faz](https://www.juntosefaz.com.br/gateway/docs), ambiente de staging (`https://www.juntosefaz.com.br/gateway/api/v1`), autenticação `Authorization: Bearer <token>`.

### O que a documentação do staging diz, e como isso moldou a solução

O staging é um **ambiente simulado e sem persistência**: o resultado da cobrança é escolhido pelo campo `status` na criação, consultas por ID devolvem o ID informado sem buscar registros, e não há webhooks com eventos ou assinatura. Por isso:

| Característica do staging                             | Decisão na API                                                                                       |
|-------------------------------------------------------|------------------------------------------------------------------------------------------------------|
| Resultado simulado via `status` na criação            | Campo opcional `simulatedOutcome` (`approved`, `declined`, `failed`), documentado como "apenas testes" |
| Sem persistência no gateway                           | **O nosso banco é a fonte da verdade** do status; a API não consulta o gateway para saber o status   |
| Valor em decimal (`39.9`)                             | Guardamos centavos; a conversão acontece só dentro do adapter                                        |
| Apenas PIX documentado                                | `paymentMethod` aceita só `pix`; **nenhum dado de cartão é coletado**                                |
| Sem campos de cliente ou itens                        | Comprador e itens ficam no nosso banco; o gateway recebe `reference` (nosso ID), valor, nome e e-mail |
| Sem validação de transições                           | A máquina de estados da API garante a consistência que o gateway não garante                         |
| `POST /payments/:id/refund` disponível                | Endpoint de reembolso na API                                                                         |
| Sem webhooks (eventos, assinatura) nem idempotência   | Webhooks não implementados; **idempotência própria** via header `Idempotency-Key`                     |
| Limite de 120 req/min por IP                          | Tratamento de HTTP 429 com `Retry-After`                                                             |

### Tratamento de falhas de integração

Toda chamada ao gateway tem **timeout** (`GATEWAY_TIMEOUT_MS`, padrão 8 s) e a resposta é **validada com Zod** antes de ser usada.

| Situação no gateway                                   | Resposta da API                     | Status do pagamento                    |
|-------------------------------------------------------|-------------------------------------|----------------------------------------|
| Não respondeu dentro do timeout                       | `504 GATEWAY_TIMEOUT`               | continua `processing` (resultado incerto) |
| Respondeu 2xx com corpo inválido ou fora do contrato  | `502 GATEWAY_INVALID_RESPONSE`      | continua `processing` (resultado incerto) |
| HTTP 429 (rate limit)                                 | `503 GATEWAY_RATE_LIMITED` + `Retry-After` | `failed`                        |
| HTTP 503 ou falha de rede                             | `503 GATEWAY_UNAVAILABLE`           | `failed`                               |
| HTTP 5xx, ou 401/403 (credenciais)                    | `502 GATEWAY_ERROR` (mensagem genérica) | `failed`                           |
| Cobrança recusada (`declined`)                        | **`201`** (não é erro HTTP)         | `failed` + `PAYMENT_DECLINED`          |

Detalhes:

- **Timeout × erro definitivo.** No timeout a cobrança *pode* ter sido criada no gateway, então o pagamento não é marcado como `failed`: fica `processing` com `failure.code = GATEWAY_TIMEOUT`, aguardando conciliação (num gateway real, por webhook ou consulta). Nos erros definitivos o gateway claramente não processou, e o pagamento vai para `failed`.
- **Sem retry automático do POST de criação.** O gateway não aceita chave de idempotência, então reenviar automaticamente poderia gerar **cobrança duplicada**. O cliente decide se tenta de novo, e nossa `Idempotency-Key` torna essa nova tentativa segura.
- Nas falhas, a resposta traz `details.paymentId`, para o cliente consultar o pagamento depois.
- O motivo técnico (por exemplo `invalid_token`) vai **só para o log**. O cliente recebe uma mensagem genérica, e o token **nunca** aparece em respostas nem em logs (há testes que verificam isso).

---

## Fluxo de pagamento e máquina de estados

```mermaid
stateDiagram-v2
    [*] --> pending: pagamento registrado
    pending --> processing: enviado ao gateway
    processing --> paid: gateway aprovou
    processing --> failed: recusado ou falha definitiva
    paid --> refunded: reembolso (admin)
    failed --> [*]
    refunded --> [*]
```

Qualquer transição fora deste diagrama (ex.: `paid → pending`, `failed → paid`) é **rejeitada**. Cada transição é gravada em `payment_status_history` com timestamp, **na mesma transação** que muda o status. O UPDATE é condicional (`WHERE status = <estado de origem>`), então duas operações simultâneas no mesmo pagamento resultam em uma vitória e um `409 PAYMENT_STATUS_CHANGED`.

### Criação de um pagamento (`POST /payments`)

```mermaid
sequenceDiagram
    participant C as Cliente
    participant API as Payments API
    participant DB as PostgreSQL
    participant GW as Juntos Se Faz (staging)

    C->>API: POST /payments (x-api-key, Idempotency-Key opcional)
    API->>API: valida o corpo (Zod)
    API->>DB: Idempotency-Key já usada?
    alt chave já usada com o mesmo corpo
        API-->>C: 200 + pagamento original (Idempotent-Replayed: true)
    end
    API->>DB: busca produtos ativos e calcula o total
    API->>DB: cria pagamento "pending" + itens + histórico
    API->>DB: pending -> processing
    API->>GW: POST /payments (valor decimal, reference = ID do pagamento)
    alt aprovado
        API->>DB: processing -> paid
    else recusado / falhou
        API->>DB: processing -> failed (PAYMENT_DECLINED / PAYMENT_FAILED)
    else pending (PIX aguardando)
        API->>DB: mantém processing
    end
    API-->>C: 201 + pagamento completo
```

### Idempotência

Envie o header `Idempotency-Key` (8 a 255 caracteres ASCII; recomenda-se um UUID por tentativa de compra):

| Situação                                 | Resposta                                                           |
|------------------------------------------|--------------------------------------------------------------------|
| Primeira vez                             | `201` com o pagamento criado                                       |
| Mesma chave e **mesmo corpo**            | `200` com o **mesmo** pagamento e header `Idempotent-Replayed: true`, sem nova cobrança |
| Mesma chave e **corpo diferente**        | `422 IDEMPOTENCY_KEY_REUSED`                                        |
| Requisições simultâneas com a mesma chave | Apenas um pagamento é criado (garantido por `UNIQUE` no banco)    |

O corpo é comparado por um hash SHA-256 com as chaves ordenadas. A chave e o hash nunca aparecem nas respostas.

---

## Endpoints

Todas as rotas, exceto `/health` e `/docs`, exigem o header `x-api-key`.

| Método | Rota                    | Papel    | Descrição                                                                 | Respostas                          |
|--------|-------------------------|----------|---------------------------------------------------------------------------|------------------------------------|
| POST   | `/payments`             | client   | Cria o pagamento e processa no gateway                                    | 201, 200, 400, 401, 422, 502, 503, 504 |
| GET    | `/payments/:id`         | client   | Detalhes, itens, dados do gateway e histórico de estados                  | 200, 400, 401, 404                 |
| GET    | `/payments`             | client   | Histórico com filtros e paginação                                        | 200, 400, 401                      |
| POST   | `/payments/:id/refund`  | **admin** | Reembolsa um pagamento `paid`                                            | 200, 400, 401, 403, 404, 409, 422, 502, 503, 504 |
| GET    | `/products`             | client   | Catálogo de produtos ativos (para obter os `productId`)                   | 200, 401                           |
| GET    | `/health`               | público  | Status da API e do banco                                                  | 200, 503                           |

**Filtros de `GET /payments`** (todos opcionais e combináveis): `status`, `buyerEmail` (sem diferenciar maiúsculas), `createdFrom` e `createdTo` (`YYYY-MM-DD`, que considera o dia inteiro, ou data-hora ISO 8601), `page` (padrão 1) e `pageSize` (padrão 20, máximo 100). A ordem é do mais recente para o mais antigo. A resposta traz `meta: { page, pageSize, total, totalPages }`.

### Exemplo: criar um pagamento

```bash
curl -X POST http://localhost:3333/payments \
  -H "Content-Type: application/json" \
  -H "x-api-key: <API_KEY do .env>" \
  -H "Idempotency-Key: 9b2f6c1e-3d4a-4f5b-8c7d-0e1f2a3b4c5d" \
  -d '{
    "buyer": { "name": "Maria Silva", "email": "maria.silva@example.com" },
    "items": [
      { "productId": "6f1c2a10-0002-4a5e-9c1a-000000000002", "quantity": 1 },
      { "productId": "6f1c2a10-0005-4a5e-9c1a-000000000005", "quantity": 2 }
    ],
    "paymentMethod": "pix",
    "simulatedOutcome": "approved"
  }'
```

Resposta `201 Created` (resumida):

```json
{
  "id": "3f8e2b1a-7c4d-4e5f-9a6b-1c2d3e4f5a6b",
  "status": "paid",
  "paymentMethod": "pix",
  "amountInCents": 9970,
  "currency": "BRL",
  "buyer": { "name": "Maria Silva", "email": "maria.silva@example.com" },
  "items": [
    { "productId": "6f1c2a10-0002-4a5e-9c1a-000000000002", "productName": "E-book: SQL Essencial", "unitPriceInCents": 3990, "quantity": 1, "subtotalInCents": 3990 },
    { "productId": "6f1c2a10-0005-4a5e-9c1a-000000000005", "productName": "Template: Planner Financeiro para Notion", "unitPriceInCents": 2990, "quantity": 2, "subtotalInCents": 5980 }
  ],
  "gateway": { "provider": "juntos-se-faz", "transactionId": "payments_…", "status": "approved", "pixCode": "SIMULATED_PIX_NOT_PAYABLE_…" },
  "failure": null,
  "statusHistory": [
    { "from": null, "to": "pending", "reason": "Pagamento registrado", "at": "…" },
    { "from": "pending", "to": "processing", "reason": "Enviado ao gateway juntos-se-faz", "at": "…" },
    { "from": "processing", "to": "paid", "reason": "Aprovado pelo gateway", "at": "…" }
  ],
  "createdAt": "…",
  "updatedAt": "…"
}
```

O cliente **não envia preço**: o total (`9970` = R$ 99,70) é calculado pelo servidor a partir do catálogo. Qualquer campo não previsto no corpo é rejeitado com 400.

### Formato de erro

Todas as respostas de erro seguem o mesmo formato:

```json
{
  "code": "VALIDATION_ERROR",
  "message": "Dados de entrada inválidos.",
  "details": {
    "location": "body",
    "issues": [{ "field": "items.0.quantity", "message": "Pequeno demais: esperava que o número fosse >= 1" }]
  }
}
```

| HTTP | `code`                                                                 | Quando                                                      |
|------|------------------------------------------------------------------------|-------------------------------------------------------------|
| 400  | `VALIDATION_ERROR`, `INVALID_JSON`                                     | Corpo, parâmetros, query ou headers inválidos               |
| 401  | `UNAUTHORIZED`                                                         | API key ausente ou inválida                                 |
| 403  | `FORBIDDEN`                                                            | API key sem permissão (reembolso com a chave de client)     |
| 404  | `NOT_FOUND`, `ROUTE_NOT_FOUND`                                         | Pagamento ou rota inexistente                               |
| 409  | `PAYMENT_STATUS_CHANGED`                                               | Status alterado por outra operação simultânea              |
| 422  | `PRODUCT_NOT_AVAILABLE`, `IDEMPOTENCY_KEY_REUSED`, `PAYMENT_NOT_REFUNDABLE` | Regra de negócio violada                               |
| 502  | `GATEWAY_ERROR`, `GATEWAY_INVALID_RESPONSE`                            | Gateway respondeu com erro ou resposta inválida             |
| 503  | `GATEWAY_UNAVAILABLE`, `GATEWAY_RATE_LIMITED`                          | Gateway fora do ar ou limitando requisições                 |
| 504  | `GATEWAY_TIMEOUT`                                                      | Gateway não respondeu a tempo                               |
| 500  | `INTERNAL_ERROR`                                                       | Erro inesperado (detalhes apenas no log)                    |

---

## Swagger UI: consultar e testar a API

1. Suba a API (Docker ou local) e abra **http://localhost:3333/docs**.
2. Clique em **Authorize** e informe a `API_KEY` do seu `.env` (ou a `ADMIN_API_KEY` para testar reembolso). A chave persiste ao recarregar a página.
3. Em **GET /products**, clique em *Try it out → Execute* para ver os IDs do catálogo.
4. Em **POST /payments**, o corpo de exemplo já vem preenchido com IDs válidos do seed. Varie `simulatedOutcome` (`approved`, `declined`, `failed` ou remova o campo) para ver cada resultado.
5. Use o `id` retornado em **GET /payments/{id}** para ver o histórico de estados e, com a chave de admin, em **POST /payments/{id}/refund**.

Todos os endpoints estão documentados com schemas, exemplos de requisição e resposta e todos os códigos de status possíveis. A especificação completa fica em `/docs/json`.

### Catálogo inicial (seed)

| ID                                       | Produto                                   | Preço     |
|------------------------------------------|-------------------------------------------|-----------|
| `6f1c2a10-0001-4a5e-9c1a-000000000001`   | E-book: TypeScript na Prática             | R$ 49,90  |
| `6f1c2a10-0002-4a5e-9c1a-000000000002`   | E-book: SQL Essencial                     | R$ 39,90  |
| `6f1c2a10-0003-4a5e-9c1a-000000000003`   | Curso: APIs REST com Node.js              | R$ 197,00 |
| `6f1c2a10-0004-4a5e-9c1a-000000000004`   | Curso: Docker para Desenvolvedores        | R$ 149,00 |
| `6f1c2a10-0005-4a5e-9c1a-000000000005`   | Template: Planner Financeiro para Notion  | R$ 29,90  |
| `6f1c2a10-0006-4a5e-9c1a-000000000006`   | Template: Currículo para Devs             | R$ 19,90  |

---

## Variáveis de ambiente

Copie `.env.example` para `.env`. O `.env` está no `.gitignore` e **nunca** deve ser versionado. Todas as variáveis são validadas na inicialização: se alguma obrigatória faltar ou for inválida, a API não sobe e informa **o nome** da variável (nunca o valor).

| Variável                 | Obrigatória | Padrão                                          | Descrição                                                       |
|--------------------------|-------------|-------------------------------------------------|-----------------------------------------------------------------|
| `NODE_ENV`               | não         | `development`                                   | `development`, `test` ou `production`                           |
| `HOST` / `PORT`          | não         | `0.0.0.0` / `3333`                              | Endereço e porta da API                                         |
| `LOG_LEVEL`              | não         | `info`                                          | Nível de log do Pino                                            |
| `DATABASE_URL`           | **sim**     | —                                               | URL do Postgres (no Docker é definida pelo Compose)             |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | não | `payments`                     | Credenciais do Postgres do Compose                              |
| `POSTGRES_HOST_PORT`     | não         | `5432`                                          | Porta do Postgres publicada **apenas em 127.0.0.1**             |
| `APP_HOST_PORT`          | não         | `3333`                                          | Porta da API publicada pelo Compose                             |
| `API_KEY`                | **sim**     | —                                               | Chave do papel `client` (mín. 32 caracteres)                    |
| `ADMIN_API_KEY`          | **sim**     | —                                               | Chave do papel `admin`, diferente da `API_KEY`                  |
| `JUNTOS_SE_FAZ_BASE_URL` | não         | `https://www.juntosefaz.com.br/gateway/api/v1`  | URL do gateway (staging)                                        |
| `JUNTOS_SE_FAZ_TOKEN`    | **sim**     | —                                               | Token Bearer de staging do Juntos Se Faz                        |
| `GATEWAY_TIMEOUT_MS`     | não         | `8000`                                          | Timeout das chamadas ao gateway (máx. 60000)                    |
| `TEST_DATABASE_URL`      | não         | `postgresql://payments:payments@localhost:5432/payments_test` | Banco dos testes de integração (nome deve terminar em `_test`) |

Para gerar chaves aleatórias:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

## Execução local sem Docker

Pré-requisitos: **Node.js 22+** e um PostgreSQL acessível (o mais simples é subir só o banco do Compose).

```bash
cp .env.example .env          # ajuste JUNTOS_SE_FAZ_TOKEN e as API keys
npm ci
docker compose up -d postgres # ou aponte DATABASE_URL para outro Postgres
npm run prisma:deploy         # aplica as migrations
npm run db:seed               # cadastra o catálogo
npm run dev                   # http://localhost:3333/docs (recarrega ao salvar)
```

| Script                     | Descrição                                     |
|----------------------------|-----------------------------------------------|
| `npm run dev`              | Servidor em modo desenvolvimento (watch)      |
| `npm run build` / `npm start` | Compila para `dist/` e executa             |
| `npm run typecheck`        | Checagem de tipos sem gerar arquivos          |
| `npm run prisma:migrate`   | Cria uma nova migration (desenvolvimento)     |
| `npm run prisma:deploy`    | Aplica as migrations pendentes                |
| `npm run db:seed`          | Cadastra ou atualiza o catálogo (idempotente) |

> Se a API e o Compose rodarem ao mesmo tempo, a porta 3333 entra em conflito: pare o serviço `app` (`docker compose stop app`) ou mude `PORT` no `.env`.

---

## Testes

```bash
docker compose up -d postgres   # os testes de integração precisam do Postgres
npm test                        # unidade + integração
npm run test:unit               # só unidade (sem banco, segundos)
npm run test:integration        # só integração
npm run test:coverage           # com relatório de cobertura em coverage/
```

**165 testes**, com cerca de **96% de cobertura de linhas**:

| Suíte                              | Tipo       | Cobre                                                                                         |
|------------------------------------|------------|-----------------------------------------------------------------------------------------------|
| `payment-state-machine.test.ts`    | unidade    | As 25 combinações de estados (4 válidas, 21 bloqueadas)                                       |
| `payment.service.test.ts`          | unidade    | Regras de negócio com repositórios e gateway mockados: preço pelo catálogo, mapeamento dos resultados, timeout × erro definitivo, idempotência (inclusive corrida), reembolso |
| `juntos-se-faz.gateway.test.ts`    | unidade    | Adapter com `fetch` simulado: timeout real via `AbortSignal`, 429, 5xx, 401, erro de rede, JSON inválido, resposta fora do contrato, token nunca em logs |
| `payments.routes.int.test.ts`      | integração | Todos os endpoints via Supertest, com Postgres real e gateway falso: dados inválidos, falha do gateway, pagamento recusado, recurso não encontrado, idempotência e reembolsos concorrentes |
| `api-key-auth.*.test.ts`           | ambos      | Autenticação (401), autorização por papel (403), rotas públicas, documentação da segurança    |
| `health.routes.test.ts`            | unidade    | Health check com banco disponível e indisponível                                             |

Garantias da infraestrutura de testes:

- **O gateway real nunca é chamado.** Os testes de integração injetam um `FakeGateway` no app, e o token configurado nos testes é falso.
- **Banco isolado.** Os testes usam `TEST_DATABASE_URL` (padrão `payments_test`, criado e migrado automaticamente), nunca o `DATABASE_URL` de desenvolvimento. Os testes **se recusam a rodar** em um banco cujo nome não termine em `_test`.
- Os arquivos rodam em série (`maxWorkers: 1`), porque cada teste limpa o banco compartilhado.

**Integração contínua:** a cada push e pull request na `main`, o GitHub Actions ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) roda typecheck, a suíte completa contra um Postgres 17 de serviço, o build e o build da imagem Docker de produção.

---

## Segurança

- **Autenticação por API key** (header `x-api-key`), com dois papéis: `client` (criar, consultar, listar) e `admin` (também reembolsar). As chaves são comparadas por hash em **tempo constante** (`timingSafeEqual`). A autenticação roda antes da leitura do corpo: sem chave, a resposta é 401 sem revelar o formato esperado.
- **O preço vem do servidor.** O cliente envia apenas `productId` e `quantity`; corpos com campos extras são rejeitados.
- **Credenciais apenas em variáveis de ambiente.** O token do gateway só existe no header `Authorization` da chamada ao gateway. Os logs mascaram `authorization`, `x-api-key` e `cookie`, e erros do gateway chegam ao cliente com mensagem genérica.
- **Dados pessoais mínimos:** do comprador, apenas nome e e-mail (o gateway não exige mais que isso; sem CPF nem dados de cartão).
- **Cabeçalhos de segurança** via helmet, CORS fechado, limite de 64 KB no corpo.
- **Container:** a imagem final roda como usuário sem privilégios (`node`), sem CLI do Prisma, TypeScript ou dependências de desenvolvimento. O Postgres é publicado apenas em `127.0.0.1`.
- **Integridade no banco:** `CHECK` constraints, `ENUM`s, `UNIQUE` na chave de idempotência e chaves estrangeiras.

---

## Decisões e limitações conhecidas

- **Webhooks não implementados.** O staging do Juntos Se Faz não documenta eventos, payload nem assinatura de webhooks; implementar um receptor exigiria inventar o contrato. Em produção, com um gateway real, seriam a forma de conciliar pagamentos que ficaram `processing`.
- **Pagamentos em `processing` não são conciliados automaticamente.** Com um gateway real, isso seria feito por webhook ou por um job de consulta; o staging não persiste dados, então uma consulta não traria informação real.
- **A API key identifica o sistema integrador (a loja), não o comprador.** Um cliente autenticado vê todos os pagamentos. Login de comprador e escopo por usuário ficaram fora do MVP.
- **`npm audit`:** aponta vulnerabilidades em dependências do **CLI do Prisma 6** (`effect`, `deepmerge-ts`), usadas para carregar configuração. Elas não são acionáveis por requisições HTTP e **não estão na imagem de produção** (o CLI roda apenas no serviço `migrate`). A correção exige migrar para o Prisma 7, uma mudança grande que ficou fora do prazo.
- **Versões:** TypeScript 5.9 (o `ts-jest` ainda não suporta o TypeScript 7) e Prisma 6 (o Prisma 7 exige driver adapters e o 8 está em release candidate).

---

## Uso de inteligência artificial

**Ferramenta utilizada:** [Claude Code](https://claude.com/claude-code) (modelo Claude Opus 5.5, da Anthropic), um assistente de programação que roda no terminal e no editor, lê o projeto e executa comandos.

**Etapas em que foi empregada e finalidade:**

| Etapa | Uso da IA |
|-------|-----------|
| Análise do desafio | Leitura da documentação do Juntos Se Faz e identificação de que o staging é simulado e sem persistência, o que mudou o plano (idempotência própria no lugar de webhooks, banco como fonte da verdade, apenas PIX). |
| Planejamento | Proposta das etapas de implementação, da modelagem de dados e das decisões de status HTTP, discutidas e aprovadas antes de qualquer código. |
| Implementação | Geração do código de todas as camadas (setup, Docker, modelagem, adapter do gateway, máquina de estados, service, rotas, autenticação) em etapas pequenas. |
| Testes | Escrita dos testes de unidade e de integração e da infraestrutura de testes (banco isolado, gateway falso). |
| Depuração | Investigação de problemas encontrados no caminho, por exemplo: pacote só-ESM quebrando o Jest, `DOMException` de timeout não reconhecido entre contextos, imagem Docker com dependências desnecessárias, testes de integração interferindo entre si quando executados em paralelo. |
| Documentação | Redação deste README e das descrições do Swagger. |

**Como o código foi revisado, validado e testado:**

- O desenvolvimento seguiu etapas incrementais. Ao fim de cada etapa, a IA apresentou os arquivos, as decisões técnicas e as mensagens de commit propostas, e **cada commit só foi feito após a minha aprovação explícita**, por isso o histórico tem commits pequenos e coerentes.
- Validação automatizada em cada etapa: checagem de tipos (`tsc` em modo estrito), a suíte de testes (165 testes, incluindo todos os cenários de erro exigidos) e a verificação de que **cada commit compila isoladamente**.
- Validação manual: roteiros de requisições contra o banco real, subida completa via `docker compose` a partir de um banco vazio, e chamadas reais ao staging do Juntos Se Faz para confirmar o formato das respostas de erro e que o token não vaza em logs.
- Os testes revelaram problemas reais que foram corrigidos antes de cada commit (detalhados no histórico do Git e na tabela acima).

Compreendo o código entregue e as decisões tomadas, e estou preparado para explicá-las em uma entrevista.
