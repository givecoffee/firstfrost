import { useCallback, useEffect, useState } from 'react'
import { ApiError } from '../api.ts'
import { useAuth } from '../auth.tsx'
import { navigate } from '../router.tsx'

export type Load<T> =
  | { kind: 'loading' }
  | { kind: 'missing' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; data: T }

/**
 * Runs a GET and tracks its state. A 401 sends the visitor to log in (the server decides,
 * not cached UI state); a 404 is its own state, so a page can say "not found" plainly.
 */
export function useApi<T>(fetcher: () => Promise<T>): [Load<T>, () => void] {
  const { setUser } = useAuth()
  const [state, setState] = useState<Load<T>>({ kind: 'loading' })
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let live = true
    fetcher()
      .then((data) => live && setState({ kind: 'ready', data }))
      .catch((err: unknown) => {
        if (!live) return
        if (err instanceof ApiError && err.status === 401) {
          setUser(null)
          navigate('/login', { replace: true })
        } else if (err instanceof ApiError && err.status === 404) setState({ kind: 'missing' })
        else setState({ kind: 'error', message: messageOf(err) })
      })
    return () => {
      live = false
    }
  }, [fetcher, setUser, tick])
  return [state, useCallback(() => setTick((t) => t + 1), [])]
}

export const messageOf = (err: unknown) =>
  err instanceof Error ? err.message : 'Something went wrong.'

export const fieldsOf = (err: unknown): Record<string, string> =>
  err instanceof ApiError ? err.fields : {}
