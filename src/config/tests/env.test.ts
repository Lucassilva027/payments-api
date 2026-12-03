import { parseEnv } from '../env';

const valid = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  API_KEY: 'client-key-0123456789abcdef0123456789',
  ADMIN_API_KEY: 'admin-key-0123456789abcdef01234567890',
  PAGSMILE_APP_ID: '162',
  PAGSMILE_SECURITY_KEY: 'Pagsmile_sk_secret-value',
};

function errorOf(source: NodeJS.ProcessEnv): string {
  try {
    parseEnv(source);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('deveria ter falhado');
}

describe('parseEnv', () => {
  it('aplica os valores padrão', () => {
    expect(parseEnv(valid)).toMatchObject({
      NODE_ENV: 'development',
      PORT: 3333,
      LOG_LEVEL: 'info',
      PAGSMILE_BASE_URL: 'https://gateway-test.pagsmile.com',
      GATEWAY_TIMEOUT_MS: 8000,
    });
  });

  it('variável vazia (VAR=) conta como não definida e recebe o valor padrão', () => {
    const env = parseEnv({ ...valid, PORT: '', LOG_LEVEL: '  ', GATEWAY_TIMEOUT_MS: '' });

    expect(env.PORT).toBe(3333);
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.GATEWAY_TIMEOUT_MS).toBe(8000);
  });

  it('credenciais da Pagsmile ausentes ou vazias impedem a API de subir', () => {
    const { PAGSMILE_APP_ID: _appId, ...withoutAppId } = valid;

    expect(errorOf(withoutAppId)).toMatch(/PAGSMILE_APP_ID/);
    expect(errorOf({ ...valid, PAGSMILE_SECURITY_KEY: '' })).toMatch(/PAGSMILE_SECURITY_KEY/);
  });

  it('rejeita API keys curtas ou iguais', () => {
    expect(errorOf({ ...valid, API_KEY: 'curta' })).toMatch(/API_KEY/);
    expect(errorOf({ ...valid, ADMIN_API_KEY: valid.API_KEY })).toMatch(/ADMIN_API_KEY/);
  });

  it('rejeita timeout fora do limite e URL inválida', () => {
    expect(errorOf({ ...valid, GATEWAY_TIMEOUT_MS: '120000' })).toMatch(/GATEWAY_TIMEOUT_MS/);
    expect(errorOf({ ...valid, DATABASE_URL: 'mysql://u:p@h/db' })).toMatch(/DATABASE_URL/);
  });

  it.each([
    [undefined, false],
    ['false', false],
    ['true', true],
    ['uniquelocal,173.245.48.0/20', 'uniquelocal,173.245.48.0/20'],
  ])('TRUST_PROXY=%s vira %s', (value, expected) => {
    expect(parseEnv({ ...valid, TRUST_PROXY: value }).TRUST_PROXY).toEqual(expected);
  });

  it('CLIENT_IP_HEADER é normalizado para minúsculas e rejeita nomes inválidos', () => {
    expect(parseEnv({ ...valid, CLIENT_IP_HEADER: 'CF-Connecting-IP' }).CLIENT_IP_HEADER).toBe('cf-connecting-ip');
    expect(parseEnv(valid).CLIENT_IP_HEADER).toBeUndefined();
    expect(errorOf({ ...valid, CLIENT_IP_HEADER: 'x-ip; drop' })).toMatch(/CLIENT_IP_HEADER/);
  });

  it('a mensagem de erro cita o nome das variáveis, nunca os valores', () => {
    const message = errorOf({ ...valid, API_KEY: 'valor-secreto-curto', PAGSMILE_BASE_URL: 'nao-e-url' });

    expect(message).toMatch(/API_KEY/);
    expect(message).not.toContain('valor-secreto-curto');
    expect(message).not.toContain(valid.PAGSMILE_SECURITY_KEY);
  });
});
