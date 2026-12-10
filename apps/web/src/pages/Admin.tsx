import { useEffect, useState } from 'react'
import { ApiError, api, type AdminStats, type AdminUser } from '../api.ts'
import { useAuth } from '../auth.tsx'
import { navigate } from '../router.tsx'

type State =
  | { kind: 'loading' }
  | { kind: 'forbidden' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; users: AdminUser[]; stats: AdminStats }

export function Admin() {
  const { setUser } = useAuth()
  const [state, setState] = useState<State>({ kind: 'loading' })

  useEffect(() => {
    // This page always asks the server, even for non-admins. Hiding the nav link is
    // cosmetic; the 403 from the API is the real access control.
    Promise.all([api.adminUsers(), api.adminStats()])
      .then(([u, stats]) => setState({ kind: 'ready', users: u.users, stats }))
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) {
          setUser(null)
          navigate('/login', { replace: true })
        } else if (err instanceof ApiError && err.status === 403) {
          setState({ kind: 'forbidden' })
        } else {
          setState({
            kind: 'error',
            message: err instanceof Error ? err.message : 'Something went wrong.',
          })
        }
      })
  }, [setUser])

  if (state.kind === 'loading') return <p className="muted">Loading…</p>
  if (state.kind === 'forbidden')
    return (
      <section className="card narrow" role="alert">
        <p className="eyebrow">403</p>
        <h1>Admins only</h1>
        <p className="muted">Your account doesn't have access to this page.</p>
      </section>
    )
  if (state.kind === 'error') return <p className="form-error">{state.message}</p>

  const { users, stats } = state
  return (
    <section className="card">
      <p className="eyebrow">Admin</p>
      <h1>System overview</h1>
      <div className="stats">
        <Stat label="Accounts" value={stats.users.total} />
        <Stat label="Admins" value={stats.users.admin} />
        <Stat label="Active sessions" value={stats.activeSessions} />
      </div>
      <table>
        <caption>Accounts, newest first</caption>
        <thead>
          <tr>
            <th scope="col">Email</th>
            <th scope="col">Role</th>
            <th scope="col">Joined</th>
            <th scope="col">Last login</th>
          </tr>
        </thead>
        <tbody>
          {users.map((u) => (
            <tr key={u.id}>
              <td>{u.email}</td>
              <td>{u.role}</td>
              <td>{formatDate(u.created_at)}</td>
              <td>{u.last_login_at ? formatDate(u.last_login_at) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="stat">
      <span className="stat-value">{value}</span>
      <span className="stat-label">{label}</span>
    </div>
  )
}

const formatDate = (iso: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(iso),
  )
