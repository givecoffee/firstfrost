import type { PublicUser } from '@firstfrost/core'

export class ApiError extends Error {
  readonly status: number
  readonly fields: Record<string, string>
  constructor(status: number, message: string, fields: Record<string, string> = {}) {
    super(message)
    this.status = status
    this.fields = fields
  }
}

/**
 * All requests are same-origin, so the httpOnly session cookie rides along
 * automatically. The page never sees or stores the token itself.
 */
async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
  })
  if (res.status === 204) return undefined as T
  const data = (await res.json().catch(() => ({}))) as {
    error?: string
    fields?: Record<string, string>
  }
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'Something went wrong.', data.fields)
  return data as T
}

export interface AdminUser extends PublicUser {
  created_at: string
  last_login_at: string | null
}

export interface AdminStats {
  users: { total: number; user: number; admin: number }
  activeSessions: number
}

export const api = {
  session: () => request<{ user: PublicUser | null }>('GET', '/auth/session'),
  me: () => request<{ user: PublicUser }>('GET', '/me'),
  register: (email: string, password: string) =>
    request<{ user: PublicUser }>('POST', '/auth/register', { email, password }),
  login: (email: string, password: string) =>
    request<{ user: PublicUser }>('POST', '/auth/login', { email, password }),
  logout: () => request<undefined>('POST', '/auth/logout'),
  adminUsers: () => request<{ users: AdminUser[] }>('GET', '/admin/users'),
  adminStats: () => request<AdminStats>('GET', '/admin/stats'),
}
