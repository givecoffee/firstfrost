/**
 * When to scale, as the Kubernetes Horizontal Pod Autoscaler decides it (ADR-013).
 * Pure functions: no Docker, no clock, so every rule is a unit test.
 *
 *   desired = ceil(current × average utilization ÷ target)
 *
 * Utilization is CPU used ÷ CPU reserved (the pod's "request"). The rest keeps it calm:
 *   - tolerance: within 10% of the target, do nothing, so noise doesn't cause flapping.
 *   - scale up at once, but at most double per decision.
 *   - scale down only to the highest recommendation of the last stabilization window, so
 *     one quiet sample in the middle of a spike can't remove replicas.
 *   - never below min or above max.
 */

export interface Policy {
  min: number
  max: number
  /** Target average utilization of the CPU reservation, 0..1 (0.5 = 50%). */
  target: number
  /** Do nothing while |avg ÷ target − 1| is within this (Kubernetes default 0.1). */
  tolerance: number
  /** How far back scale-down looks (Kubernetes default 300 s). */
  downStabilizationMs: number
  /** Most a single scale-up may multiply the replica count by (Kubernetes default 2). */
  maxUpFactor: number
}

export const defaultPolicy: Policy = {
  min: 2,
  max: 6,
  target: 0.5,
  tolerance: 0.1,
  downStabilizationMs: 60_000,
  maxUpFactor: 2,
}

const clamp = (n: number, p: Policy) => Math.min(p.max, Math.max(p.min, n))

/**
 * The replica count the current load calls for, before stabilization. `utilizations` has
 * one entry per ready replica; replicas still starting have no fair reading and are left out.
 */
export function recommend(current: number, utilizations: number[], p: Policy): number {
  if (utilizations.length === 0) return current // nothing to go on: hold
  const avg = utilizations.reduce((a, b) => a + b, 0) / utilizations.length
  const ratio = avg / p.target
  if (Math.abs(ratio - 1) <= p.tolerance) return clamp(current, p)
  return clamp(Math.ceil(current * ratio), p)
}

export interface Recommendation {
  at: number
  replicas: number
}

export type Action = 'scale-up' | 'scale-down' | 'hold'

export interface Decision {
  desired: number
  action: Action
  reason: string
}

/**
 * Turns a raw recommendation into what to do now, given the recommendations so far.
 * `history` must already include the newest recommendation (at `now`).
 */
export function decide(
  current: number,
  raw: number,
  history: Recommendation[],
  now: number,
  p: Policy,
): Decision {
  if (current < p.min || current > p.max) {
    const desired = clamp(current, p)
    return {
      desired,
      action: desired > current ? 'scale-up' : 'scale-down',
      reason: `outside ${p.min}–${p.max}`,
    }
  }
  if (raw > current) {
    const desired = Math.min(raw, Math.ceil(current * p.maxUpFactor), p.max)
    const capped = desired < raw ? `, capped at ×${p.maxUpFactor}` : ''
    return { desired, action: 'scale-up', reason: `load needs ${raw}${capped}` }
  }
  if (raw < current) {
    // The highest recommendation in the window: scale down only as far as the whole
    // window agrees it's safe.
    const since = now - p.downStabilizationMs
    const stabilized = Math.max(raw, ...history.filter((r) => r.at >= since).map((r) => r.replicas))
    if (stabilized < current) {
      return {
        desired: stabilized,
        action: 'scale-down',
        reason: `quiet for ${p.downStabilizationMs / 1000} s`,
      }
    }
    return { desired: current, action: 'hold', reason: `load needs ${raw}, waiting out the window` }
  }
  return { desired: current, action: 'hold', reason: 'at target' }
}

/** Drops recommendations older than the window, so the history never grows without end. */
export function prune(history: Recommendation[], now: number, p: Policy): Recommendation[] {
  return history.filter((r) => r.at >= now - p.downStabilizationMs)
}
