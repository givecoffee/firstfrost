# ADR-005: Own server-side sessions instead of an auth library or JWTs

Status: Accepted · 2026-12-06

## Context

FirstFrost needs accounts with two roles (user, admin) for v0.3 and the AD371 Week 02 assignment. The old build got auth from Supabase, so none of that logic was mine to read or reason about. The rebuild runs on one VPS behind Cloudflare and Caddy, with the web app and API on the same origin.

Options considered:

- **Better Auth.** Full-featured and well maintained, but most of the security-relevant code lives inside the library. The Week 02 grade is about auditing auth code, and a library leaves little of my own to audit.
- **JWTs in a cookie or localStorage.** Stateless, but a token can't be revoked before it expires without adding a denylist (which is a session table again). localStorage is readable by any XSS.
- **Own sessions in Postgres.** A small amount of code that I can read end to end.

## Decision

Own server-side sessions:

- Login creates a random 256-bit token (`crypto.randomBytes(32)`), sent in an `httpOnly`, `SameSite=Lax` cookie (`Secure` and the `__Host-` prefix in production).
- Postgres stores only `sha256(token)`. A leaked sessions table can't be replayed as cookies.
- Every request looks up the session joined to the user, so the **role always comes from the database**. Demoting someone takes effect on their next request.
- Logout deletes the row. Every login issues a new token and revokes any old one (no session fixation).
- 30-day expiry, extended when less than 15 days remain.
- Passwords are hashed with Argon2id (OWASP baseline: 19 MiB, t=2, p=1), with a 12–128 character policy.
- Admins are created only by a server-side CLI (`admin:promote`). There is no API path to become admin.

## Consequences

- One indexed query per authenticated request. Fine at this scale; it could be cached later if needed.
- Revocation is instant and simple.
- I own the code, including its mistakes. The integration tests cover the QA checklist so regressions show up.
- Same-origin deployment is assumed. A separate API domain would need CORS with credentials and a stricter CSRF setup.
- Not included yet: email verification, password reset, MFA. Without verification, registration reveals whether an email already has an account.
