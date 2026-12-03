import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';
import { parseTrustProxy } from './trust-proxy';

// Carrega o .env (se existir) sem sobrescrever variáveis já definidas no ambiente.
loadDotenv({ quiet: true });

/**
 * Todas as configurações vêm de variáveis de ambiente e são validadas na
 * inicialização. Se algo obrigatório faltar, a aplicação não sobe (fail fast),
 * em vez de falhar no meio de uma requisição.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(3333),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),

  // Autenticação por API key (header x-api-key)
  API_KEY: z.string().min(32, 'API_KEY deve ter pelo menos 32 caracteres'),
  ADMIN_API_KEY: z.string().min(32, 'ADMIN_API_KEY deve ter pelo menos 32 caracteres'),

  // Limite de requisições por IP nas rotas de negócio (janela de 1 minuto).
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
  // Quais proxies na frente da API são confiáveis para definir o IP do cliente
  // (usado pelo limite de requisições). Ver parseTrustProxy.
  TRUST_PROXY: z.string().trim().default('false').transform(parseTrustProxy),
  // Header com o IP real do cliente posto por um proxy que sobrescreve o valor do
  // cliente (ex.: cf-connecting-ip, da Cloudflare). Tem prioridade sobre TRUST_PROXY
  // no limite de requisições. Vazio: não usa.
  CLIENT_IP_HEADER: z.string().trim().toLowerCase().regex(/^[a-z0-9-]+$/).optional(),

  // Gateway de pagamento Pagsmile (sandbox)
  PAGSMILE_BASE_URL: z.url({ protocol: /^https?$/ }).default('https://gateway-test.pagsmile.com'),
  PAGSMILE_APP_ID: z.string().trim().min(1),
  PAGSMILE_SECURITY_KEY: z.string().trim().min(1),
  PAGSMILE_NOTIFY_URL: z.url({ protocol: /^https?$/ }).default('http://localhost:3333/webhooks/pagsmile'),
  // Chave secreta usada pela Pagsmile para assinar as notificações (HMAC-SHA256).
  // Sem ela, POST /webhooks/pagsmile responde 503 (webhook não configurado).
  PAGSMILE_WEBHOOK_SECRET: z.string().min(16, 'PAGSMILE_WEBHOOK_SECRET deve ter pelo menos 16 caracteres').optional(),
  GATEWAY_TIMEOUT_MS: z.coerce.number().int().positive().max(60_000).default(8_000),
})
  .refine((vars) => vars.API_KEY !== vars.ADMIN_API_KEY, {
    message: 'API_KEY e ADMIN_API_KEY devem ser diferentes',
    path: ['ADMIN_API_KEY'],
  });

export type Env = z.infer<typeof envSchema>;

export function parseEnv(source: NodeJS.ProcessEnv): Env {
  // `VAR=` (vazia) no .env conta como não definida: assim valem os valores padrão
  // e uma variável obrigatória vazia é apontada como ausente.
  const defined = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== undefined && value.trim() !== ''));
  const parsed = envSchema.safeParse(defined);

  if (!parsed.success) {
    // Mostra apenas o nome das variáveis inválidas, nunca os valores.
    const invalidVars = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Error(`Variáveis de ambiente inválidas ou ausentes: ${invalidVars}`);
  }

  return parsed.data;
}

export const env = parseEnv(process.env);
