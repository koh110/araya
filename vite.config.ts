import { configDefaults, defineConfig } from 'vite-plus'

export default defineConfig({
  fmt: {
    ignorePatterns: ['**/dist/**', '.worktree/**', '.wt/**'],
    singleQuote: true,
    semi: false,
    trailingComma: 'all',
    overrides: [
      { files: ['**/*.tsx'], options: { singleQuote: false, semi: true, printWidth: 120 } },
    ],
  },
  lint: {
    ignorePatterns: ['**/dist/**', '**/src/generated/**', '.worktree/**', '.wt/**'],
    plugins: ['typescript', 'unicorn', 'oxc', 'node'],
    jsPlugins: ['./lint/plugin.mjs'],
    rules: {
      'js-skill/no-class': 'error',
      'js-skill/no-alias-import': 'error',
      'js-skill/no-index-omit': 'error',
      'js-skill/no-explicit-return-type': 'warn',
      'js-skill/no-filter-type-predicate': 'warn',
      'js-skill/no-single-use-variable': 'warn',
      'unicorn/no-array-for-each': 'error',
      'func-style': ['warn', 'declaration'],
      'arrow-body-style': ['error', 'always'],
      'node/no-process-env': 'error',
      'typescript/no-explicit-any': 'error',
      'typescript/consistent-type-definitions': ['error', 'type'],
      'typescript/consistent-type-assertions': ['error', { assertionStyle: 'never' }],
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'vitest',
              importNames: ['describe'],
              message:
                'describeを使わずtestをファイルのルートレベルに書く。グルーピングはテストファイルの分離で行う',
            },
            { name: 'commander', message: '引数解析はnode:utilのparseArgsを使う' },
            { name: 'yargs', message: '引数解析はnode:utilのparseArgsを使う' },
            { name: 'meow', message: '引数解析はnode:utilのparseArgsを使う' },
            { name: 'cac', message: '引数解析はnode:utilのparseArgsを使う' },
            { name: 'minimist', message: '引数解析はnode:utilのparseArgsを使う' },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        {
          name: 'describe',
          message:
            'describeを使わずtestをファイルのルートレベルに書く。グルーピングはテストファイルの分離で行う',
        },
      ],
    },
    overrides: [
      {
        files: ['**/config.ts', '**/config.js', '**/config.mts', '**/config.mjs'],
        rules: { 'node/no-process-env': 'off' },
      },
      {
        // テストは環境変数の設定・復元そのものが検証対象のため、env への直接アクセスを許す
        files: ['**/*.test.ts', '**/*.test.tsx', '**/tests/**'],
        rules: { 'node/no-process-env': 'off' },
      },
      {
        files: [
          '**/setup.*',
          '**/*.setup.*',
          '**/*-setup.*',
          '**/setup-*.*',
          '**/globalSetup.*',
          '**/global-setup.*',
        ],
        rules: { 'js-skill/no-module-mock': 'error' },
      },
    ],
  },
  test: {
    include: [
      'packages/araya/src/**/*.test.ts',
      'packages/araya/test/**/*.test.ts',
      'packages/araya/test/**/*.test.mjs',
      'packages/paseo-session-monitor/tests/**/*.test.ts',
    ],
    exclude: [...configDefaults.exclude, '**/dist/**'],
    maxWorkers: 8,
    // node:test からの移行で既定 timeout が短くならないようにし、20 秒 polling に余裕を確保する。
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})
