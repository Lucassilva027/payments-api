import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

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

  // Gateway Juntos Se Faz (ambiente de staging)
  JUNTOS_SE_FAZ_BASE_URL: z
    .url({ protocol: /^https?$/ })
    .default('https://www.juntosefaz.com.br/gateway/api/v1'),
  JUNTOS_SE_FAZ_TOKEN: z.string().trim().min(1),
  GATEWAY_TIMEOUT_MS: z.coerce.number().int().positive().max(60_000).default(8_000),
})
  .refine((vars) => vars.API_KEY !== vars.ADMIN_API_KEY, {
    message: 'API_KEY e ADMIN_API_KEY devem ser diferentes',
    path: ['ADMIN_API_KEY'],
  });

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);

  if (!parsed.success) {
    // Mostra apenas o nome das variáveis inválidas, nunca os valores.
    const invalidVars = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Error(`Variáveis de ambiente inválidas ou ausentes: ${invalidVars}`);
  }

  return parsed.data;
}

export const env = loadEnv();
