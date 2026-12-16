# Software testing final: FirstFrost

A test project on an existing application, done by two partners: @givecoffee and @adeno2003.

## The application

FirstFrost is a seasonal garden and hydroponic tracker. A gardener registers, adds gardens (outdoor, indoor or hydroponic), adds plantings from a crop reference table, keeps a journal per planting (watering, feeding, observations, harvests, frost nights), reads a seven-night low forecast, and runs a frost check that lists which growing plantings tonight's low would hurt.

| Layer   | Technology                                                                 |
| ------- | -------------------------------------------------------------------------- |
| Web     | React 19, TypeScript, Vite                                                 |
| API     | Node 26, Hono, zod validation shared with the web app (`@firstfrost/core`) |
| Worker  | Node 26, RabbitMQ consumer for frost checks                                |
| Data    | PostgreSQL (accounts, gardens, plantings), MongoDB (journals), Valkey      |
| Quality | Vitest, ESLint (typescript-eslint strict type-checked), tsc, Prettier, CI  |

## Features under test

1. **Planting journal entries**, frost kind: the "Low (°C)" field (form and shared schema).
2. **Frost check**: the frost-risk rule `assessFrostRisk` and the forecast-low input.
3. **Registration**: the password length rule (12 to 128 characters).
4. **Form error mapping**: `fieldErrors`, which turns validation errors into the messages shown under each field.

## Deliverables

| Rubric item                    | Where                                                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Test plan                      | [test-plan.md](test-plan.md)                                                                                                   |
| Static testing                 | [static-testing.md](static-testing.md)                                                                                         |
| Black-box testing              | [black-box-testing.md](black-box-testing.md)                                                                                   |
| White-box testing              | [white-box-testing.md](white-box-testing.md), [`packages/core/src/whitebox.test.ts`](../../packages/core/src/whitebox.test.ts) |
| Coverage report                | [coverage-report.txt](coverage-report.txt)                                                                                     |
| Defect reports                 | [defect-reports.md](defect-reports.md)                                                                                         |
| AI-assisted testing            | [ai-assisted-testing.md](ai-assisted-testing.md)                                                                               |
| Presentation and demonstration | [presentation-outline.md](presentation-outline.md), [demo-run-sheet.md](demo-run-sheet.md)                                     |
| Partner contribution summary   | [partner-contribution.md](partner-contribution.md)                                                                             |

## Running the tests

```sh
pnpm install
pnpm test:unit       # core, web and autoscaler unit tests
pnpm test:coverage   # core tests with v8 coverage; HTML report in packages/core/coverage/
pnpm lint && pnpm typecheck && pnpm format:check
```

Running the app for the black-box cases: see [Run it locally](../../README.md#run-it-locally) in the main README.
