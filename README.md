# FirstFrost

[![CI](https://github.com/givecoffee/firstfrost/actions/workflows/ci.yml/badge.svg)](https://github.com/givecoffee/firstfrost/actions/workflows/ci.yml)

A local-first garden tracker for indoor and outdoor growing, from soil beds to hydroponic systems. It works offline, syncs across devices, and warns you before frost reaches the plants that can't take it.

> Status: v0.1 scaffold. Nothing user-facing yet. Progress is tracked in [milestones](https://github.com/givecoffee/firstfrost/milestones).

## How it fits together

```
 phone / browser                          VPS (Docker Compose)
┌───────────────────────┐   sync    ┌──────────────────────────────────────────┐
│ apps/web              │ ────────▶ │ Cloudflare Tunnel → Caddy → apps/api      │
│ React · Dexie (local) │ ◀──────── │                            │      │       │
└───────────────────────┘           │                       Postgres  RabbitMQ  │
                                    │                                   │       │
                                    │                             apps/worker   │
                                    └──────────────────────────────────────────┘
            packages/core: domain rules + zod schemas, used by all three apps
```

- **Local-first.** The UI reads and writes the on-device database and never waits on the network. Sync runs in the background.
- **One domain core.** Frost and nutrient rules live in `packages/core` and run unchanged on the device, the API, and the worker.
- **Types end to end.** The web app calls the API through a typed client generated from the API's own route definitions, with no codegen step.

The full stack and the reasoning behind each choice is in [ADR-007](docs/adr/0007-stack.md).

## Repository layout

| Path            | What it is                                                            |
| --------------- | --------------------------------------------------------------------- |
| `apps/web`      | React client (Vite, TanStack Router, Tailwind reading `tokens.css`)   |
| `apps/api`      | Hono API: sync endpoint and auth. Runs TypeScript directly on Node 26 |
| `apps/worker`   | Background jobs: forecast pulls and frost checks                      |
| `packages/core` | Pure domain rules and zod schemas. No I/O                             |
| `docs/adr`      | Architecture decision records                                         |

## Run it locally

Requires Node 26 and pnpm 10.28 (`npm install -g pnpm@10.28.0`; Node 26 no longer ships Corepack).

```sh
git clone https://github.com/givecoffee/firstfrost.git
cd firstfrost
pnpm install
cp .env.example .env
pnpm dev
```

Open http://localhost:5173. The home screen shows whether the API is reachable. Vite proxies `/api` to the API on port 8787, so the browser sees one origin, as it will in production behind Caddy.

| Command           | Does                                                    |
| ----------------- | ------------------------------------------------------- |
| `pnpm dev`        | Web, API, and worker with reload                        |
| `pnpm check`      | Format check, lint, typecheck, and tests (what CI runs) |
| `pnpm test:watch` | Vitest in watch mode                                    |
| `pnpm build`      | Production build of the web app                         |

## Conventions

- Work happens on a branch per issue (`feat/12-dexie-schema`) and lands on `main` through a pull request with passing CI.
- Temperatures are stored in Celsius and times as UTC instants. Conversion happens only at display.
- Every service validates its config at startup and lists every problem at once. Secrets never have fallback values.
- A new dependency needs a one-line reason in its PR.
