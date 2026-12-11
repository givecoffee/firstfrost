/**
 * pnpm autoscale: a Horizontal Pod Autoscaler for the compose api service (ADR-013).
 *
 * Every interval it reads each ready replica's CPU, works out how many replicas the load
 * needs (decide.ts), and runs `docker compose up --scale` when that differs. Run it on the
 * host, from the repo root, with the same environment as `docker compose up`. It never runs
 * in a container: that would mean handing a container the Docker socket, which is root on
 * the host.
 *
 *   pnpm autoscale [--min 2] [--max 6] [--target 50] [--interval 5] [--stabilization 60]
 *                  [--format text|json] [--once] [--dry-run]
 */
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  decide,
  defaultPolicy,
  prune,
  recommend,
  type Policy,
  type Recommendation,
} from './decide.ts'
import { cpuReservation, readings, scale, type Compose } from './docker.ts'

const { values: args } = parseArgs({
  options: {
    min: { type: 'string', default: String(defaultPolicy.min) },
    max: { type: 'string', default: String(defaultPolicy.max) },
    target: { type: 'string', default: String(defaultPolicy.target * 100) },
    interval: { type: 'string', default: '5' },
    stabilization: { type: 'string', default: String(defaultPolicy.downStabilizationMs / 1000) },
    format: { type: 'string', default: 'text' },
    once: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
  },
})

function int(name: string, value: string | undefined, lo: number, hi: number): number {
  const n = Number(value)
  if (!Number.isInteger(n) || n < lo || n > hi) {
    console.error(`--${name} must be a whole number from ${lo} to ${hi}`)
    process.exit(2)
  }
  return n
}

const policy: Policy = {
  ...defaultPolicy,
  min: int('min', args.min, 1, 20),
  max: int('max', args.max, 1, 20),
  target: int('target', args.target, 10, 100) / 100,
  downStabilizationMs: int('stabilization', args.stabilization, 0, 3600) * 1000,
}
if (policy.min > policy.max) {
  console.error('--min must not be more than --max')
  process.exit(2)
}
const intervalMs = int('interval', args.interval, 1, 300) * 1000
const json = args.format === 'json'
const compose: Compose = { service: 'api', cwd: resolve(import.meta.dirname, '../../..') }

const pct = (n: number) => `${Math.round(n * 100)}%`
const time = () => new Date().toISOString().slice(11, 19)

async function main() {
  const reservation = await cpuReservation(compose)
  let history: Recommendation[] = []
  // Ctrl-C finishes the current check, then exits. It never leaves a scale half done.
  const run = { stopping: false }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      run.stopping = true
    })
  }
  if (!json) {
    console.log(
      `autoscaling ${compose.service}: ${policy.min}–${policy.max} replicas, target ${pct(policy.target)} of ` +
        `${reservation} CPU each, checking every ${intervalMs / 1000} s, scale-down window ${policy.downStabilizationMs / 1000} s`,
    )
  }

  while (!run.stopping) {
    const now = Date.now()
    const rs = await readings(compose)
    const current = rs.length
    // Only healthy replicas count: a starting one has no fair reading yet (Kubernetes
    // does the same with pods that aren't ready).
    const ready = rs.filter((r) => r.health === 'healthy' && r.cpuPercent !== null)
    const utilizations = ready.map((r) => (r.cpuPercent ?? 0) / 100 / reservation)
    const raw = recommend(current, utilizations, policy)
    history = prune([...history, { at: now, replicas: raw }], now, policy)
    const d = decide(current, raw, history, now, policy)
    const avg = utilizations.length
      ? utilizations.reduce((a, b) => a + b, 0) / utilizations.length
      : null

    if (json) {
      console.log(
        JSON.stringify({
          time: new Date(now).toISOString(),
          replicas: current,
          ready: ready.length,
          cpu: ready.map((r) => r.cpuPercent),
          avgUtilization: avg === null ? null : Math.round(avg * 1000) / 1000,
          recommendation: raw,
          ...d,
        }),
      )
    } else {
      const cpu = ready.map((r) => `${r.cpuPercent?.toFixed(0)}%`).join(' ') || '-'
      const load = avg === null ? 'no ready replicas' : `avg ${pct(avg)} of reservation`
      console.log(
        `${time()}  replicas ${current} (${ready.length} ready)  cpu ${cpu}  ${load}  -> ${d.action} ${d.desired}  (${d.reason})`,
      )
    }

    if (d.desired !== current && !args['dry-run']) await scale(compose, d.desired)
    if (args.once) break
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

main().catch((err: unknown) => {
  console.error((err as Error).message)
  process.exit(1)
})
