import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Integration tests share one database, so run files one at a time.
    fileParallelism: false,
    testTimeout: 15_000,
    // Same .env as `pnpm dev:api`, so tests use the dev Postgres's firstfrost_test db.
    env: loadDotEnv(),
  },
})

function loadDotEnv(): Record<string, string> {
  try {
    process.loadEnvFile(new URL('../../.env', import.meta.url))
  } catch {
    // no .env: rely on the real environment (CI)
  }
  return {}
}
