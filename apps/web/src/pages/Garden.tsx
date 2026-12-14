import {
  ENTRY_KINDS,
  LIMITS,
  PLANTING_STATUSES,
  type EntryInputT,
  type EntryKind,
  type FrostCheck,
  type Garden,
  type Planting,
  type PlantingStatus,
} from '@firstfrost/core'
import { useCallback, useEffect, useRef, useState, type SubmitEvent } from 'react'
import { ApiError, api } from '../api.ts'
import { Link, navigate } from '../router.tsx'
import { ForecastPanel } from './Forecast.tsx'
import { fieldsOf, messageOf, useApi } from './useApi.ts'

const today = () => new Date().toISOString().slice(0, 10)
const listCrops = () => api.crops().then((r) => r.crops)

export function GardenPage({ id }: { id: string }) {
  const load = useCallback(() => api.garden(id).then((r) => r.garden), [id])
  const [state, reload] = useApi(load)
  const [selected, setSelected] = useState<string | null>(null)
  // Tonight's forecast low, handed from the forecast to the frost check. `at` makes a second
  // press with the same low still count as new.
  const [prefill, setPrefill] = useState<{ lowC: number; at: number } | null>(null)

  if (state.kind === 'loading') return <p className="muted">Loading…</p>
  if (state.kind === 'missing')
    return (
      <section className="card narrow">
        <h1>Garden not found</h1>
        <Link href="/gardens">Back to your gardens</Link>
      </section>
    )
  if (state.kind === 'error') return <p className="form-error">{state.message}</p>

  const garden = state.data
  const planting = garden.plantings.find((p) => p.id === selected)
  return (
    <div className="stack">
      <section className="card">
        <p className="eyebrow">
          <Link href="/gardens">Gardens</Link> / {garden.kind}
        </p>
        <h1>{garden.name}</h1>
        <Plantings garden={garden} selected={selected} onSelect={setSelected} onChange={reload} />
        <DeleteGarden garden={garden} />
      </section>
      <ForecastPanel
        garden={garden}
        onChange={reload}
        onCheckTonight={(lowC) => setPrefill({ lowC, at: Date.now() })}
      />
      <FrostCheckPanel garden={garden} prefill={prefill} />
      <AddPlanting gardenId={garden.id} onAdded={reload} />
      {planting && <JournalPanel key={planting.id} planting={planting} />}
    </div>
  )
}

