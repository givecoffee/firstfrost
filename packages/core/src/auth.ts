import { z } from 'zod'

// One set of rules for the form and the server, so the two can never disagree.

export const PASSWORD_MIN = 12
// Upper bound stops someone from posting a 1 MB "password" to burn Argon2 CPU time.
export const PASSWORD_MAX = 128

const email = z
  .string()
  .trim()
  .min(1, 'Email is required.')
  .max(254, 'Email is too long.')
  .pipe(z.email('Enter a valid email address.'))
  .transform((value) => value.toLowerCase())

export const RegisterSchema = z.object({
  email,
  password: z
    .string()
    .min(PASSWORD_MIN, `Password must be at least ${PASSWORD_MIN} characters.`)
    .max(PASSWORD_MAX, `Password must be at most ${PASSWORD_MAX} characters.`),
})

// Login only checks that something was entered. Applying the full password policy
// here would tell an attacker which guesses can't possibly be valid.
export const LoginSchema = z.object({
  email,
  password: z
    .string()
    .min(1, 'Password is required.')
    .max(PASSWORD_MAX, 'Invalid email or password.'),
})

export type RegisterInput = z.infer<typeof RegisterSchema>
export type LoginInput = z.infer<typeof LoginSchema>

export const ROLES = ['user', 'admin'] as const
export type Role = (typeof ROLES)[number]

/** The only shape of a user the API ever sends to a client. */
export interface PublicUser {
  id: string
  email: string
  role: Role
}

/** Turns a zod error into { field: firstMessage } for forms. */
export function fieldErrors(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {}
  for (const issue of error.issues) {
    const key = String(issue.path[0] ?? 'form')
    out[key] ??= issue.message
  }
  return out
}
