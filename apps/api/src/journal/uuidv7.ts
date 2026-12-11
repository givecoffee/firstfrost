import { randomFillSync } from 'node:crypto'

/**
 * RFC 9562 UUIDv7: 48-bit Unix milliseconds, then random bits. Same format Postgres 18's
 * uuidv7() produces, so ids from either side sort by creation time.
 */
export function uuidv7(now = Date.now()): string {
  const b = randomFillSync(new Uint8Array(16))
  let ms = now
  for (let i = 5; i >= 0; i--) {
    b[i] = ms % 256
    ms = Math.floor(ms / 256)
  }
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x70 // version 7
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80 // RFC 9562 variant
  const h = Buffer.from(b).toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}
