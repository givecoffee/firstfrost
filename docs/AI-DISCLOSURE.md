# AI disclosure

FirstFrost's architecture is mine. I designed the system, chose the stack and set the security model. Claude (Anthropic) implemented much of the code under my direction, and I review what it produces. This page records who decided what, the prompts that shaped the work, and a log for each stage.

## Architecture I designed

| Area              | What I decided                                                                                                                                                                     | Record                                                                            |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Backend ownership | Build the backend myself instead of using Supabase or another hosted backend, so the auth, data and sync code is mine to read and explain.                                         | [ADR-007](adr/0007-stack.md#not-used)                                             |
| Hosting           | Self-host on a VPS I run and hardened myself: Docker Compose behind Cloudflare Tunnel and Caddy, with no inbound web ports.                                                        | [ADR-007](adr/0007-stack.md#decision)                                             |
| Stack             | TypeScript end to end on Node 26: React 19 and Vite, Hono with a typed client, Postgres, RabbitMQ for jobs, Valkey for caching, one shared domain package for web, API and worker. | [ADR-007](adr/0007-stack.md)                                                      |
| Authentication    | My own server-side sessions with Argon2id and hashed session tokens in Postgres, instead of Better Auth or JWTs.                                                                   | [ADR-005](adr/0005-own-server-side-sessions.md)                                   |
| Data access       | Kysely with hand-written SQL migrations instead of Drizzle, so every query reads like the SQL it runs.                                                                             | [ADR-006](adr/0006-kysely-and-plain-sql-migrations.md)                            |
| Styling sequence  | Plain CSS while the auth slice was built, with Tailwind v4 on design tokens to follow.                                                                                             | [ADR-004](adr/0004-styling.md)                                                    |
| Device pipeline   | For the rootzone prototype: a FarmBot-style path from device to dashboard, RabbitMQ users per device with topic permissions, and Server-Sent Events to the browser.                | [rootzone](https://github.com/givecoffee/AD371/tree/main/week01-farmbot-teardown) |

## Decisions made during implementation

Within that architecture, I asked Claude to make the remaining implementation choices. Each one is written up with its alternatives and trade-offs in [ADR-008 to ADR-014](adr/README.md), so it can be reviewed and changed like any other decision.

## How the work was done

- **Design:** a claude.ai Project chat with my course materials and decision log, used to talk through the Week 02 choices above.
- **Implementation:** Claude (Opus model) in Claude Code, working in a cloud workspace. It wrote code, tests and docs on a branch per issue, ran the tests and QA scripts, and opened the pull requests. CI must pass before anything merges.
- **Review:** my own findings go in each log's review section. Claude's own pre-check notes are kept in a separate table, each with a way to reproduce it.

## Prompts

Quoted verbatim, typos included. Status questions, repository-access troubleshooting and scheduling messages are left out. Where a message mixed an instruction with those, only the instruction is quoted, and `…` marks what was cut.

The Week 02 design prompts are in [week-02.md](ai-disclosure/week-02.md#prompts). The implementation from Week 02 on came from these two:

> … continue with the /ad371 repo for assignments and /firstfrost for polished portfolio piece of implemented material from the class. Tech interview preps align with the weekly assignments. Keep branches open to link in development updates. Create and compete issues, update milestones, pull requests, and update GitHub pages as needed. Use context from our ad371 project chats and files. …

> Make the decisions for me with all context in mind …

## Logs

| Stage | Topic                                | Log                                    |
| ----- | ------------------------------------ | -------------------------------------- |
| 02    | Authentication & RBAC                | [week-02.md](ai-disclosure/week-02.md) |
| 03    | Multi-subnet network & load balancer | [week-03.md](ai-disclosure/week-03.md) |
| 04    | Containers & orchestration           | [week-04.md](ai-disclosure/week-04.md) |
| 05    | Polyglot persistence                 | [week-05.md](ai-disclosure/week-05.md) |
| 06    | Asynchronous frost checks            | [week-06.md](ai-disclosure/week-06.md) |
| 07    | Caching and autoscaling              | [week-07.md](ai-disclosure/week-07.md) |
| 08    | Logs, metrics and alerts             | [week-08.md](ai-disclosure/week-08.md) |
