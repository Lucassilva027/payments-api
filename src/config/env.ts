import 'dotenv/config';
import { z } from 'zod';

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
