import type { z } from 'zod'

export class ConfigError extends Error {
  readonly issues: readonly string[]

  constructor(service: string, issues: readonly string[]) {
    super(`${service} refused to start. Fix these settings:\n  - ${issues.join('\n  - ')}`)
    this.name = 'ConfigError'
    this.issues = issues
  }
}

/**
 * Validate environment config and fail fast with every problem listed at once.
 * There are deliberately no fallbacks for secrets: a missing secret is an error.
 */
export function parseConfig<Schema extends z.ZodType>(
  service: string,
  schema: Schema,
  env: Record<string, string | undefined>,
): z.infer<Schema> {
  const result = schema.safeParse(env)
  if (result.success) return result.data
  const issues = result.error.issues.map((issue) => {
    const key = issue.path.join('.') || '(root)'
    return `${key}: ${issue.message}`
  })
  throw new ConfigError(service, issues)
}
