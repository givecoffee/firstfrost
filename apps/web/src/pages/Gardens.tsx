import { GARDEN_KINDS, LIMITS, type GardenKind } from '@firstfrost/core'
import { useState, type SubmitEvent } from 'react'
import { api } from '../api.ts'
import { Link, navigate } from '../router.tsx'
import { fieldsOf, messageOf, useApi } from './useApi.ts'

const listGardens = () => api.gardens().then((r) => r.gardens)

export function Gardens() {
  const [state] = useApi(listGardens)
  return (
    <div className="stack">
      <section className="card">
        <p className="eyebrow">Gardens</p>
        <h1>Your gardens</h1>
        {state.kind === 'loading' && <p className="muted">Loading…</p>}
        {state.kind === 'error' && <p className="form-error">{state.message}</p>}
        {state.kind === 'ready' &&
          (state.data.length === 0 ? (
            <p className="muted">No gardens yet. Add your first one below.</p>
          ) : (
            <ul className="tiles">
              {state.data.map((g) => (
                <li key={g.id}>
                  <Link className="tile" href={`/gardens/${g.id}`}>
                    <span className="tile-name">{g.name}</span>
                    <span className="muted">
                      {g.kind} · {g.plantingCount}{' '}
                      {g.plantingCount === 1 ? 'planting' : 'plantings'}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          ))}
      </section>
      <NewGarden />
    </div>
  )
}

function NewGarden() {
  const [name, setName] = useState('')
  const [kind, setKind] = useState<GardenKind>('outdoor')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [formError, setFormError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault()
    setBusy(true)
    setErrors({})
    setFormError('')
    try {
      const { garden } = await api.createGarden({ name, kind })
      navigate(`/gardens/${garden.id}`)
    } catch (err) {
      setErrors(fieldsOf(err))
      setFormError(messageOf(err))
      setBusy(false)
    }
  }

  return (
    <section className="card">
      <h2>Add a garden</h2>
      <form onSubmit={(e) => void submit(e)} noValidate>
        {formError && (
          <p className="form-error" role="alert">
            {formError}
          </p>
        )}
        <div className="row">
          <div className="field grow">
            <label htmlFor="garden-name">Name</label>
            <input
              id="garden-name"
              value={name}
              maxLength={LIMITS.gardenName}
              required
              autoComplete="off"
              aria-invalid={errors.name ? true : undefined}
              aria-describedby={errors.name ? 'garden-name-error' : undefined}
              onChange={(e) => setName(e.target.value)}
            />
            {errors.name && (
              <p id="garden-name-error" className="field-error">
                {errors.name}
              </p>
            )}
          </div>
          <div className="field">
            <label htmlFor="garden-kind">Kind</label>
            <select
              id="garden-kind"
              value={kind}
              onChange={(e) => setKind(e.target.value as GardenKind)}
            >
              {GARDEN_KINDS.map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </div>
        </div>
        <div>
          <button type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Add garden'}
          </button>
        </div>
      </form>
    </section>
  )
}
