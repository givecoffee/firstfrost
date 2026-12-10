import type { PublicUser } from '@firstfrost/core'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { api } from './api.ts'

interface AuthState {
  /** undefined while the first session check is in flight */
  user: PublicUser | null | undefined
  setUser: (user: PublicUser | null) => void
  logout: () => Promise<void>
}

const AuthContext = createContext<AuthState | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<PublicUser | null | undefined>(undefined)

  useEffect(() => {
    api
      .session()
      .then((r) => setUser(r.user))
      .catch(() => setUser(null))
  }, [])

  const logout = useCallback(async () => {
    try {
      await api.logout()
    } catch {
      // Already logged out on the server (e.g. session expired): nothing to undo.
    }
    setUser(null)
  }, [])

  const value = useMemo(() => ({ user, setUser, logout }), [user, logout])
  return <AuthContext value={value}>{children}</AuthContext>
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider')
  return ctx
}
