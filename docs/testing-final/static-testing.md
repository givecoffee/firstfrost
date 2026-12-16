# Static testing

## 1. Manual review: `packages/core/src/gardens.ts`

**Why this file.** It holds the zod schemas for gardens, plantings and journal entries. The web form and the API both validate with them, so a gap here reaches both. The review compared each field's rule with the same rule elsewhere in the code, mainly `FrostCheckInput` in `frost.ts`, which validates the same temperature range.

**Checklist used**

- Does each numeric field share its range with any other place that validates the same value?
- Does each rule have a message a gardener understands?
- Is the stored precision the same as in the database and the other schemas?
- Do defaults and `.partial()` behave as the comments say?

**Findings**

| ID    | Line(s) on `main` | Finding                                                                                                                                                                                             | Recommended correction                                   | Status                                                                     |
| ----- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------- |
| SR-01 | 103               | The frost entry's `lowC` writes `-60` and `20` again instead of using `FORECAST_LOW_RANGE`, and has no messages. Out-of-range values show zod's wording ("Too small: expected number to be >=-60"). | Use `FORECAST_LOW_RANGE` and the frost check's messages. | Fixed in #83 ([DEF-02](defect-reports.md#def-02))                          |
| SR-02 | 103               | The frost entry's `lowC` is not rounded to tenths. `FrostCheckInput` rounds, so -2.37 is stored as -2.4 for a check and -2.37 in a journal.                                                         | Apply the same `Math.round(v * 10) / 10` transform.      | Open, deferred: no wrong result shown to users; would change stored values |
| SR-03 | 89, 99            | `liters` and `grams` have no custom messages for their ranges either.                                                                                                                               | Add plain-language messages like the frost check's.      | Open, deferred (Minor); blank values handled in #83                        |
| SR-04 | 46–62             | `PlantingPatch` is built from the bare fields so a patch of one field doesn't reset the others to their defaults. Checked against zod's `.partial()` behaviour: correct as written.                 | None.                                                    | Confirmed, no change                                                       |

**Evidence of correction.** Pull request #83 changes line 103 to reuse `FORECAST_LOW_RANGE` with the frost check's messages. Its test `packages/core/src/gardens.test.ts` fails on `main` ("expected number" wording) and passes on the fix branch.

## 2. Automated static analysis

All commands were run from the repository root.

| Tool                                                                                                                 | Command                          | Scope               | Result                      |
| -------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ------------------- | --------------------------- |
| Prettier 3                                                                                                           | `pnpm format:check`              | Whole repo          | All matched files formatted |
| ESLint 10, `@eslint/js` recommended + typescript-eslint `strictTypeChecked` and `stylisticTypeChecked` + react-hooks | `pnpm lint` (`--max-warnings 0`) | 80 TypeScript files | 0 errors, 0 warnings        |
| TypeScript 6 (`strict`)                                                                                              | `pnpm typecheck`                 | 5 packages          | 0 errors                    |
| pnpm audit                                                                                                           | `pnpm audit --audit-level low`   | All dependencies    | No known vulnerabilities    |

The project's own gates are clean because CI already blocks any change that fails them. To look for issues those gates allow, one exploratory run added two stricter typescript-eslint rules:

```sh
npx eslint apps/web/src packages/core/src \
  --rule '{"@typescript-eslint/strict-boolean-expressions":"warn","@typescript-eslint/switch-exhaustiveness-check":"warn"}'
```

**Result: 21 warnings, all `strict-boolean-expressions`**, none from `switch-exhaustiveness-check`.

| File                              | Warnings |
| --------------------------------- | -------- |
| `apps/web/src/pages/Garden.tsx`   | 8        |
| `apps/web/src/pages/AuthForm.tsx` | 5        |
| `apps/web/src/pages/Gardens.tsx`  | 4        |
| `apps/web/src/pages/Forecast.tsx` | 3        |
| `apps/web/src/pages/Admin.tsx`    | 1        |
| `apps/web/src/App.tsx`            | 1        |

**Finding AS-01.** Every warning is an optional error string used to decide whether to render it, for example `{errors.form && <p className="form-error">…</p>}`. An empty or missing string renders nothing, which is the intended behaviour.

**Recommended correction:** none. Adopting the rule would add 21 `!= null` checks that change no behaviour. **Status: rejected, rule not adopted.**

**What the tools missed.** Neither run flagged [DEF-01](defect-reports.md#def-01). `Number(amount)` turning a blank box into 0 is valid, well-typed code; only a test of the behaviour (black-box case BB-02) shows it is wrong. This is the main lesson of the static pass: the gates catch type and style problems, not wrong conversions of user input.
