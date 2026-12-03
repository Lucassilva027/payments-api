# Payments API — Loja de produtos digitais

[![CI](https://github.com/Lucassilva027/payments-api/actions/workflows/ci.yml/badge.svg)](https://github.com/Lucassilva027/payments-api/actions/workflows/ci.yml)

API back-end para **criar, consultar, sincronizar e reembolsar pagamentos PIX** de uma loja de produtos digitais (e-books, cursos e templates), integrada ao gateway **[Pagsmile](https://docs.pagsmile.com)** em ambiente **sandbox**.

Desenvolvida como solução do desafio técnico para a vaga de Desenvolvedor Back-end Júnior. O objetivo é demonstrar uma API simples, funcional, segura e bem documentada, com:

- integração isolada e resiliente com um gateway de pagamentos externo real (sandbox);
- consistência dos dados (máquina de estados, histórico de transições, idempotência, conciliação com o gateway);
- validação de entrada, tratamento centralizado de erros e códigos HTTP adequados;
- testes automatizados, inclusive dos cenários de erro.

## Avaliação rápida (5 minutos)

**API hospedada:** Swagger em https://payments-api-fzme.onrender.com/docs (health: [`/health`](https://payments-api-fzme.onrender.com/health), OpenAPI: [`/docs/json`](https://payments-api-fzme.onrender.com/docs/json)). Plano gratuito do Render: se estiver ociosa, a **primeira requisição leva cerca de 1 minuto**. A API key de avaliação foi enviada junto com a entrega (não fica no repositório).

**Ou localmente**, sem cadastro em nada: `cp .env.example .env && docker compose up -d --build` e abra http://localhost:3333/docs (a `API_KEY` está no `.env`).

**Roteiro no Swagger** (clique em **Authorize** e informe a API key):

| # | Ação | Resultado esperado |
|---|------|--------------------|
| 1 | `POST /payments` com o exemplo pré-preenchido | **201**: pagamento `processing` com cobrança PIX real criada no sandbox da Pagsmile (`gateway.transactionId`, `pixCode`) e total calculado pelo servidor |
| 2 | `GET /payments/{id}` com o `id` da resposta | Detalhes, itens e histórico `pending → processing` |
| 3 | `POST /payments/{id}/sync` | Consulta real à Pagsmile; continua `processing` (o PIX do sandbox não é pago) |
| 4 | Repetir o passo 1 com o header `idempotency-key` preenchido (ex.: `teste-123`), duas vezes | 201 e depois **200** com o mesmo pagamento e `Idempotent-Replayed: true` |
| 5 | `POST /payments` com `"document": "11032341883"` ou com `"amountInCents": 1` no corpo | **400** apontando o campo (CPF inválido / campo não permitido) |
| 6 | `POST /payments/{id}/refund` | **403** com a API key de cliente; reembolso exige a chave de administrador |
| 7 | `GET /payments?status=processing&pageSize=5` | Histórico filtrado e paginado |
| 8 | **Local:** `npm run webhook:simulate -- <id>` e depois `npm run webhook:simulate -- <id> REFUNDED` | Webhook assinado como a Pagsmile assina: `processing → paid → refunded`; repetir o comando dá `outcome: "duplicate"` ([detalhes](#webhooks-notificações-da-pagsmile)) |

O PIX do sandbox não pode ser pago, por isso o passo 8 simula a notificação de pagamento. As falhas do gateway (timeout, 429, 5xx) não são reproduzíveis no sandbox e estão cobertas pelos [testes automatizados](#testes) (CI verde no badge acima).

> As credenciais da Pagsmile no `.env.example` e no `render.yaml` são as **públicas de sandbox** publicadas na [documentação da Pagsmile](https://docs.pagsmile.com/payin/submit-a-payin/brazil/pix) e não movimentam dinheiro; nenhum segredo real é versionado (ver [Variáveis de ambiente](#variáveis-de-ambiente)).

---

## Sumário

- [Avaliação rápida (5 minutos)](#avaliação-rápida-5-minutos)
- [Execução rápida (Docker)](#execução-rápida-docker)
- [Tecnologias](#tecnologias)
- [Arquitetura](#arquitetura)
- [Integração com a Pagsmile](#integração-com-a-pagsmile)
- [Fluxo de pagamento e máquina de estados](#fluxo-de-pagamento-e-máquina-de-estados)
- [Endpoints](#endpoints)
- [Swagger UI: consultar e testar a API](#swagger-ui-consultar-e-testar-a-api)
- [Variáveis de ambiente](#variáveis-de-ambiente)
- [Execução local sem Docker](#execução-local-sem-docker)
- [Deploy (Render)](#deploy-render)
- [Testes](#testes)
- [Segurança](#segurança)
- [Decisões e limitações conhecidas](#decisões-e-limitações-conhecidas)
- [Uso de inteligência artificial](#uso-de-inteligência-artificial)

---

## Execução rápida (Docker)

Pré-requisitos: **Docker** e **Docker Compose**. Nenhum cadastro em gateway é necessário: o `.env.example` já vem com as credenciais públicas de sandbox publicadas pela Pagsmile.

```bash
git clone https://github.com/Lucassilva027/payments-api.git
cd payments-api
cp .env.example .env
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

Para parar: `docker compose down` (os dados ficam no volume). Para apagar também o banco: `docker compose down -v`.

> Se a porta 3333 ou 5432 já estiver em uso na sua máquina, defina `APP_HOST_PORT` e/ou `POSTGRES_HOST_PORT` no `.env` (ex.: `APP_HOST_PORT=3340`).

---

## Tecnologias

| Camada              | Escolha                                                                 |
|---------------------|-------------------------------------------------------------------------|
| Linguagem / runtime | TypeScript 5.9 (modo estrito) + Node.js 22                              |
| Framework HTTP      | Fastify 5                                                               |
| Validação           | Zod 4 (mensagens em pt-BR) via `fastify-type-provider-zod`              |
| Documentação        | OpenAPI 3 gerado a partir dos schemas Zod: `@fastify/swagger` + `@fastify/swagger-ui` |
| Banco de dados      | PostgreSQL 17 + Prisma ORM 6                                            |
| HTTP para o gateway | `fetch` nativo do Node.js, com `AbortSignal.timeout`                    |
| Testes              | Jest 30 + Supertest                                                     |
| Logs                | Pino (nativo do Fastify), JSON estruturado, com redação de credenciais |
| Segurança HTTP      | `@fastify/helmet`, `@fastify/cors`                                      |
| Infraestrutura      | Dockerfile multi-stage + Docker Compose + GitHub Actions (CI)           |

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
│   │   ├── gateways/          # contrato PaymentGateway, adapter da Pagsmile,
│   │   │                      # cliente HTTP do gateway e erros de integração
│   │   ├── schemas/           # schemas Zod (validação + OpenAPI)
│   │   └── tests/             # testes de unidade e de integração do módulo
│   ├── products/              # catálogo (repositório + GET /products)
│   └── health/                # GET /health
└── shared/
    ├── errors/                # AppError e subclasses (401, 403, 404, 409, 422)
    ├── http/                  # error handler central, autenticação por API key, schema de erro
    └── validation/            # validação e máscara de CPF
prisma/                        # schema, migrations e seed
test/                          # infraestrutura de testes (banco de teste, gateway falso, helpers)
```

| Camada         | Responsabilidade                                                                                          | Não conhece          |
|----------------|-----------------------------------------------------------------------------------------------------------|----------------------|
| **Controller** | Declarar a rota e seus schemas, chamar o service, formatar a resposta                                     | Regras de negócio    |
| **Service**    | Regras: preço pelo catálogo, idempotência, orquestração com o gateway, conciliação, mapeamento de resultados | HTTP, Prisma, `fetch` |
| **Repository** | Persistência; toda transição de status passa pela máquina de estados                                     | HTTP, gateway        |
| **Gateway**    | Comunicação com o gateway: formato, autenticação, timeout, tradução de erros, validação da resposta       | Banco, regras        |

O `PaymentService` depende da **interface** `PaymentGateway`, não da Pagsmile diretamente. O `PagsmileGateway` implementa essa interface; o transporte HTTP (timeout, erros de rede, 429, 5xx, JSON inválido) fica num `GatewayHttpClient` separado, e o adapter só cuida do que é específico da Pagsmile. Trocar de gateway significaria escrever outro adapter, sem mexer nas regras de negócio. Nos testes, um gateway falso é injetado sem chamar a rede.

### Modelo de dados

| Tabela                   | Conteúdo                                                                                                       |
|--------------------------|----------------------------------------------------------------------------------------------------------------|
| `products`               | Catálogo. **O preço cobrado sempre vem daqui**, nunca do cliente.                                              |
| `payments`               | Status, método, total em centavos, comprador (nome, e-mail, CPF), chave e hash de idempotência, gateway que processou, dados do gateway, motivo de falha. |
| `payment_items`          | Itens com **cópia** do nome e do preço no momento da compra (mudanças no catálogo não alteram pedidos antigos). |
| `payment_status_history` | Uma linha por transição (`from`, `to`, motivo, timestamp): trilha de auditoria.                                |
| `webhook_events`         | Notificações recebidas do gateway (`UNIQUE` em provedor + `trade_no:status`): idempotência e auditoria dos webhooks. |

Valores monetários são inteiros em **centavos** (sem erro de arredondamento). Status, método e tipo de produto são `ENUM`s no Postgres, e `CHECK` constraints garantem valores e quantidades positivos no próprio banco.

---

## Integração com a Pagsmile

**Gateway escolhido:** [Pagsmile](https://docs.pagsmile.com/payin/submit-a-payin/brazil/pix), payin **PIX Brasil**, ambiente **sandbox** (`https://gateway-test.pagsmile.com`), autenticação `Authorization: Basic base64(app_id:security_key)`.

### Por que Pagsmile

O desafio permite escolher entre Juntos Se Faz e Pagsmile. O desenvolvimento começou pelo Juntos Se Faz, mas a ativação do token de staging exigia um **pagamento via PIX**, condição que não aparece na documentação do gateway. A integração foi então feita com a **Pagsmile**, cujo sandbox:

- tem **credenciais públicas de teste** publicadas na própria documentação, sem cadastro nem pagamento;
- é um sandbox **com estado**: cobranças criadas podem ser consultadas, e o gateway valida o status (por exemplo, recusa reembolsar um PIX não pago);
- foi validado com chamadas reais durante o desenvolvimento (criação, consulta, credencial inválida, CPF recusado, pedido duplicado e reembolso indevido).

Graças à interface `PaymentGateway`, a troca não mexeu em regras de negócio, rotas nem na máquina de estados: só o adapter mudou (o histórico do Git mostra essa evolução).

### Particularidades da Pagsmile tratadas no adapter

| Característica                                                     | Tratamento                                                                                  |
|--------------------------------------------------------------------|---------------------------------------------------------------------------------------------|
| Erros de negócio chegam com **HTTP 200** e `code` ≠ `"10000"`      | O resultado é decidido pelo campo `code`, não pelo status HTTP                              |
| CPF do pagador obrigatório                                         | Campo `buyer.document`, validado pelos dígitos verificadores antes de chamar o gateway       |
| Valor como texto decimal (`"39.90"`)                               | Guardamos centavos; a conversão acontece só dentro do adapter                               |
| CPF recusado pelo banco chega como erro (`90001`) **com** `trade_no` e `trade_status: REFUSED` | Tratado como **recusa de negócio** (201, `failed`, `PAYMENT_DECLINED`), não como falha técnica |
| Credencial inválida chega como `sub_code: invalid-signature`       | `502 GATEWAY_ERROR` genérico ao cliente; o motivo vai só para o log                         |
| `out_trade_no` repetido é recusado (`duplicate-out_trade_no`)       | Usamos o ID do pagamento como `out_trade_no`: o próprio gateway impede cobrar o mesmo pedido duas vezes |
| Exige um `buyer_id` do lojista                                     | Derivado de um hash SHA-256 do e-mail (estável, sem expor o e-mail)                         |
| PIX nasce `PROCESSING` (aguardando pagamento)                      | Pagamento fica `processing`; o status é atualizado com `POST /payments/{id}/sync`            |
| Vocabulário próprio de status (`SUCCESS`, `REFUSED`, `EXPIRED`…)   | Normalizado no adapter (tabela abaixo); o status original fica gravado em `gateway.status`  |
| Reembolso assíncrono (`REFUND_PROCESSING`)                         | Ver [limitações](#decisões-e-limitações-conhecidas)                                         |

| Status Pagsmile                                         | Status normalizado | Efeito no pagamento        |
|---------------------------------------------------------|--------------------|----------------------------|
| `INITIAL`, `PROCESSING`, `RISK_CONTROLLING`              | `pending`          | continua `processing`      |
| `SUCCESS`                                               | `approved`         | `processing → paid`        |
| `REFUSED`, `REFUSE_FAILED`                              | `declined`         | `processing → failed`      |
| `CANCEL`, `EXPIRED`                                     | `failed`           | `processing → failed`      |
| `REFUNDED`                                              | `refunded`         | —                          |
| `REFUND_VERIFYING`, `REFUND_PROCESSING`, `REFUND_REVOKE`, `REFUND_REFUSED` | `approved` | (reembolso em andamento ou negado: continua pago) |

### Tratamento de falhas de integração

Toda chamada ao gateway tem **timeout** (`GATEWAY_TIMEOUT_MS`, padrão 8 s) e a resposta é **validada com Zod** antes de ser usada.

| Situação no gateway                                   | Resposta da API                     | Status do pagamento                    |
|-------------------------------------------------------|-------------------------------------|----------------------------------------|
| Não respondeu dentro do timeout                       | `504 GATEWAY_TIMEOUT`               | continua `processing` (resultado incerto; conciliável com `sync`) |
| Respondeu com corpo inválido ou fora do contrato      | `502 GATEWAY_INVALID_RESPONSE`      | continua `processing` (resultado incerto) |
| HTTP 429 (rate limit)                                 | `503 GATEWAY_RATE_LIMITED` + `Retry-After` | `failed`                        |
| HTTP 503 ou falha de rede                             | `503 GATEWAY_UNAVAILABLE`           | `failed`                               |
| HTTP 5xx, credencial inválida ou operação recusada    | `502 GATEWAY_ERROR` (mensagem genérica) | `failed`                           |
| Cobrança recusada (ex.: CPF recusado pelo banco)      | **`201`** (não é erro HTTP)         | `failed` + `PAYMENT_DECLINED`          |

Detalhes:

- **Timeout × erro definitivo.** No timeout a cobrança *pode* ter sido criada no gateway, então o pagamento não é marcado como `failed`: fica `processing` com `failure.code = GATEWAY_TIMEOUT`. Depois, `POST /payments/{id}/sync` consulta a Pagsmile **pela referência** (`out_trade_no`): se a cobrança existe, aplica o status real; se não existe, marca `failed` (`GATEWAY_CHARGE_NOT_FOUND`).
- **Sem retry automático do POST de criação.** Reenviar automaticamente poderia gerar cobrança duplicada em gateways sem idempotência. O cliente decide se tenta de novo, e a `Idempotency-Key` da API torna essa nova tentativa segura.
- Nas falhas, a resposta traz `details.paymentId`, para o cliente consultar ou sincronizar o pagamento depois.

### Webhooks (notificações da Pagsmile)

Quando o status de uma cobrança muda, a Pagsmile envia um `POST` para a `notify_url` (`PAGSMILE_NOTIFY_URL`). A API recebe em **`POST /webhooks/pagsmile`**:

| Etapa | Comportamento |
|-------|---------------|
| Autenticação | Sem API key: o header `Pagsmile-Signature: t=<unix>,v2=<hex>` precisa ser o **HMAC-SHA256 do corpo bruto** com `PAGSMILE_WEBHOOK_SECRET`, comparado em tempo constante. Assinatura ausente, inválida ou com mais de **5 minutos** (proteção contra replay) → `401 INVALID_SIGNATURE`. A assinatura é conferida antes de qualquer validação do corpo. |
| Origem | O `app_id` precisa ser o desta loja (`422 WEBHOOK_APP_MISMATCH`), e o `trade_no` precisa ser a cobrança gravada no pagamento. |
| Aplicação | `processing` → `paid` ou `failed` (mesma regra do `sync`); `paid` + `REFUNDED` → `refunded` (reembolso confirmado). Qualquer outra combinação (pagamento inexistente, estado final, notificação fora de ordem, status desconhecido) é registrada e ignorada. |
| Idempotência | Cada evento (`trade_no:trade_status`) é gravado em `webhook_events` com `UNIQUE`; o reenvio do mesmo evento responde `outcome: "duplicate"` sem reaplicar nada. Entregas simultâneas também aplicam a mudança uma única vez (transições condicionais no banco). |
| Resposta | `200 { "result": "success", "outcome": "applied" \| "ignored" \| "duplicate" }`, o formato que a Pagsmile espera para parar de reenviar. |

**Testar localmente:** `npm run webhook:simulate -- <paymentId> [STATUS] [--url <api>]` monta a mesma notificação que a Pagsmile enviaria, assina com o `PAGSMILE_WEBHOOK_SECRET` do `.env` e envia (padrão `SUCCESS`; use `REFUNDED`, `EXPIRED`, `REFUSED`...).

> Depois de um pagamento simulado como pago, o `POST /payments/{id}/refund` responde 502: a Pagsmile real sabe que aquele PIX nunca foi pago e recusa o reembolso. É o comportamento correto. Para demonstrar `paid → refunded`, use o webhook `REFUNDED`.
- O motivo técnico (por exemplo `invalid-signature`) vai **só para o log**. O cliente recebe uma mensagem genérica, e as credenciais **nunca** aparecem em respostas nem em logs (há testes que verificam isso).

---

## Fluxo de pagamento e máquina de estados

```mermaid
stateDiagram-v2
    [*] --> pending: pagamento registrado
    pending --> processing: enviado ao gateway
    processing --> paid: gateway aprovou (na criação, via sync ou webhook)
    processing --> failed: recusado, cancelado, expirado ou falha definitiva
    paid --> refunded: reembolso (admin)
    failed --> [*]
    refunded --> [*]
```

Qualquer transição fora deste diagrama (ex.: `paid → pending`, `failed → paid`) é **rejeitada**. Cada transição é gravada em `payment_status_history` com timestamp, **na mesma transação** que muda o status. O UPDATE é condicional (`WHERE status = <estado de origem>`), então duas operações simultâneas no mesmo pagamento resultam em uma vitória e um `409 PAYMENT_STATUS_CHANGED`.

### Criação e sincronização de um pagamento PIX

```mermaid
sequenceDiagram
    participant C as Cliente
    participant API as Payments API
    participant DB as PostgreSQL
    participant GW as Pagsmile (sandbox)

    C->>API: POST /payments (x-api-key, Idempotency-Key opcional)
    API->>API: valida o corpo e o CPF (Zod)
    API->>DB: Idempotency-Key já usada?
    alt chave já usada com o mesmo corpo
        API-->>C: 200 + pagamento original (Idempotent-Replayed: true)
    end
    API->>DB: busca produtos ativos e calcula o total
    API->>DB: cria pagamento "pending" + itens + histórico
    API->>DB: pending -> processing
    API->>GW: POST /trade/pay (out_trade_no = ID do pagamento, valor "99.70", CPF)
    GW-->>API: trade_no + PROCESSING + código PIX
    API-->>C: 201 + pagamento "processing" com o código PIX copia-e-cola

    Note over C,GW: o comprador paga o PIX
    C->>API: POST /payments/{id}/sync
    API->>GW: POST /trade/query
    alt SUCCESS
        API->>DB: processing -> paid
    else REFUSED / CANCEL / EXPIRED
        API->>DB: processing -> failed
    else ainda PROCESSING
        API->>DB: mantém processing
    end
    API-->>C: 200 + pagamento atualizado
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

| Método | Rota                    | Papel     | Descrição                                                                | Respostas                          |
|--------|-------------------------|-----------|--------------------------------------------------------------------------|------------------------------------|
| POST   | `/payments`             | client    | Cria o pagamento e a cobrança PIX no gateway                             | 201, 200, 400, 401, 422, 502, 503, 504 |
| GET    | `/payments/:id`         | client    | Detalhes, itens, dados do gateway e histórico de estados                 | 200, 400, 401, 404                 |
| GET    | `/payments`             | client    | Histórico com filtros e paginação                                       | 200, 400, 401                      |
| POST   | `/payments/:id/sync`    | client    | Consulta o gateway e atualiza um pagamento `processing` (conciliação)    | 200, 400, 401, 404, 409, 502, 503, 504 |
| POST   | `/payments/:id/refund`  | **admin** | Reembolsa um pagamento `paid`                                            | 200, 400, 401, 403, 404, 409, 422, 502, 503, 504 |
| GET    | `/products`             | client    | Catálogo de produtos ativos (para obter os `productId`)                  | 200, 401                           |
| POST   | `/webhooks/pagsmile`    | assinatura HMAC | Recebe notificações de status da Pagsmile ([detalhes](#webhooks-notificações-da-pagsmile)) | 200, 400, 401, 422, 503 |
| GET    | `/health`               | público   | Status da API e do banco                                                 | 200, 503                           |

**Filtros de `GET /payments`** (todos opcionais e combináveis): `status`, `buyerEmail` (sem diferenciar maiúsculas), `createdFrom` e `createdTo` (`YYYY-MM-DD`, que considera o dia inteiro, ou data-hora ISO 8601), `page` (padrão 1) e `pageSize` (padrão 20, máximo 100). A ordem é do mais recente para o mais antigo. A resposta traz `meta: { page, pageSize, total, totalPages }`.

### Exemplo: criar um pagamento

```bash
curl -X POST http://localhost:3333/payments \
  -H "Content-Type: application/json" \
  -H "x-api-key: <API_KEY do .env>" \
  -H "Idempotency-Key: 9b2f6c1e-3d4a-4f5b-8c7d-0e1f2a3b4c5d" \
  -d '{
    "buyer": { "name": "Maria Silva", "email": "maria.silva@example.com", "document": "110.323.418-82" },
    "items": [
      { "productId": "6f1c2a10-0002-4a5e-9c1a-000000000002", "quantity": 1 },
      { "productId": "6f1c2a10-0005-4a5e-9c1a-000000000005", "quantity": 2 }
    ],
    "paymentMethod": "pix"
  }'
```

`110.323.418-82` é o CPF de teste publicado pela Pagsmile para o sandbox.

Resposta `201 Created` (obtida do sandbox real, resumida):

```json
{
  "id": "4ae5a1f0-6c86-4468-8518-5acb3e80cee0",
  "status": "processing",
  "paymentMethod": "pix",
  "amountInCents": 9970,
  "currency": "BRL",
  "buyer": { "name": "Maria Silva", "email": "maria.silva@example.com", "document": "***.323.418-**" },
  "items": [
    { "productId": "6f1c2a10-0002-4a5e-9c1a-000000000002", "productName": "E-book: SQL Essencial", "unitPriceInCents": 3990, "quantity": 1, "subtotalInCents": 3990 },
    { "productId": "6f1c2a10-0005-4a5e-9c1a-000000000005", "productName": "Template: Planner Financeiro para Notion", "unitPriceInCents": 2990, "quantity": 2, "subtotalInCents": 5980 }
  ],
  "gateway": {
    "provider": "pagsmile",
    "transactionId": "2026120317533900406",
    "status": "PROCESSING",
    "pixCode": "00020126580014br.gov.bcb.pix0136…"
  },
  "failure": null,
  "statusHistory": [
    { "from": null, "to": "pending", "reason": "Pagamento registrado", "at": "…" },
    { "from": "pending", "to": "processing", "reason": "Enviado ao gateway pagsmile", "at": "…" }
  ],
  "createdAt": "…",
  "updatedAt": "…"
}
```

O cliente **não envia preço**: o total (`9970` = R$ 99,70) é calculado pelo servidor a partir do catálogo. Qualquer campo não previsto no corpo é rejeitado com 400. O CPF é gravado só com dígitos e **sempre devolvido mascarado**.

### Formato de erro

Todas as respostas de erro seguem o mesmo formato:

```json
{
  "code": "VALIDATION_ERROR",
  "message": "Dados de entrada inválidos.",
  "details": {
    "location": "body",
    "issues": [{ "field": "buyer.document", "message": "CPF inválido." }]
  }
}
```

| HTTP | `code`                                                                 | Quando                                                      |
|------|------------------------------------------------------------------------|-------------------------------------------------------------|
| 400  | `VALIDATION_ERROR`, `INVALID_JSON`                                     | Corpo, parâmetros, query ou headers inválidos               |
| 401  | `UNAUTHORIZED`, `INVALID_SIGNATURE`                                    | API key ausente ou inválida; assinatura do webhook inválida |
| 403  | `FORBIDDEN`                                                            | API key sem permissão (reembolso com a chave de client)     |
| 404  | `NOT_FOUND`, `ROUTE_NOT_FOUND`                                         | Pagamento ou rota inexistente                               |
| 409  | `PAYMENT_STATUS_CHANGED`                                               | Status alterado por outra operação simultânea              |
| 429  | `RATE_LIMITED`                                                         | Limite de requisições por IP excedido (header `Retry-After`) |
| 422  | `PRODUCT_NOT_AVAILABLE`, `IDEMPOTENCY_KEY_REUSED`, `PAYMENT_NOT_REFUNDABLE`, `WEBHOOK_APP_MISMATCH` | Regra de negócio violada |
| 502  | `GATEWAY_ERROR`, `GATEWAY_INVALID_RESPONSE`                            | Gateway respondeu com erro ou resposta inválida             |
| 503  | `GATEWAY_UNAVAILABLE`, `GATEWAY_RATE_LIMITED`, `WEBHOOK_NOT_CONFIGURED` | Gateway fora do ar ou limitando requisições; webhook sem chave configurada |
| 504  | `GATEWAY_TIMEOUT`                                                      | Gateway não respondeu a tempo                               |
| 500  | `INTERNAL_ERROR`                                                       | Erro inesperado (detalhes apenas no log)                    |

---

## Swagger UI: consultar e testar a API

1. Suba a API (Docker ou local) e abra **http://localhost:3333/docs**.
2. Clique em **Authorize** e informe a `API_KEY` do seu `.env` (ou a `ADMIN_API_KEY` para testar reembolso). A chave persiste ao recarregar a página.
3. Em **GET /products**, clique em *Try it out → Execute* para ver os IDs do catálogo.
4. Em **POST /payments**, o corpo de exemplo já vem preenchido com IDs válidos do seed e o CPF de teste da Pagsmile. A resposta traz o pagamento `processing` com o **código PIX real** gerado pelo sandbox.
5. Use o `id` retornado em **GET /payments/{id}** (detalhes e histórico) e em **POST /payments/{id}/sync** (consulta o status na Pagsmile).
6. Teste os cenários de erro: CPF com dígito errado (400), campo de preço no corpo (400), produto inexistente (422), repetir a mesma `Idempotency-Key` (200 + `Idempotent-Replayed`), reembolsar um PIX não pago com a chave de admin (422) ou com a chave de client (403).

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

Copie `.env.example` para `.env`. O `.env` está no `.gitignore` e **nunca** deve ser versionado. Todas as variáveis são validadas na inicialização: se alguma obrigatória faltar ou for inválida, a API não sobe e informa **o nome** da variável (nunca o valor). Variáveis vazias (`VAR=`) contam como não definidas.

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
| `RATE_LIMIT_MAX`         | não         | `100`                                           | Requisições por minuto, por IP, nas rotas de negócio            |
| `TRUST_PROXY`            | não         | `false`                                         | Proxies confiáveis para o IP do cliente: `false` localmente; atrás de proxy, a lista de faixas dos proxies (ver `render.yaml`). Evite `true` (IP forjável) |
| `CLIENT_IP_HEADER`       | não         | —                                               | Header com o IP real posto por um proxy que sobrescreve o valor do cliente (ex.: `cf-connecting-ip` atrás da Cloudflare); tem prioridade no limite de requisições |
| `GATEWAY_TIMEOUT_MS`     | não         | `8000`                                          | Timeout das chamadas ao gateway (máx. 60000)                    |
| `PAGSMILE_BASE_URL`      | não         | `https://gateway-test.pagsmile.com`             | URL do gateway Pagsmile (sandbox)                               |
| `PAGSMILE_APP_ID`        | **sim**     | —                                               | App ID (o `.env.example` traz o de sandbox público)             |
| `PAGSMILE_SECURITY_KEY`  | **sim**     | —                                               | Security key (o `.env.example` traz a de sandbox pública)       |
| `PAGSMILE_NOTIFY_URL`    | não         | `http://localhost:3333/webhooks/pagsmile`       | URL que a Pagsmile chama com as notificações (webhook)          |
| `PAGSMILE_WEBHOOK_SECRET` | não        | —                                               | Chave que valida a assinatura dos webhooks (mín. 16 caracteres); sem ela, o webhook responde 503 |
| `TEST_DATABASE_URL`      | não         | `postgresql://payments:payments@localhost:5432/payments_test` | Banco dos testes de integração (nome deve terminar em `_test`) |

Para gerar API keys aleatórias:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

> **Sobre as credenciais da Pagsmile no `.env.example`:** são as credenciais públicas de sandbox que a própria Pagsmile publica na [documentação do PIX](https://docs.pagsmile.com/payin/submit-a-payin/brazil/pix), e não movimentam dinheiro real. Elas estão no arquivo de exemplo para que o projeto rode sem cadastro. Com credenciais próprias, basta substituí-las no `.env`.

---

## Execução local sem Docker

Pré-requisitos: **Node.js 22+** e um PostgreSQL acessível (o mais simples é subir só o banco do Compose).

```bash
cp .env.example .env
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

## Deploy (Render)

O repositório inclui um Blueprint do Render ([`render.yaml`](render.yaml)) que cria a API (Docker) e um PostgreSQL, ambos no plano gratuito.

1. Crie uma conta em https://render.com (pode entrar com o GitHub).
2. No Dashboard: **New → Blueprint**, selecione este repositório e clique em **Apply**.
3. Aguarde o deploy. A URL pública aparece no serviço `payments-api` (a deste projeto é https://payments-api-fzme.onrender.com).
4. As API keys são geradas pelo Render: veja em **payments-api → Environment** os valores de `API_KEY` e `ADMIN_API_KEY`.

Como funciona:

- O Render constrói o **último estágio** do Dockerfile (`release`), que aplica as migrations e o seed (idempotentes) a cada inicialização e então sobe a API. O plano gratuito não oferece um passo separado de pre-deploy para migrations. O Docker Compose e o CI continuam usando o estágio `runtime`, mais enxuto.
- `DATABASE_URL` vem do banco criado pelo Blueprint; as credenciais da Pagsmile são as públicas de sandbox; a API escuta na porta definida pelo Render (`PORT=10000`).
- O Swagger usa um endereço de servidor relativo, então o *Try it out* funciona tanto em `localhost` quanto na URL pública.

O limite de requisições do deploy é global e maior (300/min), por um motivo explicado nas [limitações](#decisões-e-limitações-conhecidas).

Limitações do plano gratuito: o serviço **hiberna após 15 minutos sem requisições**, e a primeira requisição depois disso leva cerca de **1 minuto** para responder; o PostgreSQL gratuito **expira 30 dias** após a criação.

---

## Testes

```bash
docker compose up -d postgres   # os testes de integração precisam do Postgres
npm test                        # unidade + integração
npm run test:unit               # só unidade (sem banco, segundos)
npm run test:integration        # só integração
npm run test:coverage           # com relatório de cobertura em coverage/
```

**292 testes**, com cerca de **97% de cobertura de linhas**:

| Suíte                              | Tipo       | Cobre                                                                                         |
|------------------------------------|------------|-----------------------------------------------------------------------------------------------|
| `payment-state-machine.test.ts`    | unidade    | As 25 combinações de estados (4 válidas, 21 bloqueadas)                                       |
| `payment.service.test.ts`          | unidade    | Regras de negócio com repositórios e gateway mockados: preço pelo catálogo, mapeamento dos resultados, timeout × erro definitivo, idempotência (inclusive corrida), reembolso |
| `pagsmile.gateway.test.ts`         | unidade    | Adapter da Pagsmile com **respostas reais capturadas do sandbox**: formato da requisição, mapeamento dos 13 status, CPF recusado como recusa de negócio, credencial inválida, pedido duplicado, consulta por `trade_no` e por referência, reembolso, credenciais e dados pessoais nunca em log |
| `gateway-http.test.ts`             | unidade    | Cliente HTTP do gateway: timeout real via `AbortSignal`, 429 com `Retry-After`, 5xx, 401, erro de rede, JSON inválido, resposta fora do contrato, credencial nunca em log |
| `payments.routes.int.test.ts`      | integração | Todos os endpoints via Supertest, com Postgres real e gateway falso: dados inválidos (inclusive CPF), falha do gateway, pagamento recusado, recurso não encontrado, idempotência e reembolsos concorrentes, sincronização (pago, recusado, expirado, inexistente, timeout conciliado) |
| `api-key-auth.*.test.ts`           | ambos      | Autenticação (401), autorização por papel (403), rotas públicas, documentação da segurança    |
| `pagsmile-webhook.int.test.ts`     | integração | Webhook: aplicação de cada status, fluxo `paid → refunded`, reenvio e entregas simultâneas (idempotência), assinatura ausente/inválida/expirada, corpo adulterado, outro app, webhook não configurado |
| `pagsmile-signature.test.ts`       | unidade    | Geração e verificação da assinatura HMAC: formato, corpo alterado, JSON reformatado, outra chave, replay |
| `rate-limit.int.test.ts`           | integração | Limite por IP: 429 no formato padrão com `Retry-After`, chaves inválidas contam, health e docs livres; atrás de proxy, IP forjado não contorna o limite e cada cliente real tem o seu |
| `payment.examples.test.ts`         | unidade    | Os exemplos exibidos no Swagger respeitam os schemas e a máquina de estados (a documentação não diverge do código) |
| `env.test.ts`, `cpf.test.ts`, `health.routes.test.ts` | unidade | Configuração (obrigatórias, padrões, variáveis vazias, valores nunca na mensagem de erro), validação e máscara de CPF, health check |

Garantias da infraestrutura de testes:

- **Nenhum gateway real é chamado.** Os testes de integração injetam um `FakeGateway` no app, e os testes dos adapters simulam o `fetch`. As credenciais configuradas nos testes são falsas.
- **Banco isolado.** Os testes usam `TEST_DATABASE_URL` (padrão `payments_test`, criado e migrado automaticamente), nunca o `DATABASE_URL` de desenvolvimento. Os testes **se recusam a rodar** em um banco cujo nome não termine em `_test`.
- Os arquivos rodam em série (`maxWorkers: 1`), porque cada teste limpa o banco compartilhado.

**Integração contínua:** a cada push e pull request na `main`, o GitHub Actions ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) roda typecheck, a suíte completa contra um Postgres 17 de serviço, o build e o build da imagem Docker de produção.

---

## Segurança

- **Autenticação por API key** (header `x-api-key`), com dois papéis: `client` (criar, consultar, listar, sincronizar) e `admin` (também reembolsar). As chaves são comparadas por hash em **tempo constante** (`timingSafeEqual`). A autenticação roda antes da leitura do corpo: sem chave, a resposta é 401 sem revelar o formato esperado.
- **O preço vem do servidor.** O cliente envia apenas `productId` e `quantity`; corpos com campos extras são rejeitados.
- **Credenciais apenas em variáveis de ambiente.** As credenciais do gateway só existem no header `Authorization` das chamadas ao gateway. Os logs mascaram `authorization`, `x-api-key` e `cookie`, e erros do gateway chegam ao cliente com mensagem genérica.
- **Dados pessoais (LGPD):** do comprador, apenas nome, e-mail e CPF (este exigido pela Pagsmile). O CPF é validado, gravado só com dígitos, **devolvido sempre mascarado** (`***.323.418-**`) e nunca escrito em logs; o `buyer_id` enviado ao gateway é um hash do e-mail. Nenhum dado de cartão é coletado.
- **Webhooks autenticados por assinatura:** HMAC-SHA256 do corpo bruto com comparação em tempo constante, tolerância de 5 minutos contra replay e verificação do `app_id`, antes de qualquer validação ou efeito.
- **Limite de requisições** por IP nas rotas de negócio (`RATE_LIMIT_MAX`, padrão 100/min), com resposta `429 RATE_LIMITED` e `Retry-After`. Conta também as tentativas com API key inválida, o que limita a força bruta de chaves. `/health` e `/docs` ficam de fora. Atrás de proxies, o IP do cliente vem de um header confiável (`CLIENT_IP_HEADER`, ex.: `CF-Connecting-IP`) ou do `X-Forwarded-For` lido da direita para a esquerda, confiando só nas faixas dos proxies (`TRUST_PROXY`); um IP forjado pelo cliente nunca cria um limite novo (coberto por testes). No deploy do Render o limite acaba sendo global (ver [limitações](#decisões-e-limitações-conhecidas)).
- **Cabeçalhos de segurança** via helmet, CORS fechado, limite de 64 KB no corpo.
- **Container:** a imagem final roda como usuário sem privilégios (`node`), sem CLI do Prisma, TypeScript ou dependências de desenvolvimento. O Postgres é publicado apenas em `127.0.0.1`.
- **Integridade no banco:** `CHECK` constraints, `ENUM`s, `UNIQUE` na chave de idempotência e chaves estrangeiras.

---

## Decisões e limitações conhecidas

- **O PIX do sandbox não pode ser pago.** A documentação da Pagsmile não descreve como simular o pagamento de um PIX no sandbox, então um pagamento criado ali fica `processing` até expirar. O fluxo `paid → refunded` é demonstrado com webhooks simulados (`npm run webhook:simulate`) e coberto pelos testes automatizados.
- **Webhooks reais do sandbox não foram recebidos.** O receptor está implementado e testado, mas a chave que assina as notificações pertence à conta do lojista, e as credenciais públicas de sandbox não a incluem; além disso, o sandbox não alcança `localhost`. Com uma conta própria, basta configurar `PAGSMILE_WEBHOOK_SECRET` e `PAGSMILE_NOTIFY_URL`. A documentação da Pagsmile não deixa claro se o timestamp `t` entra no cálculo do HMAC; a implementação segue o texto (HMAC só do corpo) e usa `t` para recusar notificações antigas. Enquanto isso, a conciliação também pode ser feita por consulta ativa (`POST /payments/{id}/sync`).
- **Reembolso assíncrono.** A Pagsmile aceita o pedido de reembolso (`REFUND_PROCESSING`) e conclui depois. A API marca o pagamento como `refunded` quando o gateway **aceita** o pedido e grava o status original em `gateway.status`. Um reembolso negado depois pelo gateway exigiria um estado intermediário (por exemplo `refunding`), que ficou fora do escopo.
- **Credenciais de sandbox compartilhadas.** São públicas e usadas por qualquer pessoa que siga a documentação da Pagsmile; servem para avaliação, não para produção.
- **No deploy do Render, o limite de requisições é global.** O Render repassa o `X-Forwarded-For` enviado pelo cliente, então confiar nele permitiria forjar IPs; e, na verificação feita no deploy, nem as faixas de proxy nem o `CF-Connecting-IP` separaram clientes de redes diferentes (a Cloudflare bloqueia com 403 quem tenta enviar esse header, então ele não é forjável, mas não chegou à aplicação com o IP de cada cliente). A configuração escolhida é a segura: ninguém contorna o limite, ao custo de todos os clientes dividirem um limite único, elevado para 300 req/min no `render.yaml`. Fora do Render, com um proxy que repasse o IP de forma confiável, `CLIENT_IP_HEADER`/`TRUST_PROXY` dão um limite por cliente.
- **A API key identifica o sistema integrador (a loja), não o comprador.** Um cliente autenticado vê todos os pagamentos. Login de comprador e escopo por usuário ficaram fora do MVP.
- **`npm audit`:** aponta vulnerabilidades em dependências do **CLI do Prisma 6** (`effect`, `deepmerge-ts`), usadas para carregar configuração. Elas não são acionáveis por requisições HTTP e **não estão na imagem de produção** (o CLI roda apenas no serviço `migrate`). A correção exige migrar para o Prisma 7, uma mudança grande que ficou fora do prazo.
- **Versões:** TypeScript 5.9 (o `ts-jest` ainda não suporta o TypeScript 7) e Prisma 6 (o Prisma 7 exige driver adapters e o 8 está em release candidate).

---

## Uso de inteligência artificial

**Ferramenta utilizada:** [Claude Code](https://claude.com/claude-code) (modelo Claude Opus 5.5, da Anthropic), um assistente de programação que roda no terminal e no editor, lê o projeto e executa comandos.

**Etapas em que foi empregada e finalidade:**

| Etapa | Uso da IA |
|-------|-----------|
| Análise do desafio | Leitura da documentação dos gateways indicados e definição do escopo (idempotência própria, banco como fonte da verdade, apenas PIX). |
| Planejamento | Proposta das etapas de implementação, da modelagem de dados e das decisões de status HTTP, discutidas e aprovadas antes de qualquer código. |
| Implementação | Geração do código de todas as camadas (setup, Docker, modelagem, adapters de gateway, máquina de estados, service, rotas, autenticação, conciliação, rate limit, webhooks) em etapas pequenas. |
| Troca de gateway | Quando o token do Juntos Se Faz se mostrou dependente de um pagamento, pesquisa da documentação da Pagsmile e testes com chamadas reais ao sandbox (credenciais públicas, consulta, erros) antes de decidir a troca, seguida do novo adapter, da extração do cliente HTTP e da remoção do código do Juntos Se Faz. |
| Testes | Escrita dos testes de unidade e de integração e da infraestrutura de testes (banco isolado, gateway falso, respostas reais do sandbox usadas como fixtures). |
| Depuração | Investigação de problemas encontrados no caminho, por exemplo: pacote só-ESM quebrando o Jest, `DOMException` de timeout não reconhecido entre contextos, imagem Docker com dependências desnecessárias, testes de integração interferindo entre si quando executados em paralelo, e variável de ambiente vazia impedindo a API de subir. |
| Documentação | Redação deste README e das descrições do Swagger. |

**Como o código foi revisado, validado e testado:**

- O desenvolvimento seguiu etapas incrementais. Ao fim de cada etapa, a IA apresentou os arquivos, as decisões técnicas e as mensagens de commit propostas, e **cada commit só foi feito após a minha aprovação explícita**, por isso o histórico tem commits pequenos e coerentes.
- Validação automatizada em cada etapa: checagem de tipos (`tsc` em modo estrito), a suíte de testes (292 testes, incluindo todos os cenários de erro exigidos), CI no GitHub Actions e a verificação de que cada commit compila isoladamente.
- Validação manual: roteiros de requisições contra o banco real, subida completa via `docker compose` a partir de um clone limpo, e **teste ponta a ponta da API contra o sandbox real da Pagsmile** (criação da cobrança PIX, consulta, recusa de simulação e de reembolso indevido), conferindo que credenciais e dados pessoais não aparecem nos logs.
- Os testes revelaram problemas reais que foram corrigidos antes de cada commit (detalhados no histórico do Git e na tabela acima).

Compreendo o código entregue e as decisões tomadas, e estou preparado para explicá-las em uma entrevista.
