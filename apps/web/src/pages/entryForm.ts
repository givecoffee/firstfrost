import type { EntryInputT, EntryKind } from '@firstfrost/core'

/** What the "Add an entry" form holds, as typed. */
export interface EntryFields {
  kind: EntryKind
  note: string
  amount: string
  product: string
  covered: boolean
}

export type EntryResult =
  { ok: true; entry: EntryInputT } | { ok: false; errors: Record<string, string> }

/**
 * Form text to a number, keeping blank as blank. Number('') is 0, and a frost entry with no
 * low is not a 0 °C night. A number input also reports '' for text it can't read.
 */
const numberOrBlank = (text: string): number | undefined =>
  text.trim() === '' ? undefined : Number(text)

const missing = (field: string, message: string): EntryResult => ({
  ok: false,
  errors: { [field]: message },
})

/** Builds the request body. The API validates it again with EntryInput. */
export function buildEntry({ kind, note, amount, product, covered }: EntryFields): EntryResult {
  const n = numberOrBlank(amount)
  switch (kind) {
    case 'water':
      return { ok: true, entry: { kind, note, ...(n === undefined ? {} : { liters: n }) } }
    case 'feed':
      return { ok: true, entry: { kind, note, ...(product ? { product } : {}) } }
    case 'observe':
      return { ok: true, entry: { kind, note } }
    case 'harvest':
      return n === undefined
        ? missing('grams', 'Enter the harvest weight in grams.')
        : { ok: true, entry: { kind, note, grams: n } }
    case 'frost':
      return n === undefined
        ? missing('lowC', 'Enter the low in °C.')
        : { ok: true, entry: { kind, note, lowC: n, covered } }
  }
}
