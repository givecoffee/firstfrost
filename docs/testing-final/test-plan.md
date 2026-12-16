# Test plan

## 1. Objectives

- Confirm that the input rules gardeners rely on (frost lows, harvest weights, passwords) accept every valid value and refuse every invalid one with a message a gardener understands.
- Confirm that the frost-risk rule flags exactly the growing plantings whose crop minimum is at or above the forecast low, in the right order.
- Raise statement and branch coverage of the shared core package, and record what stays uncovered and why.
- Find, report, fix and retest at least two real defects.

## 2. Scope

**In scope**

| Area                       | Code                                             | Techniques                           |
| -------------------------- | ------------------------------------------------ | ------------------------------------ |
| Journal entry form         | `apps/web/src/pages/Garden.tsx` (`AddEntry`)     | Black-box (EP, BVA), defect fix      |
| Journal entry schema       | `packages/core/src/gardens.ts` (`EntryInput`)    | Manual review, black-box, unit tests |
| Frost-risk rule            | `packages/core/src/frost.ts` (`assessFrostRisk`) | White-box (statement, branch, loop)  |
| Form error mapping         | `packages/core/src/auth.ts` (`fieldErrors`)      | White-box (statement, branch, loop)  |
| Registration password rule | `packages/core/src/auth.ts` (`RegisterSchema`)   | Black-box (BVA)                      |
| Whole repository           | ESLint, tsc, Prettier, `pnpm audit`              | Automated static analysis            |

**Out of scope**: load balancing, autoscaling, container images, observability and the live server. Those have their own QA scripts from earlier coursework (`scripts/*-qa.sh`) and are not retested here.

## 3. Test environment and tools

| Item            | Detail                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------- |
| Runtime         | Node 26, pnpm 10.28                                                                         |
| Services        | Docker Compose: Postgres, MongoDB, RabbitMQ, Valkey (`compose.dev.yaml`)                    |
| App under test  | `pnpm dev:api`, `pnpm dev:worker`, `pnpm dev:web` at http://localhost:5173                  |
| Browser         | Chrome or Firefox, DevTools Network tab open                                                |
| Unit tests      | Vitest 5.1                                                                                  |
| Coverage        | `@vitest/coverage-v8` 5.1                                                                   |
| Static analysis | ESLint 10 with typescript-eslint strict type-checked rules, tsc 6, Prettier 3, `pnpm audit` |
| Defect tracking | [defect-reports.md](defect-reports.md) and GitHub pull requests                             |
| CI              | GitHub Actions `ci.yml`: format, lint, typecheck, unit tests, build, integration            |

## 4. Approach

1. **Static testing.** Manual review of `packages/core/src/gardens.ts` against the frost check's rules in `frost.ts`. Automated runs of the project's ESLint, tsc and Prettier gates and a dependency audit, plus one exploratory run with two stricter ESLint rules.
2. **Black-box testing.** Equivalence partitioning and boundary value analysis on the frost journal "Low (°C)" field and the registration password length. Cases run by hand in the browser from the written steps, without reading the code.
3. **White-box testing.** Vitest cases designed from the code of `assessFrostRisk` and `fieldErrors` for statement, branch and loop coverage, measured with v8 coverage before and after.
4. **Defect management.** Each failing case or review finding is logged with an ID, fixed on its own branch with a confirmation test, and retested by the partner who found it.
5. **AI-assisted testing.** Three focused prompts: partition and boundary design, branch-coverage gap analysis, defect triage. Every answer is checked against the code before anything is kept.

## 5. Risks

| Risk                                                             | Likelihood | Impact | Mitigation                                                              |
| ---------------------------------------------------------------- | ---------- | ------ | ----------------------------------------------------------------------- |
| Local stack fails to start on a partner's machine                | Medium     | High   | README setup steps; unit tests need no services; record on one machine  |
| The form and API disagree because each converts input separately | Medium     | High   | Test the form's conversion and the shared schema separately             |
| Coverage numbers read as quality on their own                    | Medium     | Medium | Report uncovered lines with reasons; pair coverage with black-box cases |
| AI suggestions that are wrong or untestable                      | Medium     | Medium | Run or read every suggestion against the code; record what was rejected |
| Recording runs over the time limit                               | High       | Medium | Demo run sheet limited to graded items, commands prepared in advance    |

## 6. Entry and exit criteria

**Entry**

- `main` builds, and `pnpm format:check`, `pnpm lint`, `pnpm typecheck` and `pnpm test:unit` pass.
- The local stack starts and a test account can be registered.
- Black-box cases are written with expected results before they are run.

**Exit**

- Every black-box case has an actual result and a pass or fail status.
- At least four white-box tests pass and the coverage report is saved.
- Every defect is fixed and retested, or deferred with a written reason.
- CI is green on every merged pull request.

## 7. Deliverables

Test plan (this file), static testing report, black-box design and cases, white-box tests and coverage report, defect reports, AI prompt log, presentation outline, demo run sheet and partner contribution summary. All are listed in [README.md](README.md).
