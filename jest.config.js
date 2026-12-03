/**
 * Alguns pacotes usados pelo @fastify/swagger-ui (via @fastify/static) são
 * publicados apenas como ESM. O Jest (no Node 22) não carrega ESM via require,
 * então esses pacotes são transpilados para CommonJS pelo ts-jest.
 */
const esmOnlyPackages = ['content-disposition'];

/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/*.test.ts'],
  setupFiles: ['<rootDir>/test/setup-env.js'],
  transform: {
    '^.+\\.ts$': 'ts-jest',
    '[\\\\/]node_modules[\\\\/].+\\.js$': ['ts-jest', { tsconfig: { allowJs: true, module: 'CommonJS', moduleResolution: 'Node10' } }],
  },
  transformIgnorePatterns: [`node_modules/(?!(${esmOnlyPackages.join('|')})/)`],
  clearMocks: true,
  collectCoverageFrom: ['src/**/*.ts', '!src/server.ts', '!src/**/tests/**'],
};
