import { healthResponse } from '@firstfrost/core'
import { useEffect, useState } from 'react'
import { api } from '../lib/api.ts'

type ApiState = 'checking' | 'up' | 'down'

const label: Record<ApiState, string> = {
  checking: 'Checking API…',
  up: 'API reachable',
  down: 'API unreachable',
}

// Scaffold screen only: proves web → typed client → API → shared schema end to end.
// Real screens read from Dexie, not the network (v0.2).
export function HomePage() {
  const [state, setState] = useState<ApiState>('checking')

  useEffect(() => {
    const controller = new AbortController()
    api.api.healthz
      .$get(undefined, { init: { signal: controller.signal } })
      .then(async (res) => {
        const parsed = healthResponse.safeParse(await res.json())
        setState(res.ok && parsed.success ? 'up' : 'down')
      })
      .catch(() => {
        if (!controller.signal.aborted) setState('down')
      })
    return () => {
      controller.abort()
    }
  }, [])

  return (
    <main className="mx-auto flex max-w-md flex-col gap-4 p-6">
      <h1 className="text-3xl font-semibold tracking-tight">FirstFrost</h1>
      <p className="text-muted">Local-first garden tracker. Scaffold build.</p>
      <p role="status" className="rounded-md bg-surface p-4">
        <span aria-hidden="true">{state === 'up' ? '● ' : state === 'down' ? '○ ' : '◌ '}</span>
        {label[state]}
      </p>
    </main>
  )
}