function Plantings({
  garden,
  selected,
  onSelect,
  onChange,
}: {
  garden: Garden
  selected: string | null
  onSelect: (id: string) => void
  onChange: () => void
}) {
  const [error, setError] = useState('')
  if (garden.plantings.length === 0)
    return <p className="muted">Nothing planted yet. Add the first planting below.</p>

  const run = (p: Promise<unknown>) => {
    setError('')
    p.then(onChange).catch((err: unknown) => setError(messageOf(err)))
  }
  return (
    <>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {/* Explicit roles: on phones the rows are restyled as stacked cards, and some
          browsers drop table semantics once a table's display changes. */}
      <table className="plantings" role="table">
        <caption>Plantings, oldest first</caption>
        <thead role="rowgroup">
          <tr role="row">
            <th scope="col" role="columnheader">
              Crop
            </th>
            <th scope="col" role="columnheader">
              Label
            </th>
            <th scope="col" role="columnheader">
              Planted
            </th>
            <th scope="col" role="columnheader">
              Status
            </th>
            <th scope="col" role="columnheader">
              <span className="visually-hidden">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody role="rowgroup">
          {garden.plantings.map((p) => (
            <tr key={p.id} role="row" aria-current={p.id === selected ? 'true' : undefined}>
              <td role="cell" className="cell-crop">
                {p.crop.name}
                <span className="muted small"> · {p.crop.frostTolerance}</span>
              </td>
              <td role="cell" className="wrap cell-meta" data-label="Label">
                {p.label || <span className="muted">none</span>}
              </td>
              <td role="cell" className="cell-meta" data-label="Planted">
                {p.plantedOn}
              </td>
              <td role="cell" className="cell-status">
                <label className="visually-hidden" htmlFor={`status-${p.id}`}>
                  Status of {p.crop.name} {p.label}
                </label>
                <select
                  id={`status-${p.id}`}
                  value={p.status}
                  onChange={(e) =>
                    run(api.updatePlanting(p.id, { status: e.target.value as PlantingStatus }))
                  }
                >
                  {PLANTING_STATUSES.map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
              </td>
              <td role="cell" className="actions-cell">
                <div className="row-actions">
                  <button type="button" className="ghost small" onClick={() => onSelect(p.id)}>
                    Journal
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => {
                      if (
                        confirm(
                          `Delete ${p.crop.name}${p.label ? ` (${p.label})` : ''} and its journal?`,
                        )
                      )
                        run(api.deletePlanting(p.id))
                    }}
                  >
                    Delete
                  </button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  )
}

const POLL_MS = 1_000
const POLL_LIMIT = 90 // about a minute and a half, then say so and ask less often
const SLOW_POLL_MS = 10_000
const finished = (c: FrostCheck) => c.status === 'completed' || c.status === 'failed'

/**
 * The frost check is a queued job. Submitting returns at once (202) with the job,
 * and the panel polls its status until the worker has finished. Nothing here waits on the
 * work itself, so the page stays usable while the check runs.
 */
function FrostCheckPanel({
  garden,
  prefill,
}: {
  garden: Garden
  prefill: { lowC: number; at: number } | null
}) {
  const load = useCallback(() => api.frostChecks(garden.id).then((r) => r.checks), [garden.id])
  const [recent, reload] = useApi(load)
  const [lowC, setLowC] = useState('-2')
  const [current, setCurrent] = useState<FrostCheck | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [stale, setStale] = useState(false)
  const input = useRef<HTMLInputElement>(null)

  // From the forecast's "Check plantings for tonight": fill in the low (while rendering, as
  // React suggests for state that follows a prop) and bring the form into view. The person
  // still presses the button.
  const [applied, setApplied] = useState(prefill)
  if (prefill !== applied) {
    setApplied(prefill)
    if (prefill) setLowC(String(prefill.lowC))
  }
  useEffect(() => {
    if (!prefill) return
    input.current?.focus()
    input.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [prefill])

  // Poll the job while it's queued or processing. The effect follows the job's id, not the
  // job object, so each poll's answer doesn't restart the count.
  const currentId = current?.id
  const running = current !== null && !finished(current)
  useEffect(() => {
    if (!currentId || !running) return
    let polls = 0
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    const tick = () => {
      polls += 1
      if (polls === POLL_LIMIT) setStale(true)
      api
        .frostCheck(currentId)
        .then(({ check }) => {
          if (cancelled) return
          setCurrent(check)
          if (finished(check)) reload()
        })
        .catch(() => undefined) // a missed poll is retried on the next tick
        .finally(() => {
          if (!cancelled) timer = setTimeout(tick, polls < POLL_LIMIT ? POLL_MS : SLOW_POLL_MS)
        })
    }
    timer = setTimeout(tick, POLL_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [currentId, running, reload])

  async function submit(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault()
    setError('')
    setStale(false)
    const value = Number(lowC)
    if (lowC.trim() === '' || !Number.isFinite(value)) {
      setError('Enter the forecast low as a number.')
      return
    }
    setBusy(true)
    try {
      const { check } = await api.startFrostCheck(garden.id, value)
      setCurrent(check)
      reload()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="card" aria-labelledby="frost-heading">
      <h2 id="frost-heading">Frost check</h2>
      <p className="muted">
        Enter a forecast low, or use tonight's from the forecast above, to see which growing
        plantings it would hurt. The check runs in the background; you can keep using the page.
      </p>
      <form onSubmit={(e) => void submit(e)} noValidate>
        <div className="row">
          <div className="field">
            <label htmlFor="low-c">Forecast low (°C)</label>
            <input
              ref={input}
              id="low-c"
              inputMode="decimal"
              value={lowC}
              aria-describedby={error ? 'low-c-error' : undefined}
              aria-invalid={error ? true : undefined}
              onChange={(e) => setLowC(e.target.value)}
            />
            {error && (
              <p className="field-error" id="low-c-error" role="alert">
                {error}
              </p>
            )}
          </div>
        </div>
        <div>
          <button type="submit" disabled={busy || running}>
            {busy ? 'Sending…' : running ? 'Checking…' : 'Check frost risk'}
          </button>
        </div>
      </form>
      <div aria-live="polite" className="frost-status">
        {current && <FrostResult check={current} stale={stale} />}
      </div>
      {recent.kind === 'ready' && recent.data.length > 0 && (
        <details>
          <summary>Recent checks</summary>
          <ul className="plain">
            {recent.data.map((c) => (
              <li key={c.id}>
                {new Date(c.createdAt).toLocaleString()}: low {c.lowC} °C, {c.status}
                {c.result && `, ${c.result.atRisk.length} at risk`}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  )
}

function FrostResult({ check, stale }: { check: FrostCheck; stale: boolean }) {
  if (check.status === 'queued' || check.status === 'processing')
    return (
      <p>
        {check.status === 'queued' ? 'Queued' : 'Checking'} for a low of {check.lowC} °C…
        {stale && ' This is taking longer than usual. It will finish when a worker is free.'}
      </p>
    )
  if (check.status === 'failed') return <p className="form-error">{check.error}</p>
  const r = check.result
  if (!r) return null
  if (r.sheltered)
    return <p>This garden is {r.gardenKind}, so an outdoor frost won't reach its plantings.</p>
  if (r.checked === 0) return <p>Nothing is growing here right now, so nothing is at risk.</p>
  if (r.atRisk.length === 0)
    return (
      <p>
        None of the {r.checked} growing {r.checked === 1 ? 'planting is' : 'plantings are'} at risk
        at {r.lowC} °C.
      </p>
    )
  return (
    <>
      <p>
        <strong>
          {r.atRisk.length} of {r.checked} growing plantings at risk
        </strong>{' '}
        at {r.lowC} °C. Most exposed first:
      </p>
      <ul className="plain">
        {r.atRisk.map((p) => (
          <li key={p.plantingId}>
            {p.crop}
            {p.label && ` (${p.label})`}: survives to {p.minTempC} °C,{' '}
            {p.marginC === 0 ? 'right at its limit' : `${p.marginC} °C below its limit`}
          </li>
        ))}
      </ul>
    </>
  )
}

function DeleteGarden({ garden }: { garden: Garden }) {
  const [error, setError] = useState('')
  return (
    <div className="danger-zone">
      <button
        type="button"
        className="ghost"
        onClick={() => {
          const n = garden.plantings.length
          if (
            !confirm(
              `Delete ${garden.name}, its ${n} ${n === 1 ? 'planting' : 'plantings'} and their journals?`,
            )
          )
            return
          api
            .deleteGarden(garden.id)
            .then(() => navigate('/gardens'))
            .catch((err: unknown) => setError(messageOf(err)))
        }}
      >
        Delete garden
      </button>
      {error && <p className="form-error">{error}</p>}
    </div>
  )
}

function AddPlanting({ gardenId, onAdded }: { gardenId: string; onAdded: () => void }) {
  const [crops] = useApi(listCrops)
  const [cropId, setCropId] = useState('')
  const [label, setLabel] = useState('')
  const [plantedOn, setPlantedOn] = useState(today)
  const [status, setStatus] = useState<PlantingStatus>('growing')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)

  async function submit(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault()
    setBusy(true)
    setErrors({})
    try {
      await api.addPlanting(gardenId, { cropId, label, plantedOn, status })
      setLabel('')
      onAdded()
    } catch (err) {
      setErrors({ ...fieldsOf(err), form: messageOf(err) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="card">
      <h2>Add a planting</h2>
      <form onSubmit={(e) => void submit(e)} noValidate>
        {errors.form && (
          <p className="form-error" role="alert">
            {errors.form}
          </p>
        )}
        <div className="row">
          <div className="field">
            <label htmlFor="crop">Crop</label>
            <select id="crop" value={cropId} required onChange={(e) => setCropId(e.target.value)}>
              <option value="">Choose…</option>
              {crops.kind === 'ready' &&
                crops.data.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.frostTolerance}, to {c.minTempC} °C)
                  </option>
                ))}
            </select>
            {errors.cropId && <p className="field-error">{errors.cropId}</p>}
          </div>
          <div className="field grow">
            <label htmlFor="label">Label (optional)</label>
            <input
              id="label"
              value={label}
              maxLength={LIMITS.plantingLabel}
              onChange={(e) => setLabel(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="planted-on">Planted on</label>
            <input
              id="planted-on"
              type="date"
              value={plantedOn}
              required
              onChange={(e) => setPlantedOn(e.target.value)}
            />
            {errors.plantedOn && <p className="field-error">{errors.plantedOn}</p>}
          </div>
          <div className="field">
            <label htmlFor="new-status">Status</label>
            <select
              id="new-status"
              value={status}
              onChange={(e) => setStatus(e.target.value as PlantingStatus)}
            >
              {PLANTING_STATUSES.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </div>
        </div>
        <div>
          <button type="submit" disabled={busy || !cropId}>
            {busy ? 'Saving…' : 'Add planting'}
          </button>
        </div>
      </form>
    </section>
  )
}

// ---- Journal (MongoDB) --------------------------------------------------------

function JournalPanel({ planting }: { planting: Planting }) {
  const load = useCallback(() => api.journal(planting.id).then((r) => r.journal), [planting.id])
  const [state, reload] = useApi(load)
  const [error, setError] = useState('')
  const title = `${planting.crop.name}${planting.label ? `, ${planting.label}` : ''}`
  // The panel opens below the forecast and planting forms, out of sight on a phone.
  // Moving focus to its heading scrolls it into view and tells screen readers it opened.
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => heading.current?.focus(), [])

  return (
    <section className="card" aria-labelledby="journal-title">
      <p className="eyebrow">Journal</p>
      <h2 id="journal-title" ref={heading} tabIndex={-1}>
        {title}
      </h2>
      {state.kind === 'loading' && <p className="muted">Loading…</p>}
      {state.kind === 'error' && <p className="form-error">{state.message}</p>}
      {state.kind === 'missing' && (
        <>
          <p className="muted">This planting has no journal yet.</p>
          <button
            type="button"
            onClick={() => {
              api
                .startJournal(planting.id)
                .then(reload)
                .catch((err: unknown) => setError(messageOf(err)))
            }}
          >
            Start a journal
          </button>
          {error && <p className="form-error">{error}</p>}
        </>
      )}
      {state.kind === 'ready' && (
        <>
          <p className="muted">
            {state.data.entryCount} of {LIMITS.journalEntries} entries
          </p>
          {state.data.entries.length > 0 && (
            <ol className="entries">
              {[...state.data.entries].reverse().map((e) => (
                <li key={e.id}>
                  <span className={`entry-kind kind-${e.kind}`}>{e.kind}</span>
                  <span className="wrap">
                    {describe(e)}
                    <span className="muted small"> · {new Date(e.at).toLocaleString()}</span>
                  </span>
                  <button
                    type="button"
                    className="ghost small"
                    aria-label={`Delete ${e.kind} entry`}
                    onClick={() => {
                      api
                        .deleteEntry(planting.id, e.id)
                        .then(reload, (err: unknown) => setError(messageOf(err)))
                    }}
                  >
                    Delete
                  </button>
                </li>
              ))}
            </ol>
          )}
          {error && <p className="form-error">{error}</p>}
          <AddEntry plantingId={planting.id} onAdded={reload} />
        </>
      )}
    </section>
  )
}

function describe(e: EntryInputT): string {
  const extra =
    e.kind === 'water' && e.liters !== undefined
      ? `${e.liters} L`
      : e.kind === 'feed' && e.product
        ? e.product
        : e.kind === 'harvest'
          ? `${e.grams} g`
          : e.kind === 'frost'
            ? `low ${e.lowC} °C, ${e.covered ? 'covered' : 'uncovered'}`
            : ''
  return [extra, e.note].filter(Boolean).join(' · ') || '(no note)'
}

function AddEntry({ plantingId, onAdded }: { plantingId: string; onAdded: () => void }) {
  const [kind, setKind] = useState<EntryKind>('observe')
  const [note, setNote] = useState('')
  const [amount, setAmount] = useState('')
  const [product, setProduct] = useState('')
  const [covered, setCovered] = useState(true)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)

  function entry(): EntryInputT {
    const n = Number(amount)
    switch (kind) {
      case 'water':
        return { kind, note, ...(amount ? { liters: n } : {}) }
      case 'feed':
        return { kind, note, ...(product ? { product } : {}) }
      case 'observe':
        return { kind, note }
      case 'harvest':
        return { kind, note, grams: n }
      case 'frost':
        return { kind, note, lowC: n, covered }
    }
  }

  async function submit(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault()
    setBusy(true)
    setErrors({})
    try {
      await api.addEntry(plantingId, entry())
      setNote('')
      setAmount('')
      setProduct('')
      onAdded()
    } catch (err) {
      setErrors({
        ...fieldsOf(err),
        form: err instanceof ApiError && err.status === 409 ? err.message : messageOf(err),
      })
    } finally {
      setBusy(false)
    }
  }

  const amountLabel = { water: 'Liters (optional)', harvest: 'Grams', frost: 'Low (°C)' } as const
  return (
    <form className="entry-form" onSubmit={(e) => void submit(e)} noValidate>
      <h3>Add an entry</h3>
      {errors.form && (
        <p className="form-error" role="alert">
          {errors.form}
        </p>
      )}
      <div className="row">
        <div className="field">
          <label htmlFor="entry-kind">Kind</label>
          <select
            id="entry-kind"
            value={kind}
            onChange={(e) => setKind(e.target.value as EntryKind)}
          >
            {ENTRY_KINDS.map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </div>
        {(kind === 'water' || kind === 'harvest' || kind === 'frost') && (
          <div className="field">
            <label htmlFor="entry-amount">{amountLabel[kind]}</label>
            <input
              id="entry-amount"
              type="number"
              inputMode="decimal"
              step="any"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
            {(errors.liters ?? errors.grams ?? errors.lowC) && (
              <p className="field-error">{errors.liters ?? errors.grams ?? errors.lowC}</p>
            )}
          </div>
        )}
        {kind === 'feed' && (
          <div className="field">
            <label htmlFor="entry-product">Product (optional)</label>
            <input
              id="entry-product"
              value={product}
              maxLength={80}
              onChange={(e) => setProduct(e.target.value)}
            />
          </div>
        )}
        {kind === 'frost' && (
          <label className="check">
            <input
              type="checkbox"
              checked={covered}
              onChange={(e) => setCovered(e.target.checked)}
            />
            Covered
          </label>
        )}
      </div>
      <div className="field">
        <label htmlFor="entry-note">
          {kind === 'observe' ? 'What you saw' : 'Note (optional)'}
        </label>
        <textarea
          id="entry-note"
          rows={2}
          value={note}
          maxLength={LIMITS.entryNote}
          onChange={(e) => setNote(e.target.value)}
        />
        {errors.note && <p className="field-error">{errors.note}</p>}
      </div>
      <div>
        <button type="submit" disabled={busy}>
          {busy ? 'Saving…' : 'Add entry'}
        </button>
      </div>
    </form>
  )
}
