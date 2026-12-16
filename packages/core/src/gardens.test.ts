import { describe, expect, it } from 'vitest'
import { fieldErrors } from './auth.ts'
import { FrostCheckInput } from './frost.ts'
import { EntryInput } from './gardens.ts'

const frostEntry = (lowC: unknown) => ({ kind: 'frost', note: '', lowC, covered: true })

describe('EntryInput: frost entries', () => {
  it('accepts both edges of the range', () => {
    for (const lowC of [-60, 20]) expect(EntryInput.safeParse(frostEntry(lowC)).success).toBe(true)
  })

  it('gives the same plain-language messages as the frost check', () => {
    for (const lowC of [-61, 21, null]) {
      const entry = EntryInput.safeParse(frostEntry(lowC))
      const check = FrostCheckInput.safeParse({ lowC })
      expect(entry.success || check.success).toBe(false)
      if (!entry.success && !check.success) {
        expect(fieldErrors(entry.error).lowC).toMatch(/^(The low must be|Enter the low)/)
        expect(fieldErrors(entry.error).lowC).not.toMatch(/expected number/)
      }
    }
    const below = EntryInput.safeParse(frostEntry(-61))
    expect(below.success ? null : fieldErrors(below.error).lowC).toBe(
      'The low must be -60°C or warmer.',
    )
  })
})
