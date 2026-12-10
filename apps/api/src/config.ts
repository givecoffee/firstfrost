import { logLevel, parseConfig } from '@firstfrost/core'
import { z } from 'zod'

const schema = z.object({
  API_HOST: z.string().min(1).default('127.0.0.1'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  LOG_LEVEL: logLevel.default('info'),
})

export type ApiConfig = z.infer<typeof schema>

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  return parseConfig('api', schema, env)
}
