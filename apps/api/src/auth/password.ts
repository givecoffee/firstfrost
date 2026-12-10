import { hash, verify } from '@node-rs/argon2'

// Algorithm.Argon2id from @node-rs/argon2. It's a const enum, which type stripping can't
// inline, so the value is written out here.
const ARGON2ID = 2

// OWASP Password Storage Cheat Sheet baseline for Argon2id: 19 MiB, 2 passes, 1 lane.
// Each hash takes tens of milliseconds and the memory cost blunts GPU cracking.
const OPTIONS = {
  algorithm: ARGON2ID,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const

export function hashPassword(password: string): Promise<string> {
  // Argon2 generates a random salt per hash and stores it in the PHC string.
  return hash(password, OPTIONS)
}

export async function verifyPassword(storedHash: string, password: string): Promise<boolean> {
  try {
    return await verify(storedHash, password)
  } catch {
    return false // malformed hash: treat as a failed login, never as a crash
  }
}

// Used when the email doesn't exist, so a missing account takes the same time to
// reject as a wrong password. Otherwise response time reveals which emails are registered.
let dummyHash: Promise<string> | undefined
export async function burnVerifyTime(password: string): Promise<void> {
  dummyHash ??= hashPassword('dummy-password-for-timing-only')
  await verifyPassword(await dummyHash, password)
}
