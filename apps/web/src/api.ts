import type {
  CacheOutcome,
  Crop,
  EntryInputT,
  Forecast,
  FrostCheck,
  Garden,
  GardenLocationT,
  GardenKind,
  GardenSummary,
  Journal,
  JournalEntry,
  Planting,
  PlantingStatus,
  PublicUser,
} from '@firstfrost/core'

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

  // Gardens and plantings (Postgres)
  crops: () => request<{ crops: Crop[] }>('GET', '/crops'),
  gardens: () => request<{ gardens: GardenSummary[] }>('GET', '/gardens'),
  garden: (id: string) => request<{ garden: Garden }>('GET', `/gardens/${id}`),
  createGarden: (body: { name: string; kind: GardenKind }) =>
    request<{ garden: Garden }>('POST', '/gardens', body),
  updateGarden: (
    id: string,
    body: { name?: string; kind?: GardenKind; location?: GardenLocationT | null },
  ) => request<{ garden: Garden }>('PATCH', `/gardens/${id}`, body),
  deleteGarden: (id: string) => request<undefined>('DELETE', `/gardens/${id}`),
  addPlanting: (
    gardenId: string,
    body: { cropId: string; label: string; plantedOn: string; status: PlantingStatus },
  ) => request<{ planting: Planting }>('POST', `/gardens/${gardenId}/plantings`, body),
  updatePlanting: (id: string, body: { status?: PlantingStatus; label?: string }) =>
    request<{ planting: Planting }>('PATCH', `/plantings/${id}`, body),
  deletePlanting: (id: string) => request<undefined>('DELETE', `/plantings/${id}`),

  // Planting journals (MongoDB)
  journal: (plantingId: string) =>
    request<{ journal: Journal }>('GET', `/plantings/${plantingId}/journal`),
  startJournal: (plantingId: string) =>
    request<{ journal: Journal }>('POST', `/plantings/${plantingId}/journal`),
  addEntry: (plantingId: string, entry: EntryInputT) =>
    request<{ entry: JournalEntry }>('POST', `/plantings/${plantingId}/journal/entries`, entry),
  deleteEntry: (plantingId: string, entryId: string) =>
    request<undefined>('DELETE', `/plantings/${plantingId}/journal/entries/${entryId}`),

  // Frost checks (queued jobs, RabbitMQ): the POST answers 202 and the page polls.
  startFrostCheck: (gardenId: string, lowC: number) =>
    request<{ check: FrostCheck }>('POST', `/gardens/${gardenId}/frost-checks`, { lowC }),
  frostChecks: (gardenId: string) =>
    request<{ checks: FrostCheck[] }>('GET', `/gardens/${gardenId}/frost-checks`),
  frostCheck: (id: string) => request<{ check: FrostCheck }>('GET', `/frost-checks/${id}`),

  // Nightly lows through the API's Valkey cache (Week 07).
  forecast: (gardenId: string) =>
    request<{ forecast: Forecast; cache: CacheOutcome }>('GET', `/gardens/${gardenId}/forecast`),
}
