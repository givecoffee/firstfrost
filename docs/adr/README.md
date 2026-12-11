# Architecture decision records

One file per decision, numbered in order. A decision that changes gets a new ADR that supersedes the old one; old ADRs are kept.

| ADR                                                   | Decision                                                             | Status   |
| ----------------------------------------------------- | -------------------------------------------------------------------- | -------- |
| [004](0004-styling.md)                                | Styling with Tailwind v4 on tokens                                   | Accepted |
| [005](0005-own-server-side-sessions.md)               | Own server-side sessions                                             | Accepted |
| [006](0006-kysely-and-plain-sql-migrations.md)        | Kysely and plain SQL migrations                                      | Accepted |
| [007](0007-stack.md)                                  | Stack                                                                | Accepted |
| [008](0008-signup-reveals-existing-email.md)          | Signup says when an email is registered                              | Accepted |
| [009](0009-network-segmentation-and-load-balancer.md) | Three network tiers, Caddy load balancer                             | Accepted |
| [010](0010-production-images-and-compose.md)          | Production images; Compose, not Kubernetes                           | Accepted |
| [011](0011-polyglot-persistence.md)                   | Postgres for gardens, MongoDB for journals                           | Accepted |
| [012](0012-queued-frost-checks.md)                    | Queued frost checks: RabbitMQ, a retry queue and a dead-letter queue | Accepted |
| [013](0013-forecast-cache-and-autoscaling.md)         | Forecast cache in Valkey, an egress allowlist, a Compose autoscaler  | Accepted |
| [014](0014-logs-metrics-and-alerts.md)                | JSON logs, Prometheus metrics, symptom alerts, Grafana               | Accepted |

ADRs 001–003 are still in the planning docs and will be brought over as their issues are worked.
