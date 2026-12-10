import type { Context } from 'hono'
import { getConnInfo } from '@hono/node-server/conninfo'

export function clientIp(c: Context, trustProxyHeader: string): string {
  if (trustProxyHeader) {
    const value = c.req.header(trustProxyHeader)
    const first = value?.split(',')[0]?.trim()
    if (first) return first
  }
  try {
    return getConnInfo(c).remote.address ?? 'unknown'
  } catch {
    return 'unknown' // in-process test requests have no socket
  }
}
