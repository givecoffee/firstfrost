/**
 * The RabbitMQ consumer (ADR-012). Every message ends in exactly one of these ways:
 *
 *   ack                  the job is done, or it was already done (a duplicate), or it no
 *                        longer exists. The broker deletes the message.
 *   retry, then ack      something outside the job failed (the database, say). A copy goes
 *                        to frost.retry with its attempt number, waits there (the queue's
 *                        TTL is the back-off) and comes back to frost.checks. The original
 *                        is acked only once the broker has confirmed the copy.
 *   nack, no requeue     the message itself is broken (a "poison pill"), or the last try
 *                        failed. The broker moves it to the dead-letter queue to look at.
 *
 * Why not nack with requeue? Found in testing: RabbitMQ 4 doesn't count a requeue toward the
 * queue's delivery limit, so a job that always fails would loop forever and hold the worker.
 * The attempt number travels with the message instead (x-attempt).
 *
 * The ack comes only after the result is saved. If the worker dies before that, the
 * message was never acknowledged, so RabbitMQ gives it to the next worker: nothing is lost.
 */
import { FrostCheckMessage } from '@firstfrost/core'
import type { ConfirmChannel, ConsumeMessage } from 'amqplib'
import type { Logger } from 'pino'
import type { DB } from './db.ts'
import { markFailed, runFrostCheck, type CheckOutcome } from './frost-check.ts'

export const FROST_QUEUE = 'frost.checks'
export const RETRY_EXCHANGE = 'frost.retry'
export const RETRY_ROUTING_KEY = 'frost.check'
/** Tries before a job is given up on: the first plus two retries. */
export const DELIVERY_LIMIT = 3

export interface ConsumerDeps {
  db: DB
  logger: Logger
  delayMs: number
  /** Injectable for tests: the job itself. */
  run?: (db: DB, jobId: string, delayMs: number) => Promise<CheckOutcome>
}

/** The channel calls handleMessage makes. A ConfirmChannel, so the retry copy is confirmed. */
export type ConsumerChannel = Pick<ConfirmChannel, 'ack' | 'nack' | 'publish'>

/** 1-based: the first delivery is attempt 1. Each retry copy carries the next number. */
export function attemptOf(msg: ConsumeMessage): number {
  const n = Number(msg.properties.headers?.['x-attempt'] ?? 1)
  return Number.isInteger(n) && n >= 1 ? n : 1
}

/** Puts a copy of the message on frost.retry and resolves once the broker confirms it. */
function sendToRetry(ch: ConsumerChannel, msg: ConsumeMessage, attempt: number): Promise<void> {
  const p = msg.properties
  const headers: Record<string, unknown> = { ...(p.headers ?? {}), 'x-attempt': attempt + 1 }
  return new Promise((resolve, reject) => {
    ch.publish(
      RETRY_EXCHANGE,
      RETRY_ROUTING_KEY,
      msg.content,
      {
        persistent: true,
        mandatory: true,
        headers,
        ...(typeof p.contentType === 'string' ? { contentType: p.contentType } : {}),
        ...(typeof p.messageId === 'string' ? { messageId: p.messageId } : {}),
      },
      (err: unknown) =>
        err
          ? reject(err instanceof Error ? err : new Error('the broker refused the message'))
          : resolve(),
    )
  })
}

/** Decides what happens to one message. Returns after it has been acked or nacked. */
export async function handleMessage(
  ch: ConsumerChannel,
  msg: ConsumeMessage,
  deps: ConsumerDeps,
): Promise<void> {
  const { db, logger } = deps
  const run = deps.run ?? runFrostCheck
  const attempt = attemptOf(msg)
  const tag: number = msg.fields.deliveryTag
  const header: unknown = msg.properties.headers?.['x-request-id']
  const requestId = typeof header === 'string' ? header : undefined
  const messageId: unknown = msg.properties.messageId
  const log = logger.child({ deliveryTag: tag, messageId, requestId })

  let parsed: FrostCheckMessage
  try {
    parsed = FrostCheckMessage.parse(JSON.parse(msg.content.toString('utf8')))
  } catch {
    // Retrying can't fix a malformed message, so it goes straight to the dead-letter queue
    // instead of being redelivered forever. Log its size, never its contents.
    ch.nack(msg, false, false)
    log.warn({ bytes: msg.content.length }, 'nack: malformed message, sent to dead-letter queue')
    return
  }

  const jobId = parsed.jobId
  log.info({ jobId, attempt, redelivered: msg.fields.redelivered }, 'consumed frost check')
  const started = performance.now()
  try {
    const outcome = await run(db, jobId, deps.delayMs)
    ch.ack(msg)
    const ms = Math.round(performance.now() - started)
    if (outcome.kind === 'completed')
      log.info(
        { jobId, atRisk: outcome.result.atRisk.length, attempts: outcome.attempts, ms },
        'ack: frost check completed',
      )
    else if (outcome.kind === 'already-finished')
      log.info({ jobId, status: outcome.status }, 'ack: duplicate delivery, job already finished')
    else log.warn({ jobId }, 'ack: job no longer exists, nothing to do')
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    if (attempt >= DELIVERY_LIMIT) {
      // Last try. Say so on the job, then dead-letter the message for a person to look at.
      await markFailed(db, jobId).catch((e: unknown) =>
        log.error({ jobId, err: String(e) }, 'could not mark the job failed'),
      )
      ch.nack(msg, false, false)
      log.error(
        { jobId, attempt, err: error },
        'nack: failed on the last try, sent to dead-letter queue',
      )
      return
    }
    try {
      await sendToRetry(ch, msg, attempt)
      ch.ack(msg)
      log.warn({ jobId, attempt, err: error }, 'ack: failed, sent to the retry queue')
    } catch (retryErr) {
      // The broker couldn't take the copy either, so hand the original back as it is.
      ch.nack(msg, false, true)
      log.error({ jobId, attempt, err: error, retryErr: String(retryErr) }, 'nack: requeued')
    }
  }
}

export interface RunningConsumer {
  /** Stop taking new messages and wait for the one in progress to be acked or nacked. */
  stop(): Promise<void>
}

export async function startConsumer(
  ch: ConfirmChannel,
  deps: ConsumerDeps & { prefetch: number },
): Promise<RunningConsumer> {
  // prefetch: the broker sends at most this many unacknowledged messages at once. The rest
  // wait in the queue, which is the buffer that absorbs a burst.
  await ch.prefetch(deps.prefetch)
  const inFlight = new Set<Promise<void>>()
  const { consumerTag } = await ch.consume(
    FROST_QUEUE,
    (msg) => {
      if (!msg) {
        deps.logger.error('the broker cancelled this consumer (was the queue deleted?)')
        return
      }
      const p = handleMessage(ch, msg, deps).catch((err: unknown) => {
        deps.logger.error({ err: String(err) }, 'unexpected error handling a message')
      })
      inFlight.add(p)
      void p.finally(() => inFlight.delete(p))
    },
    // Manual acknowledgement. With noAck: true the broker forgets a message the moment it
    // sends it, and a crash mid-job loses it.
    { noAck: false },
  )
  deps.logger.info({ queue: FROST_QUEUE, prefetch: deps.prefetch, consumerTag }, 'consuming')
  return {
    async stop() {
      await ch.cancel(consumerTag).catch(() => undefined)
      await Promise.allSettled([...inFlight])
    },
  }
}
