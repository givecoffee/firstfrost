import type { PublicUser } from '@firstfrost/core'
import { useEffect, useState } from 'react'
import { ApiError, api } from '../api.ts'
import { useAuth } from '../auth.tsx'
import { navigate } from '../router.tsx'

export function Dashboard() {
  const { setUser } = useAuth()
  const [me, setMe] = useState<PublicUser | null>(null)

  useEffect(() => {
    // Ask the protected endpoint directly, so the server (not cached UI state) decides.
    api
      .me()
      .then((r) => setMe(r.user))
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) {
          setUser(null)
          navigate('/login', { replace: true })
        }
      })
  }, [setUser])

  if (!me) return <p className="muted">Loading…</p>

  return (
    <section className="card">
      <p className="eyebrow">Your garden</p>
      <h1>Welcome back</h1>
      <dl className="facts">
        <dt>Signed in as</dt>
        <dd>{me.email}</dd>
        <dt>Role</dt>
        <dd>{me.role}</dd>
      </dl>
      <p className="muted">
        Your gardens, plantings and journals live under Gardens. Frost alerts arrive in a later
        milestone.
      </p>
    </section>
  )
}
