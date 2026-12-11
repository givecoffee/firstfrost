/**
 * Log format for every API line (ADR-014): one JSON object per line, an ISO 8601 time,
 * the level as a word, the service name. Errors go under `err`, which pino serializes
 * with their message and stack. The worker uses the same options (apps/worker/src/index.ts).
 */
import {
  pino,
  stdTimeFunctions,
  type DestinationStream,
  type Logger,
  type LoggerOptions,
} from 'pino'

/** `destination` is for tests; the default is stdout. */
export function createLogger(
  service: string,
  level: string,
  destination?: DestinationStream,
): Logger {
  const options: LoggerOptions = {
    level,
    base: { service },
    timestamp: stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    // Belt and braces: nothing logs these today, and nothing should start to.
    redact: {
      paths: ['password', '*.password', 'cookie', '*.cookie', 'authorization', '*.authorization'],
      censor: '[redacted]',
    },
  }
  return destination ? pino(options, destination) : pino(options)
}
