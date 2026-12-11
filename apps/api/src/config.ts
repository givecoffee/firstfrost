import { readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { FORECAST_SOURCES, logLevel } from '@firstfrost/core'
import { z } from 'zod'

/**
 * Reads NAME from the environment, or the file named by NAME_FILE.
 * Docker secrets are mounted as files, which keeps them out of `docker inspect`
 * and out of the process environment.
 */
export function secret(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = env[`${name}_FILE`]
  if (file) return readFileSync(file, 'utf8').trim()
  return env[name]
}

/** Every setting must be provided explicitly (.env locally, compose in containers). No silent fallbacks. */
const required = (name: string) =>
  z.string({ error: `${name} is required` }).min(1, `${name} is required`)

const ConfigSchema = z.object({
  nodeEnv: z.enum(['development', 'test', 'production'], {
    error: 'NODE_ENV must be development, test or production',
  }),
  port: z.coerce.number({ error: 'PORT is required' }).int().min(1).max(65535),
  host: required('HOST'),
  db: z.object({
    host: required('DB_HOST'),
    port: z.coerce.number({ error: 'DB_PORT is required' }).int(),
    database: required('DB_NAME'),
    user: required('DB_USER'),
    password: required('DB_PASSWORD or DB_PASSWORD_FILE'),
    /** Connections each replica may hold. Times the most replicas, it must stay under the role's limit. */
    poolMax: z.coerce.number().int().min(1).max(20).default(4),
  }),
  /** MongoDB holds planting journals (ADR-011). Same rules as db: everything explicit. */
  mongo: z.object({
    host: required('MONGO_HOST'),
    port: z.coerce.number({ error: 'MONGO_PORT is required' }).int(),
    database: required('MONGO_DB'),
    user: required('MONGO_USER'),
    password: required('MONGO_PASSWORD or MONGO_PASSWORD_FILE'),
  }),
  /** RabbitMQ carries frost-check jobs to the worker (ADR-012). The API may only publish. */
  rabbit: z.object({
    host: required('RABBITMQ_HOST'),
    port: z.coerce.number({ error: 'RABBITMQ_PORT is required' }).int(),
    vhost: required('RABBITMQ_VHOST'),
    user: required('RABBITMQ_USER'),
    password: required('RABBITMQ_PASSWORD or RABBITMQ_PASSWORD_FILE'),
  }),
  /** Valkey caches forecasts (ADR-013). The API's user may only GET and SET forecast:* keys. */
  valkey: z.object({
    host: required('VALKEY_HOST'),
    port: z.coerce.number({ error: 'VALKEY_PORT is required' }).int(),
    user: required('VALKEY_USER'),
    password: required('VALKEY_PASSWORD or VALKEY_PASSWORD_FILE'),
  }),
  forecast: z.object({
    /** open-meteo (real, needs the egress proxy in containers) or simulated (no network). */
    source: z.enum(FORECAST_SOURCES, { error: 'FORECAST_SOURCE must be open-meteo or simulated' }),
    /** How long a forecast stays cached. Open-Meteo's model runs update about hourly. */
    ttlSeconds: z.coerce
      .number({ error: 'FORECAST_TTL_SECONDS is required' })
      .int()
      .min(10, 'FORECAST_TTL_SECONDS must be between 10 and 86400')
      .max(86_400, 'FORECAST_TTL_SECONDS must be between 10 and 86400'),
  }),
  /** Exact origin of the web app, e.g. https://firstfrost.app. Used for the CSRF origin check. */
  appOrigin: z.url({ error: 'APP_ORIGIN must be a full origin like http://localhost:5173' }),
  /** Secure cookies + __Host- prefix. Must be true in production (HTTPS). */
  cookieSecure: z.boolean({ error: 'COOKIE_SECURE must be true or false' }),
  /**
   * Header that carries the real client IP when behind a proxy you control
   * (cf-connecting-ip behind Cloudflare). Empty = use the socket address.
   * Never trust this header unless every request really comes through that proxy.
   */
  trustProxyHeader: z.string(),
  /**
   * Which replica answered, sent as X-Instance and in /api/healthz. Behind the load
   * balancer this is how you see the traffic spread. Defaults to the container's
   * hostname (its short random id), which says nothing about the host or the network.
   */
  instanceId: z
    .string()
    .trim()
    .min(1, 'INSTANCE_ID must not be empty (unset it to use the hostname)'),
  logLevel: logLevel.default('info'),
  /** Metrics and the demo fault routes (ADR-014). */
  observability: z.object({
    /** Prometheus scrapes /metrics here. Never published or proxied. */
    metricsPort: z.coerce
      .number({ error: 'METRICS_PORT must be a port number' })
      .int()
      .min(1, 'METRICS_PORT must be a port number')
      .max(65535, 'METRICS_PORT must be a port number')
      .default(9464),
    /** /api/diag/fast, /slow and /error, for the alert demo. Off unless set to true. */
    diagRoutes: z.boolean().default(false),
  }),
})

export type Config = z.infer<typeof ConfigSchema>

const bool = (value: string | undefined) =>
  value === 'true' ? true : value === 'false' ? false : undefined

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = ConfigSchema.safeParse({
    nodeEnv: env.NODE_ENV,
    port: env.PORT,
    host: env.HOST,
    db: {
      host: env.DB_HOST,
      port: env.DB_PORT,
      database: env.DB_NAME,
      user: env.DB_USER,
      password: secret('DB_PASSWORD', env),
      poolMax: env.DB_POOL_MAX,
    },
    mongo: {
      host: env.MONGO_HOST,
      port: env.MONGO_PORT,
      database: env.MONGO_DB,
      user: env.MONGO_USER,
      password: secret('MONGO_PASSWORD', env),
    },
    rabbit: {
      host: env.RABBITMQ_HOST,
      port: env.RABBITMQ_PORT,
      vhost: env.RABBITMQ_VHOST,
      user: env.RABBITMQ_USER,
      password: secret('RABBITMQ_PASSWORD', env),
    },
    valkey: {
      host: env.VALKEY_HOST,
      port: env.VALKEY_PORT,
      user: env.VALKEY_USER,
      password: secret('VALKEY_PASSWORD', env),
    },
    forecast: { source: env.FORECAST_SOURCE, ttlSeconds: env.FORECAST_TTL_SECONDS },
    appOrigin: env.APP_ORIGIN,
    cookieSecure: bool(env.COOKIE_SECURE),
    trustProxyHeader: (env.TRUST_PROXY_HEADER ?? '').toLowerCase(),
    instanceId: env.INSTANCE_ID ?? hostname(),
    logLevel: env.LOG_LEVEL,
    observability: { metricsPort: env.METRICS_PORT, diagRoutes: env.DIAG_ROUTES === 'true' },
  })
  if (!result.success) {
    // Fail at startup with every missing setting listed, instead of running half-configured.
    const problems = result.error.issues.map((i) => `  - ${i.message}`).join('\n')
    throw new Error(`Invalid configuration:\n${problems}\nSee .env.example.`)
  }
  if (result.data.observability.metricsPort === result.data.port) {
    throw new Error('METRICS_PORT must differ from PORT, or /metrics would be public')
  }
  if (result.data.nodeEnv === 'production' && !result.data.cookieSecure) {
    throw new Error('COOKIE_SECURE must be true in production')
  }
  return result.data
}
