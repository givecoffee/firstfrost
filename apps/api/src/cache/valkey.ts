/**
 * The API's side of the forecast cache (ADR-013): a Valkey connection that fails fast.
 *
 * A cache is an optimization, never a dependency. If Valkey is down or slow, every call here
 * rejects within a few hundred milliseconds instead of waiting, and the forecast service
 * goes straight to the source (X-Cache: BYPASS). Gardens, journals and frost checks never
 * touch it.
 */
import { createClient } from '@redis/client'
import type { Logger } from 'pino'

export interface ValkeySettings {
  host: string
  port: number
  user: string
  password: string
}

export interface Cache {
  /** The value, or null when the key isn't there. Rejects when Valkey can't answer. */
  get(key: string): Promise<string | null>
  /** Stores the value for ttlSeconds. Rejects when Valkey can't answer. */
  set(key: string, value: string, ttlSeconds: number): Promise<void>
  /** True when Valkey answers a PING now. For /api/healthz; never rejects. */
  ping(): Promise<boolean>
  close(): Promise<void>
}

/**
 * Longest one command may take. A cache read that's slower than this isn't saving time:
 * the source call it would avoid takes a few hundred milliseconds.
 */
const COMMAND_TIMEOUT_MS = 150

export function createValkeyCache(s: ValkeySettings, logger: Logger, instanceId: string): Cache {
  const client = createClient({
    socket: {
      host: s.host,
      port: s.port,
      connectTimeout: 1_000,
      // Keep trying in the background, at most every 2 s. Requests don't wait for it.
      reconnectStrategy: (retries: number) => Math.min(retries * 200, 2_000),
    },
    username: s.user,
    password: s.password,
    // Shown by CLIENT LIST, so you can see each replica's connection in Valkey.
    name: `firstfrost-api:${instanceId}`,
    // While disconnected, reject at once instead of queueing commands until Valkey is back.
    disableOfflineQueue: true,
    // The API's Valkey user may not run CLIENT SETINFO, and doesn't need to.
    disableClientInfo: true,
    // Also give up on a command that was sent but hasn't been answered in time.
    commandOptions: { timeout: COMMAND_TIMEOUT_MS, rejectInFlight: true },
  })

  // The client reports every failed reconnect. Log the first, then once a minute, so an
  // outage is visible without filling the log.
  let lastLogged = 0
  client.on('error', (err: Error) => {
    const now = Date.now()
    if (now - lastLogged > 60_000) {
      lastLogged = now
      logger.warn({ err: err.message }, 'valkey unavailable; forecasts bypass the cache')
    }
  })
  client.on('ready', () => {
    if (lastLogged) logger.info('valkey connected')
    lastLogged = 0
  })

  // Connect in the background. connect() keeps retrying while Valkey is down, so it is
  // never awaited: the API starts and serves whether or not the cache is there.
  void client.connect().catch(() => undefined)

  return {
    async get(key) {
      return client.get(key)
    },
    async set(key, value, ttlSeconds) {
      await client.set(key, value, { expiration: { type: 'EX', value: ttlSeconds } })
    },
    async ping() {
      try {
        return (await client.ping()) === 'PONG'
      } catch {
        return false
      }
    },
    close() {
      client.destroy()
      return Promise.resolve()
    },
  }
}
