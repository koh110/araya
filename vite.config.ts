import { configDefaults, defineConfig } from 'vite-plus'

export default defineConfig({
  fmt: {
    ignorePatterns: ['**/dist/**'],
    singleQuote: true,
    semi: false,
    trailingComma: 'all',
    overrides: [{ files: ['**/*.tsx'], options: { singleQuote: false, semi: true, printWidth: 120 } }],
  },
  lint: {
    ignorePatterns: ['**/dist/**', '**/src/generated/**'],
    rules: {
      'typescript/no-explicit-any': 'error',
      'typescript/consistent-type-definitions': ['error', 'type'],
      'typescript/consistent-type-assertions': ['error', { assertionStyle: 'never' }],
      'arrow-body-style': ['error', 'always'],
    },
  },
  test: {
    include: [
      'packages/araya/src/**/*.test.ts',
      'packages/araya/test/**/*.test.ts',
      'packages/araya/test/**/*.test.mjs',
      'packages/paseo-confirmation-center/tests/**/*.test.ts',
      'packages/paseo-session-monitor/tests/**/*.test.ts',
    ],
    exclude: [...configDefaults.exclude, '**/dist/**'],
    maxWorkers: 8,
    // node:test からの移行で既定 timeout が短くならないようにし、20 秒 polling に余裕を確保する。
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})
