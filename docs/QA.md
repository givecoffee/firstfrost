# QA walkthroughs

One file per feature: the manual checks, how to run them, and what each should show. The QA scripts in `scripts/` automate most of them, and CI runs those scripts on every pull request.

| Feature                          | Walkthrough                                                               |
| -------------------------------- | ------------------------------------------------------------------------- |
| Accounts and roles               | [accounts-and-roles.md](qa/accounts-and-roles.md)                         |
| Network tiers and load balancing | [network-and-load-balancer.md](qa/network-and-load-balancer.md)           |
| Production images                | [production-images.md](qa/production-images.md)                           |
| Gardens, plantings and journals  | [gardens-and-journals.md](qa/gardens-and-journals.md)                     |
| Background frost checks          | [frost-check-queue.md](qa/frost-check-queue.md)                           |
| Forecast cache and autoscaling   | [forecast-cache-and-autoscaling.md](qa/forecast-cache-and-autoscaling.md) |
| Logs, metrics and alerts         | [logs-metrics-and-alerts.md](qa/logs-metrics-and-alerts.md)               |
