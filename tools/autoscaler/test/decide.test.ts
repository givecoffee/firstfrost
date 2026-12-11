import { describe, expect, it } from 'vitest'
import { decide, defaultPolicy as p, prune, recommend } from '../src/decide.ts'
import { jsonLines, parsePercent } from '../src/docker.ts'

describe('recommend: ceil(current × avg ÷ target)', () => {
  it('doubles the replicas when they run at twice the target', () => {
    expect(recommend(2, [1.0, 1.0], p)).toBe(4)
  })

  it('rounds up, so the new average lands at or under the target', () => {
    expect(recommend(3, [0.6, 0.7, 0.8], p)).toBe(5) // avg 0.7 -> 3 × 1.4 = 4.2 -> 5
  })

  it('holds within the 10% tolerance, so noise causes no flapping', () => {
    expect(recommend(4, [0.54, 0.53], p)).toBe(4)
    expect(recommend(4, [0.46], p)).toBe(4)
  })

  it('never goes above max or below min', () => {
    expect(recommend(4, [5, 5, 5, 5], p)).toBe(6)
    expect(recommend(3, [0, 0, 0], p)).toBe(2)
  })

  it('holds when no replica has a reading yet', () => {
    expect(recommend(3, [], p)).toBe(3)
  })
})

describe('decide', () => {
  it('scales up at once', () => {
    const d = decide(2, 4, [{ at: 0, replicas: 4 }], 0, p)
    expect(d).toMatchObject({ desired: 4, action: 'scale-up' })
  })

  it('doubles at most in one step', () => {
    const d = decide(2, 6, [{ at: 0, replicas: 6 }], 0, p)
    expect(d).toMatchObject({ desired: 4, action: 'scale-up' })
    expect(d.reason).toMatch(/capped/)
  })

  it('waits out the window before scaling down', () => {
    const history = [
      { at: 0, replicas: 6 },
      { at: 30_000, replicas: 2 },
    ]
    // 30 s after the last busy reading: the window still holds the 6.
    expect(decide(6, 2, history, 30_000, p)).toMatchObject({ desired: 6, action: 'hold' })
    // 61 s after it, the busy reading has left the 60 s window.
    const later = [...history, { at: 61_000, replicas: 2 }]
    expect(decide(6, 2, later, 61_000, p)).toMatchObject({ desired: 2, action: 'scale-down' })
  })

  it('scales down only as far as the busiest recommendation in the window', () => {
    const history = [
      { at: 10_000, replicas: 4 },
      { at: 20_000, replicas: 3 },
      { at: 30_000, replicas: 2 },
    ]
    expect(decide(6, 2, history, 30_000, p)).toMatchObject({ desired: 4, action: 'scale-down' })
  })

  it('brings a count set by hand back inside min and max', () => {
    expect(decide(1, 1, [], 0, p)).toMatchObject({ desired: 2, action: 'scale-up' })
    expect(decide(9, 9, [], 0, p)).toMatchObject({ desired: 6, action: 'scale-down' })
  })

  it('forgets recommendations older than the window', () => {
    expect(
      prune(
        [
          { at: 0, replicas: 6 },
          { at: 50_000, replicas: 2 },
        ],
        70_000,
        p,
      ),
    ).toEqual([{ at: 50_000, replicas: 2 }])
  })
})

describe('docker output', () => {
  it('reads docker stats percentages', () => {
    expect(parsePercent('48.27%')).toBe(48.27)
    expect(parsePercent('--')).toBeNull()
  })

  it('reads one JSON object per line', () => {
    expect(jsonLines<{ a: number }>('{"a":1}\n\n{"a":2}\n')).toEqual([{ a: 1 }, { a: 2 }])
  })
})
