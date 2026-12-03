/**
 * Dois projetos de teste:
 * - unit: rápidos, sem banco nem rede (gateway e repositórios são mocks);
 * - integration: sobem o app completo com Postgres real (banco *_test) e
 *   gateway falso, e exercitam os endpoints via supertest.
 *
 * Alguns pacotes (usados pelo @fastify/swagger-ui e pelo app.inject do Fastify) são
 * publicados apenas como ESM. O Jest (no Node 22) não carrega ESM via require,
 * então esses pacotes são transpilados para CommonJS pelo ts-jest.
 */
const esmOnlyPackages = ['content-disposition', 'cookie'];

const base = {
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  setupFiles: ['<rootDir>/test/setup-env.js'],
  transform: {
    [String.raw`^.+\.ts$`]: 'ts-jest',
    [String.raw`[\\/]node_modules[\\/].+\.js$`]: [
      'ts-jest',
      { tsconfig: { allowJs: true, module: 'CommonJS', moduleResolution: 'Node10' } },
    ],
  },
  transformIgnorePatterns: [`node_modules/(?!(${esmOnlyPackages.join('|')})/)`],
  clearMocks: true,
};

/** @type {import('jest').Config} */
module.exports = {
  // Os testes de integração compartilham o mesmo banco e o limpam a cada caso:
  // arquivos rodando em paralelo apagariam os dados uns dos outros. Rodar em
  // um único worker garante isso para qualquer forma de chamar o Jest.
  maxWorkers: 1,
  projects: [
    {
      ...base,
      displayName: 'unit',
      testMatch: ['**/*.test.ts'],
      testPathIgnorePatterns: [String.raw`\.int\.test\.ts$`],
    },
    {
      ...base,
      displayName: 'integration',
      testMatch: ['**/*.int.test.ts'],
      globalSetup: '<rootDir>/test/global-setup.js',
    },
  ],
  collectCoverageFrom: ['src/**/*.ts', '!src/server.ts', '!src/**/tests/**'],
};
