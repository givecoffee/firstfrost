/**
 * The API's side of the frost-check queue (ADR-012): publish a job id to RabbitMQ and
 * resolve only once the broker has confirmed it holds the message on disk.
 *
 * The topology (exchange, quorum queue, dead-letter queue) is declared by the broker's own
 * definitions in infra/rabbitmq, the way the migrator owns the database schema. The API's
 * RabbitMQ user may only write to the one exchange: it can't declare, read or delete
 * anything, so a bug here can't drain or reshape the queue.
 */
import type { FrostCheckMessage } from '@firstfrost/core'
import amqp, { type ChannelModel, type ConfirmChannel } from 'amqplib'
import type { Logger } from 'pino'

// Closing an already-broken connection can throw; there is nothing left to do then.
const ignore = (): void => undefined

export const FROST_EXCHANGE = 'frost.jobs'
export const FROST_ROUTING_KEY = 'frost.check'

export interface RabbitSettings {
  host: string
  port: number
  /** '/' everywhere except the integration tests, which use their own vhost (compose.dev.yaml). */
  vhost: string
  user: string
  password: string
}

export interface FrostQueue {
  /** Resolves once RabbitMQ has the message persisted and routed. Rejects otherwise. */
  publish(message: FrostCheckMessage, meta: { requestId: string }): Promise<void>
  /** True when a connection is open, or one can be opened now. For /api/healthz. */
  ping(): Promise<boolean>
  close(): Promise<void>
}

/** Longest the API waits for the broker before telling the person to try again. */
const CONFIRM_TIMEOUT_MS = 5_000

export class QueueUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'QueueUnavailableError'
  }
}

export function createFrostQueue(s: RabbitSettings, logger: Logger): FrostQueue {
  let connecting: Promise<{ conn: ChannelModel; ch: ConfirmChannel }> | null = null
  // Messages the broker handed back because nothing was bound to take them. RabbitMQ sends
  // the return before the confirm, so the confirm callback can tell "stored" from "dropped".
  const returned = new Set<string>()

  function open() {
    connecting ??= (async () => {
      const conn = await amqp.connect(
        {
          protocol: 'amqp',
          hostname: s.host,
          port: s.port,
          vhost: s.vhost,
          username: s.user,
          password: s.password,
          heartbeat: 30,
        },
        { clientProperties: { connection_name: 'firstfrost-api' }, timeout: 5_000 },
      )
      const ch = await conn.createConfirmChannel()
      ch.on('return', (msg) => {
        if (typeof msg.properties.messageId === 'string') returned.add(msg.properties.messageId)
      })
      // On any loss, forget the connection; the next publish opens a new one. No retry loop
      // here: the request that hits a dead broker answers 503 and the person can try again.
      const reset = (err?: Error) => {
        if (err) logger.warn({ err: err.message }, 'rabbitmq connection lost')
        connecting = null
      }
      conn.on('close', reset)
      conn.on('error', reset)
      ch.on('close', () => {
        connecting = null
        conn.close().catch(ignore)
      })
      ch.on('error', (err: Error) => {
        logger.warn({ err: err.message }, 'rabbitmq channel error')
      })
      return { conn, ch }
    })().catch((err: unknown) => {
      connecting = null
      throw new QueueUnavailableError('Could not connect to the queue.', { cause: err })
    })
    return connecting
  }

  return {
    async publish(message, { requestId }) {
      const { ch } = await open()
      const id = message.jobId
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new QueueUnavailableError('The queue did not confirm in time.')),
          CONFIRM_TIMEOUT_MS,
        )
        ch.publish(
          FROST_EXCHANGE,
          FROST_ROUTING_KEY,
          Buffer.from(JSON.stringify(message)),
          {
            persistent: true, // written to disk, survives a broker restart
            mandatory: true, // hand it back if no queue is bound, instead of dropping it
            contentType: 'application/json',
            messageId: id,
            type: 'frost.check',
            appId: 'firstfrost-api',
            timestamp: Math.floor(Date.now() / 1000),
            headers: { 'x-request-id': requestId },
          },
          (err: unknown) => {
            clearTimeout(timer)
            const wasReturned = returned.delete(id)
            // A nack means the broker refused it (the queue is full: x-overflow reject-publish).
            if (err) reject(new QueueUnavailableError('The queue refused the job.', { cause: err }))
            else if (wasReturned) reject(new QueueUnavailableError('No queue took the job.'))
            else resolve()
          },
        )
      })
    },
    async ping() {
      try {
        await Promise.race([
          open(),
          new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 1_500).unref()),
        ])
        return true
      } catch {
        return false
      }
    },
    async close() {
      const pending = connecting
      connecting = null
      if (!pending) return
      try {
        const { conn } = await pending
        await conn.close()
      } catch {
        // already closed
      }
    },
  }
}
