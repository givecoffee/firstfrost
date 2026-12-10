import { LoginSchema, PASSWORD_MIN, RegisterSchema, fieldErrors } from '@firstfrost/core'
import { useState, type SubmitEvent } from 'react'
import { ApiError, api } from '../api.ts'
import { useAuth } from '../auth.tsx'
import { Link, navigate } from '../router.tsx'

type Mode = 'login' | 'register'

export function AuthForm({ mode }: { mode: Mode }) {
  const { setUser } = useAuth()
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [formError, setFormError] = useState('')
  const [busy, setBusy] = useState(false)
  const isRegister = mode === 'register'

  async function onSubmit(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault()
    const data = new FormData(e.currentTarget)
    const input = { email: text(data.get('email')), password: text(data.get('password')) }

    // Client-side check with the exact schema the server uses. It's for fast feedback
    // only; the server validates again because anyone can skip this page.
    const parsed = (isRegister ? RegisterSchema : LoginSchema).safeParse(input)
    if (!parsed.success) {
      setErrors(fieldErrors(parsed.error))
      setFormError('')
      return
    }

    setBusy(true)
    setErrors({})
    setFormError('')
    try {
      const { user } = isRegister
        ? await api.register(parsed.data.email, parsed.data.password)
        : await api.login(parsed.data.email, parsed.data.password)
      setUser(user)
      navigate('/dashboard')
    } catch (err) {
      if (err instanceof ApiError) {
        setErrors(err.fields)
        setFormError(err.message)
      } else {
        setFormError('Could not reach the server.')
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="card narrow">
      <h1>{isRegister ? 'Create an account' : 'Log in'}</h1>
      <form onSubmit={(e) => void onSubmit(e)} noValidate>
        <Field label="Email" name="email" type="email" autoComplete="email" error={errors.email} />
        <Field
          label="Password"
          name="password"
          type="password"
          autoComplete={isRegister ? 'new-password' : 'current-password'}
          hint={isRegister ? `At least ${PASSWORD_MIN} characters.` : undefined}
          error={errors.password}
        />
        {formError && (
          <p className="form-error" role="alert">
            {formError}
          </p>
        )}
        <button type="submit" disabled={busy}>
          {busy ? 'Working…' : isRegister ? 'Create account' : 'Log in'}
        </button>
      </form>
      <p className="muted">
        {isRegister ? (
          <>
            Have an account? <Link href="/login">Log in</Link>
          </>
        ) : (
          <>
            New here? <Link href="/register">Create an account</Link>
          </>
        )}
      </p>
    </section>
  )
}

function Field(props: {
  label: string
  name: string
  type: string
  autoComplete: string
  hint?: string | undefined
  error?: string | undefined
}) {
  const { label, name, type, autoComplete, hint, error } = props
  const describedBy =
    [hint && `${name}-hint`, error && `${name}-error`].filter(Boolean).join(' ') || undefined
  return (
    <div className="field">
      <label htmlFor={name}>{label}</label>
      <input
        id={name}
        name={name}
        type={type}
        autoComplete={autoComplete}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
      />
      {hint && (
        <p id={`${name}-hint`} className="hint">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${name}-error`} className="field-error">
          {error}
        </p>
      )}
    </div>
  )
}

/** A form field can be a File; treat anything that isn't text as empty. */
function text(value: FormDataEntryValue | null): string {
  return typeof value === 'string' ? value : ''
}
