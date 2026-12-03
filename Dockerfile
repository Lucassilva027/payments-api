# syntax=docker/dockerfile:1

# ---------- base: imagem comum a todos os estágios ----------
FROM node:22-alpine AS base
# OpenSSL é exigido pelo engine do Prisma no Alpine.
RUN apk add --no-cache openssl
WORKDIR /app

# ---------- deps: todas as dependências (inclui dev) ----------
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci

# ---------- build: gera o Prisma Client e compila o TypeScript ----------
# Este estágio também é usado pelo serviço "migrate" do docker-compose,
# porque tem o CLI do Prisma (devDependency) disponível.
FROM deps AS build
COPY tsconfig.json tsconfig.build.json ./
COPY prisma ./prisma
COPY src ./src
RUN npx prisma generate && npm run build

# ---------- prod-deps: apenas dependências de produção ----------
FROM base AS prod-deps
COPY package.json package-lock.json ./
# --omit=optional: o CLI do Prisma e o TypeScript são peers opcionais do
# @prisma/client e o npm os instalaria; em runtime eles não são necessários.
# --ignore-scripts: o postinstall do @prisma/client tentaria gerar o client
# sem o CLI; o client gerado é copiado do estágio build logo abaixo.
RUN npm ci --omit=dev --omit=optional --ignore-scripts

# ---------- runtime: imagem final enxuta ----------
FROM base AS runtime
ENV NODE_ENV=production
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=build /app/dist ./dist
COPY package.json ./

# Não roda como root dentro do container.
USER node
EXPOSE 3333

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3333}/health" > /dev/null || exit 1

CMD ["node", "dist/server.js"]

# ---------- release: imagem para deploy em plataformas sem "pre-deploy" ----------
# Usada no Render (plano gratuito), que constrói o último estágio do Dockerfile e
# não oferece um passo separado para migrations. Aplica as migrations e o seed
# (ambos idempotentes) a cada inicialização e então sobe a API. Parte do estágio
# build porque precisa do CLI do Prisma e do tsx (usado pelo seed).
# O docker compose e o CI continuam usando o estágio "runtime".
FROM build AS release
ENV NODE_ENV=production
USER node
EXPOSE 3333
CMD ["sh", "-c", "npx prisma migrate deploy && npx prisma db seed && exec node dist/server.js"]
