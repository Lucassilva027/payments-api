import { createApiKeyResolver } from '../api-key-auth';

const CLIENT = 'client-key-0123456789abcdef0123456789';
const ADMIN = 'admin-key-0123456789abcdef01234567890';

describe('createApiKeyResolver', () => {
  const resolve = createApiKeyResolver([
    { key: CLIENT, role: 'client' },
    { key: ADMIN, role: 'admin' },
  ]);

  it('reconhece cada chave com o seu papel', () => {
    expect(resolve(CLIENT)).toBe('client');
    expect(resolve(ADMIN)).toBe('admin');
  });

  it.each([
    ['chave errada', 'chave-errada'],
    ['prefixo de uma chave válida', CLIENT.slice(0, -1)],
    ['chave válida com sufixo', `${CLIENT}x`],
    ['diferença só de maiúsculas', CLIENT.toUpperCase()],
    ['vazia', ''],
    ['ausente', undefined],
    ['header repetido (array)', [CLIENT, CLIENT]],
  ])('rejeita %s', (_case, provided) => {
    expect(resolve(provided)).toBeNull();
  });
});
