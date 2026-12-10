import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { ConfigError, parseConfig } from './config.ts'

const schema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535),
  DATABASE_URL: z.url(),
})

describe('parseConfig', () => {
  it('returns typed values when valid', () => {
    const config = parseConfig('test', schema, { PORT: '8787', DATABASE_URL: 'postgres://db/ff' })
    expect(config.PORT).toBe(8787)
  })

  it('lists every invalid setting at once', () => {
    try {
      parseConfig('test', schema, { PORT: 'nope' })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError)
      const keys = (error as ConfigError).issues.map((issue) => issue.split(':')[0])
      expect(keys).toEqual(['PORT', 'DATABASE_URL'])
    }
  })
})
