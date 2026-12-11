/**
 * The Docker side: read the api replicas and their CPU, and change how many there are.
 * Only the docker CLI, through execFile (no shell), with fixed arguments.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

export interface Replica {
  id: string
  name: string
  /** healthy | starting | unhealthy | '' (no health check) */
  health: string
  state: string
}

export interface Reading extends Replica {
  /** CPU as docker stats reports it: 100 = one whole core. null when it couldn't be read. */
  cpuPercent: number | null
}

export interface Compose {
  service: string
  cwd: string
}

async function docker(args: string[], cwd: string) {
  const { stdout } = await run('docker', args, { cwd, maxBuffer: 4 * 1024 * 1024, timeout: 60_000 })
  return stdout
}

/** One JSON object per line, as docker's `--format json` and `{{json .}}` print them. */
export const jsonLines = <T>(out: string): T[] =>
  out
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as T)

/** "12.34%" -> 12.34 */
export const parsePercent = (s: string): number | null => {
  const n = Number.parseFloat(s.replace('%', ''))
  return Number.isFinite(n) ? n : null
}

/** The CPU reservation compose gives each replica, read from the compose file itself. */
export async function cpuReservation(c: Compose): Promise<number> {
  const config = JSON.parse(await docker(['compose', 'config', '--format', 'json'], c.cwd)) as {
    services: Record<
      string,
      { deploy?: { resources?: { reservations?: { cpus?: number | string } } } }
    >
  }
  const cpus = Number(config.services[c.service]?.deploy?.resources?.reservations?.cpus)
  if (!Number.isFinite(cpus) || cpus <= 0) {
    throw new Error(
      `${c.service} has no CPU reservation in the compose file; the autoscaler measures against it`,
    )
  }
  return cpus
}

export async function readings(c: Compose): Promise<Reading[]> {
  const replicas = jsonLines<{ ID: string; Name: string; Health: string; State: string }>(
    await docker(['compose', 'ps', c.service, '--format', 'json'], c.cwd),
  ).map((r) => ({ id: r.ID, name: r.Name, health: r.Health, state: r.State }))
  if (replicas.length === 0) return []
  const stats = jsonLines<{ ID: string; CPUPerc: string }>(
    await docker(
      ['stats', '--no-stream', '--format', '{{json .}}', ...replicas.map((r) => r.id)],
      c.cwd,
    ),
  )
  return replicas.map((r) => {
    const s = stats.find((x) => r.id.startsWith(x.ID) || x.ID.startsWith(r.id))
    return { ...r, cpuPercent: s ? parsePercent(s.CPUPerc) : null }
  })
}

/**
 * Sets the replica count. --no-recreate leaves running replicas alone, --no-deps leaves
 * the rest of the stack alone. Scaling down stops the highest-numbered replicas with
 * SIGTERM; each finishes its requests first (server.ts) and the load balancer's DNS
 * discovery drops it within 2 s.
 */
export async function scale(c: Compose, replicas: number): Promise<void> {
  await docker(
    [
      'compose',
      'up',
      '--detach',
      '--no-deps',
      '--no-recreate',
      '--scale',
      `${c.service}=${replicas}`,
      c.service,
    ],
    c.cwd,
  )
}
