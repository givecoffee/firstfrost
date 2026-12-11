/**
 * Week 07: the next seven nights' lows for a garden, through the API's cache (ADR-013).
 * Frost nights are marked in words and colour both, and "Check tonight" hands tonight's low
 * to the frost check below, which the person then runs.
 */
import {
  isFrostNight,
  roundCoord,
  type CacheOutcome,
  type Forecast,
  type Garden,
  type GardenLocationT,
} from '@firstfrost/core'
import { useCallback, useState, type SubmitEvent } from 'react'
import { api } from '../api.ts'
import { fieldsOf, messageOf, useApi } from './useApi.ts'

const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short', timeZone: 'UTC' })
const dayLabel = (iso: string, i: number) =>
  i === 0 ? 'Tonight' : weekday.format(new Date(`${iso}T12:00:00Z`))

const SOURCE_NAME: Record<Forecast['source'], string> = {
  'open-meteo': 'Open-Meteo',
  simulated: 'Simulated forecast',
}
const CACHE_NOTE: Record<CacheOutcome, string> = {
  HIT: 'served from the cache',
  MISS: 'fetched just now',
  BYPASS: 'fetched just now (cache unavailable)',
}

export function ForecastPanel({
  garden,
  onChange,
  onCheckTonight,
}: {
  garden: Garden
  onChange: () => void
  onCheckTonight: (lowC: number) => void
}) {
  const [editing, setEditing] = useState(false)
  const showForm = editing || garden.location === null
  return (
    <section className="card" aria-labelledby="forecast-heading">
      <div className="row between">
        <h2 id="forecast-heading">Frost forecast</h2>
        {garden.location && !editing && (
          <button type="button" className="ghost small" onClick={() => setEditing(true)}>
            Change location
          </button>
        )}
      </div>
      {showForm ? (
        <LocationForm
          garden={garden}
          onSaved={() => {
            setEditing(false)
            onChange()
          }}
          onCancel={garden.location ? () => setEditing(false) : undefined}
        />
      ) : (
        <Nights
          key={`${garden.location?.lat},${garden.location?.lon}`}
          garden={garden}
          onCheckTonight={onCheckTonight}
        />
      )}
    </section>
  )
}

function Nights({
  garden,
  onCheckTonight,
}: {
  garden: Garden
  onCheckTonight: (lowC: number) => void
}) {
  const load = useCallback(() => api.forecast(garden.id), [garden.id])
  const [state] = useApi(load)
  if (state.kind === 'loading') return <p className="muted">Loading the forecast…</p>
  if (state.kind !== 'ready')
    return (
      <p className="form-error">{state.kind === 'error' ? state.message : 'Garden not found.'}</p>
    )

  const { forecast, cache } = state.data
  const tonight = forecast.nights[0]
  const frosts = forecast.nights.filter(isFrostNight).length
  return (
    <>
      <p>
        {frosts === 0
          ? 'No frost in the next seven nights.'
          : `${frosts} of the next seven nights ${frosts === 1 ? 'is' : 'are'} forecast at or below 0 °C.`}
      </p>
      <ol className="nights" aria-label="Lows for the next seven nights">
        {forecast.nights.map((n, i) => {
          const frost = isFrostNight(n)
          return (
            <li key={n.date} className={frost ? 'night frost' : 'night'}>
              <span className="night-day">{dayLabel(n.date, i)}</span>
              <span className="night-low">{n.lowC.toFixed(1)} °C</span>
              <span className="night-tag">{frost ? 'Frost' : ''}</span>
            </li>
          )
        })}
      </ol>
      {tonight && garden.kind === 'outdoor' && (
        <div className="actions">
          <button type="button" onClick={() => onCheckTonight(tonight.lowC)}>
            Check plantings for tonight ({tonight.lowC.toFixed(1)} °C)
          </button>
        </div>
      )}
      <p className="muted small">
        {SOURCE_NAME[forecast.source]} for {forecast.location.lat.toFixed(1)},{' '}
        {forecast.location.lon.toFixed(1)}, {CACHE_NOTE[cache]}. Updated{' '}
        {new Date(forecast.fetchedAt).toLocaleTimeString([], {
          hour: 'numeric',
          minute: '2-digit',
        })}
        .
      </p>
    </>
  )
}

function LocationForm({
  garden,
  onSaved,
  onCancel,
}: {
  garden: Garden
  onSaved: () => void
  onCancel: (() => void) | undefined
}) {
  const [lat, setLat] = useState(garden.location ? String(garden.location.lat) : '')
  const [lon, setLon] = useState(garden.location ? String(garden.location.lon) : '')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [locating, setLocating] = useState(false)

  function useMyLocation() {
    setErrors({})
    if (!('geolocation' in navigator)) {
      setErrors({ form: 'This browser can’t share a location. Type it in instead.' })
      return
    }
    setLocating(true)
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        // Rounded here, before it ever leaves the browser: about 11 km, never a street.
        setLat(String(roundCoord(pos.coords.latitude)))
        setLon(String(roundCoord(pos.coords.longitude)))
        setLocating(false)
      },
      () => {
        setErrors({ form: 'Location wasn’t shared. You can type it in instead.' })
        setLocating(false)
      },
      { enableHighAccuracy: false, maximumAge: 3_600_000, timeout: 10_000 },
    )
  }

  async function submit(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault()
    const location: GardenLocationT = { lat: Number(lat), lon: Number(lon) }
    if (
      lat.trim() === '' ||
      lon.trim() === '' ||
      !Number.isFinite(location.lat) ||
      !Number.isFinite(location.lon)
    ) {
      setErrors({ form: 'Enter a latitude and a longitude as numbers, like 45.5 and -122.7.' })
      return
    }
    setBusy(true)
    setErrors({})
    try {
      await api.updateGarden(garden.id, { location })
      onSaved()
    } catch (err) {
      const fields = fieldsOf(err)
      setErrors(Object.keys(fields).length ? fields : { form: messageOf(err) })
    } finally {
      setBusy(false)
    }
  }

  const problem = errors.form ?? errors['location.lat'] ?? errors['location.lon'] ?? errors.location
  return (
    <form onSubmit={(e) => void submit(e)} noValidate>
      <p className="muted">
        Where is this garden? FirstFrost keeps one decimal place, about 11 km: enough for a frost
        forecast, never your street.
      </p>
      <div className="row">
        <div className="field">
          <label htmlFor="lat">Latitude</label>
          <input
            id="lat"
            inputMode="decimal"
            value={lat}
            onChange={(e) => setLat(e.target.value)}
            aria-describedby={problem ? 'location-error' : undefined}
          />
        </div>
        <div className="field">
          <label htmlFor="lon">Longitude</label>
          <input
            id="lon"
            inputMode="decimal"
            value={lon}
            onChange={(e) => setLon(e.target.value)}
            aria-describedby={problem ? 'location-error' : undefined}
          />
        </div>
      </div>
      {problem && (
        <p className="field-error" id="location-error" role="alert">
          {problem}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy}>
          {busy ? 'Saving…' : 'Save location'}
        </button>
        <button type="button" className="ghost" onClick={useMyLocation} disabled={locating}>
          {locating ? 'Locating…' : 'Use my location'}
        </button>
        {onCancel && (
          <button type="button" className="ghost" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  )
}
