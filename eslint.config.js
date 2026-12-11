// @ts-check
import js from '@eslint/js'
import prettier from 'eslint-config-prettier'
import reactHooks from 'eslint-plugin-react-hooks'
import { defineConfig, globalIgnores } from 'eslint/config'
import globals from 'globals'
import tseslint from 'typescript-eslint'

export default defineConfig(
  globalIgnores(['**/dist/', '**/coverage/', '**/node_modules/', 'secrets/']),

  js.configs.recommended,

  // Type-aware rules: they read each package's tsconfig, so they can catch
  // floating promises, unsafe `any`, and comparisons that are always true.
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // `_unused` is the convention for intentionally ignored values.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
      // Numbers in template strings are fine (`${count} plants`).
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      // Enforce `import type` so type-only imports disappear at runtime
      // (matches `verbatimModuleSyntax` in tsconfig).
      '@typescript-eslint/consistent-type-imports': 'error',
      // `.then((r) => setUser(r.user))` reads fine; still flags it in other places.
      '@typescript-eslint/no-confusing-void-expression': ['error', { ignoreArrowShorthand: true }],
      eqeqeq: ['error', 'always'],
      'no-console': ['warn', { allow: ['warn', 'error'] }],
    },
  },

  // Browser app
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    extends: [reactHooks.configs.flat.recommended],
    languageOptions: { globals: globals.browser },
  },

  // Node services and scripts
  {
    files: ['apps/api/**/*.ts', 'apps/worker/**/*.ts', 'packages/**/*.ts', 'tools/**/*.ts', '*.js'],
    languageOptions: { globals: globals.node },
  },

  // CLI entry points print to the terminal on purpose.
  {
    files: [
      'apps/api/src/cli/**',
      'apps/api/src/db/migrate.ts',
      'apps/api/src/server.ts',
      'tools/autoscaler/src/main.ts',
    ],
    rules: { 'no-console': 'off' },
  },

  // Tests read untyped JSON responses and assert on known fixtures, so a few
  // strict rules add noise there without catching real bugs.
  {
    files: ['**/test/**/*.ts', '**/*.test.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-empty-function': 'off',
      '@typescript-eslint/no-unnecessary-condition': 'off',
    },
  },

  // MongoDB init scripts run in mongosh, which has its own globals and CommonJS require.
  {
    files: ['infra/mongo/**/*.js'],
    languageOptions: { globals: { ...globals.node, db: 'readonly', print: 'readonly' } },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },

  // k6 scripts run in k6's own JavaScript runtime, which provides __ENV.
  {
    files: ['loadtest/**/*.js'],
    languageOptions: { globals: { __ENV: 'readonly', __VU: 'readonly' } },
  },

  // Plain JS config files aren't part of any tsconfig.
  {
    files: ['**/*.js'],
    extends: [tseslint.configs.disableTypeChecked],
  },

  // Last: turn off every rule that would fight Prettier's formatting.
  prettier,
)
