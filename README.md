# FirstFrost

[![CI](https://github.com/givecoffee/firstfrost/actions/workflows/ci.yml/badge.svg)](https://github.com/givecoffee/firstfrost/actions/workflows/ci.yml)

A local-first garden tracker for indoor and outdoor growing, from soil beds to hydroponic systems. It works offline, syncs across devices, and warns you before frost reaches the plants that can't take it.

> Status: v0.1 foundation plus accounts with role-based access (AD371 Week 02). Progress is tracked in [milestones](https://github.com/givecoffee/firstfrost/milestones).

## Stack

| Layer   | Choice                                          | Why (details in [`docs/adr`](docs/adr))                                                           |
| ------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Web     | React 19 + React Compiler, Vite 8               | Local-first client; same origin as the API in dev and prod                                        |
| API     | Hono on Node 26                                 | Small, typed, standard `Request`/`Response`; runs TypeScript directly                             |
| Auth    | Own server-side sessions, Argon2id              | Revocable instantly, every line auditable ([ADR-005](docs/adr/0005-own-server-side-sessions.md))  |
| Data    | PostgreSQL 18 + Kysely, plain SQL migrations    | Parameterized queries, readable SQL ([ADR-006](docs/adr/0006-kysely-and-plain-sql-migrations.md)) |
| Shared  | `packages/core`: domain rules and zod schemas   | The form, the API and the worker use the same rules                                               |
| Runtime | Docker Compose behind Cloudflare Tunnel + Caddy | No inbound web ports on the server                                                                |

The full stack and the reasoning behind each choice is in [ADR-007](docs/adr/0007-stack.md).

## Architecture

```mermaid
flowchart LR
  B[Browser<br/>React SPA] -->|HTTPS, httpOnly cookie| CF[Cloudflare edge]
  CF -->|Tunnel, outbound only| C[Caddy on host<br/>127.0.0.1]
  C -->|127.0.0.1:8081| API[API container<br/>Hono, non-root, read-only]
  subgraph data [Docker network: data, internal]
    API -->|ff_app: rows only| PG[(Postgres 18)]
    M[migrate job] -->|ff_migrator: owns schema| PG
  end
```

Security boundaries, outside in:

- No container listens on a public interface. The API publishes only `127.0.0.1:8081` (Docker-published ports bypass UFW, so loopback binding is what keeps it private).
- Postgres is on an `internal` network: no route to the internet and no published port.
- The API connects as `ff_app`, which can read and write rows but can't change the schema or read migration history.
- Database passwords are Docker secrets mounted as files, never environment variables or committed files.
- RBAC is enforced in API middleware (`requireAuth` → 401, `requireRole('admin')` → 403). The UI hiding the Admin link is cosmetic.
- Every request gets an `X-Request-Id`, which appears on its JSON log line, so an error a user reports can be matched to the server log.

## API

| Method | Path                 | Access | Notes                                             |
| ------ | -------------------- | ------ | ------------------------------------------------- |
| GET    | `/api/healthz`       | public | Database reachability; 503 when it's down         |
| GET    | `/api/auth/session`  | public | `{ user }` or `{ user: null }`                    |
| POST   | `/api/auth/register` | public | Always creates role `user`. Rate-limited          |
| POST   | `/api/auth/login`    | public | Generic 401 for any bad credentials. Rate-limited |
| POST   | `/api/auth/logout`   | user   | Deletes the session server-side                   |
| GET    | `/api/me`            | user   | 401 when logged out                               |
| GET    | `/api/admin/users`   | admin  | 403 for users. Never returns hashes               |
| GET    | `/api/admin/stats`   | admin  | Account and session counts                        |

Writes must be `Content-Type: application/json` (415 otherwise), which together with the Origin check and `SameSite=Lax` cookie is the CSRF defense.

## Repository layout

| Path             | What it is                                             |
| ---------------- | ------------------------------------------------------ |
| `apps/web`       | React client                                           |
| `apps/api`       | Hono API, SQL migrations, integration tests            |
| `apps/worker`    | Background jobs: forecast pulls and frost checks (W06) |
| `packages/core`  | Pure domain rules and zod schemas. No I/O              |
| `infra/postgres` | First-run role setup for the database                  |
| `docs/adr`       | Architecture decision records                          |
| `docs/QA.md`     | Manual QA steps and the Week 02 video script           |

## Run it locally

Requires Node 26, pnpm 10.28 (`npm install -g pnpm@10.28.0`; Node 26 no longer ships Corepack), and Docker Desktop.

```sh
git clone git@github.com:givecoffee/firstfrost.git && cd firstfrost
pnpm install

# 1. Generate DB passwords into ./secrets and create .env (both gitignored)
sh scripts/init-secrets.sh

# 2. Start Postgres for local dev (loopback port 5433, plus a firstfrost_test db)
docker compose -f compose.yaml -f compose.dev.yaml up -d postgres

# 3. Create the tables
pnpm migrate

# 4. Run the API and the web app (two terminals)
pnpm dev:api        # http://127.0.0.1:8080
pnpm dev:web        # http://localhost:5173  ← open this one

# 5. Make an admin (after registering that email in the app)
pnpm admin:promote you@example.com
```

Open **http://localhost:5173**, not 127.0.0.1. The API checks the request Origin against `APP_ORIGIN`.

| Command          | Does                                                                     |
| ---------------- | ------------------------------------------------------------------------ |
| `pnpm check`     | Format check, lint, typecheck, and all tests (needs the dev Postgres up) |
| `pnpm test:unit` | Unit tests only, no database needed                                      |
| `pnpm test`      | Unit tests plus API integration tests against `firstfrost_test`          |
| `pnpm build`     | Production builds of the API bundle and the web app                      |

### Full stack in containers (what the server runs)

```sh
# The containers run in production mode, so they need production cookie settings.
# Shell values override the dev .env that compose also reads.
APP_ORIGIN=http://localhost:8081 COOKIE_SECURE=true docker compose up -d --build
curl http://127.0.0.1:8081/api/healthz
docker compose down          # stop (add -v to also delete the database volume)
```

On the server: `APP_ORIGIN=https://firstfrost.app`, `COOKIE_SECURE=true`, `TRUST_PROXY_HEADER=cf-connecting-ip`.

## QA checklist (Week 02)

Steps for each item are in [docs/QA.md](docs/QA.md). Results column: fill in after the recorded run.

| Area    | Check                                      | Automated test | Manual result |
| ------- | ------------------------------------------ | -------------- | ------------- |
| AuthN   | Register a new account                     | ✅             |               |
| AuthN   | Login creates a session (httpOnly cookie)  | ✅             |               |
| AuthN   | Wrong password → generic error             | ✅             |               |
| AuthN   | Logout invalidates the session server-side | ✅             |               |
| AuthZ   | User can open the dashboard                | ✅             |               |
| AuthZ   | User → admin endpoint = 403                | ✅             |               |
| AuthZ   | Admin can use user and admin resources     | ✅             |               |
| AuthZ   | Logged out → protected endpoint = 401      | ✅             |               |
| Input   | Empty fields rejected (client and server)  | ✅ server      |               |
| Input   | SQL-like input doesn't crash the server    | ✅             |               |
| Browser | Network tab shows 200 / 401 / 403          | n/a            |               |
| Browser | Console has no uncaught exceptions         | n/a            |               |
| DB      | Passwords stored as Argon2id hashes        | ✅             |               |

## Conventions

- Work happens on a branch per issue (`feat/13-auth-sessions`) and lands on `main` through a pull request with passing CI.
- Temperatures are stored in Celsius and times as UTC instants. Conversion happens only at display.
- Every service validates its config at startup and lists every problem at once. Secrets never have fallback values.
- A new dependency needs a one-line reason in its PR.

## AI disclosure

This project is built with Claude and reviewed by me. Exact prompts, what the AI produced, and the issues I found and fixed are in [docs/AI-DISCLOSURE.md](docs/AI-DISCLOSURE.md).
