# White-box testing

Tests designed from the code of two functions in the shared core package, written with Vitest and measured with v8 coverage.

- Test file: [`packages/core/src/whitebox.test.ts`](../../packages/core/src/whitebox.test.ts) (10 test cases)
- Run: `pnpm test:coverage`
- Report: [coverage-report.txt](coverage-report.txt); HTML at `packages/core/coverage/index.html` after a run

## 1. Code under test

**`assessFrostRisk(gardenKind, lowC, plantings)`** in `frost.ts`, numbered for the matrix below:

| #   | Code                                                        | Kind              |
| --- | ----------------------------------------------------------- | ----------------- |
| S1  | `const low = tenths(lowC)`                                  | Statement         |
| D1  | `if (gardenKind !== 'outdoor')` true → early return (S2)    | Decision          |
| D2  | `if (gardenKind !== 'outdoor')` false → continue            | Decision          |
| L1  | `plantings.filter(status === 'growing')`                    | Loop              |
| D3  | `minTempC !== null && low <= tenths(minTempC)` true         | Decision (filter) |
| D4  | Same predicate false                                        | Decision (filter) |
| L2  | `.map(...)` over plantings at risk (S3: build each result)  | Loop              |
| D5  | Sort: margins differ, `b.marginC - a.marginC` decides       | Decision          |
| D6  | Sort: margins equal, `a.crop.localeCompare(b.crop)` decides | Decision          |
| S4  | Final `return`                                              | Statement         |

**`fieldErrors(error)`** in `auth.ts`:

| #   | Code                                                 | Kind     |
| --- | ---------------------------------------------------- | -------- |
| F1  | `for (const issue of error.issues)`                  | Loop     |
| F2  | `issue.path[0] ?? 'form'`: path has a first element  | Decision |
| F3  | `issue.path[0] ?? 'form'`: empty path → `'form'`     | Decision |
| F4  | `out[key] ??= message`: key not set yet → assign     | Decision |
| F5  | `out[key] ??= message`: key already set → keep first | Decision |

## 2. Test cases

| Test case (in `whitebox.test.ts`)                                                | Technique    | Covers                   | Expected                                                   |
| -------------------------------------------------------------------------------- | ------------ | ------------------------ | ---------------------------------------------------------- |
| runs every statement on the outdoor path, including the map and the final return | Statement    | S1, D2, L1, D3, S3, S4   | One planting flagged with margin 1                         |
| runs the early return for a sheltered garden                                     | Statement    | S1, D1, S2               | `sheltered: true`, nothing checked                         |
| takes the false side of the risk check for every planting                        | Branch       | D4                       | `checked: 3`, `atRisk: []`                                 |
| breaks a tie in margin with the crop name (the right side of \|\|)               | Branch       | D5, D6                   | Basil, Tomato (both margin 10), then Pea                   |
| handles zero plantings                                                           | Loop         | L1, L2 zero times        | `checked: 0`, nothing at risk                              |
| handles one planting                                                             | Loop         | L1, L2 once              | `checked: 1`, one at risk                                  |
| handles many plantings                                                           | Loop         | L1 25 times, L2 13 times | `checked: 25`, 13 at risk                                  |
| returns an empty object when there are no issues                                 | Loop         | F1 zero times            | `{}`                                                       |
| maps one issue to its field                                                      | Branch, Loop | F1 once, F2, F4          | `{ password: 'Password must be at least 12 characters.' }` |
| keeps the first message per field and files a pathless issue under "form"        | Branch, Loop | F1 many, F3, F5          | `{ password: 'Too short' }`, then key `form`               |

## 3. Results

```
packages/core:  Test Files  5 passed (5)
                Tests      34 passed (34)   (24 existing + 10 new)
```

| Coverage (core package) | Before | After  |
| ----------------------- | ------ | ------ |
| Statements              | 89.47% | 97.36% |
| Branches                | 72.22% | 88.88% |
| Functions               | 84.21% | 94.73% |
| Lines                   | 88.73% | 97.18% |

`auth.ts` went from 0% branch coverage to 100%, and `frost.ts` from 75% to 87.5%.

## 4. What is still uncovered, and why

| Line                  | Reason                                                                                                                                                                                         | Action                                                                                  |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `frost.ts` 92, `?? 0` | **Unreachable.** The filter before the map already drops crops whose minimum is `null`, so the fallback `0` can never be used. Found by the coverage report and confirmed by reading the code. | Recommended: narrow the type in the filter and remove the fallback. Open, low priority. |
| `gardens.ts` 62       | The `.refine` on `PlantingPatch` that refuses an empty patch. Not reached by core's unit tests; outside these two functions.                                                                   | Possible follow-up test.                                                                |
| `config.ts` 25        | One branch of a config default. Not reached by core's unit tests; outside these two functions.                                                                                                 | None needed.                                                                            |
| `browser.ts` 10       | A browser-only re-export with no logic.                                                                                                                                                        | None needed.                                                                            |

## 5. Confirmation tests for the defects

These live with the fix in #83, not in this file:

- `apps/web/src/pages/entryForm.test.ts`: a blank frost low returns an error instead of a body with `lowC: 0` (DEF-01).
- `packages/core/src/gardens.test.ts`: a frost entry of -61 gets the same message as the frost check (DEF-02). Fails on `main`, passes on the fix branch.
