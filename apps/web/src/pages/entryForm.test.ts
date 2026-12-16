import { EntryInput } from '@firstfrost/core'
import { describe, expect, it } from 'vitest'
import { buildEntry, type EntryFields } from './entryForm.ts'

const fields = (over: Partial<EntryFields>): EntryFields => ({
  kind: 'frost',
  note: '',
  amount: '',
  product: '',
  covered: true,
  ...over,
})

describe('buildEntry', () => {
  it('refuses a frost entry with a blank low instead of saving 0 °C', () => {
    for (const amount of ['', '   ']) {
      expect(buildEntry(fields({ kind: 'frost', amount }))).toEqual({
        ok: false,
        errors: { lowC: 'Enter the low in °C.' },
      })
    }
  })

  it('still sends a real 0 °C low', () => {
    const r = buildEntry(fields({ kind: 'frost', amount: '0', covered: false }))
    expect(r).toEqual({ ok: true, entry: { kind: 'frost', note: '', lowC: 0, covered: false } })
  })

  it('refuses a harvest with a blank weight', () => {
    expect(buildEntry(fields({ kind: 'harvest', amount: '' }))).toEqual({
      ok: false,
      errors: { grams: 'Enter the harvest weight in grams.' },
    })
  })

  it('leaves the optional water amount out when it is blank', () => {
    expect(buildEntry(fields({ kind: 'water', amount: ' ' }))).toEqual({
      ok: true,
      entry: { kind: 'water', note: '' },
    })
  })

  it('builds bodies the shared schema accepts', () => {
    const cases: Partial<EntryFields>[] = [
      { kind: 'frost', amount: '-3' },
      { kind: 'harvest', amount: '450' },
      { kind: 'water', amount: '2.5' },
      { kind: 'feed', product: 'Fish emulsion' },
      { kind: 'observe', note: 'First true leaves' },
    ]
    for (const c of cases) {
      const r = buildEntry(fields(c))
      expect(r.ok).toBe(true)
      if (r.ok) expect(EntryInput.safeParse(r.entry).success).toBe(true)
    }
  })
})
