# Defect reports

| ID     | Title                                               | Severity | Priority | Status                    |
| ------ | --------------------------------------------------- | -------- | -------- | ------------------------- |
| DEF-01 | A blank frost low is saved as 0 °C                  | Major    | High     | Fixed in #83, retest open |
| DEF-02 | Frost journal entries show technical range messages | Minor    | Low      | Fixed in #83, retest open |

## DEF-01

**Title:** A blank frost low is saved as 0 °C

| Field              | Detail                                                                                                                                                                                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Related test       | Black-box BB-02 (equivalence partition EP-2, blank input)                                                                                                                                                                                                             |
| Environment        | Local stack from `main`; web at http://localhost:5173; Chrome or Firefox                                                                                                                                                                                              |
| Steps to reproduce | 1. Open a garden, press **Journal** on a planting, start a journal if needed. 2. In **Add an entry**, set Kind to `frost`. 3. Leave **Low (°C)** empty. 4. Press **Add entry**.                                                                                       |
| Code location      | `apps/web/src/pages/Garden.tsx`, `AddEntry`'s `entry()`: `const n = Number(amount)`, then `lowC: n`. `Number('')` is 0, which `EntryInput` accepts.                                                                                                                   |
| Expected           | An error asks for the low, and no entry is saved.                                                                                                                                                                                                                     |
| Actual             | The entry is saved and the journal shows "low 0 °C, covered". A frost night the gardener never measured becomes part of their record. The same conversion turns a blank harvest weight into 0, which the API then refuses with "Too small: expected number to be >0". |
| Severity           | **Major**: wrong data is stored without any warning, and gardeners read these entries back when deciding when to plant and cover crops.                                                                                                                               |
| Priority           | **High**: two clicks reproduce it, and every blank entry adds a false record.                                                                                                                                                                                         |
| Status             | Fixed in #83: the form keeps a blank box as missing and shows "Enter the low in °C." Confirmation test: `apps/web/src/pages/entryForm.test.ts`. Retest: BB-02.                                                                                                        |

## DEF-02

**Title:** Frost journal entries show technical range messages

| Field              | Detail                                                                                                                                                                                              |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Related test       | Manual review finding SR-01; black-box BB-04 and BB-06                                                                                                                                              |
| Environment        | Local stack from `main`; web at http://localhost:5173                                                                                                                                               |
| Steps to reproduce | As DEF-01, but type `-61` in **Low (°C)** and press **Add entry**.                                                                                                                                  |
| Code location      | `packages/core/src/gardens.ts` line 103: `lowC: z.number().min(-60).max(20)`, with no messages and the range written out instead of using `FORECAST_LOW_RANGE`.                                     |
| Expected           | No entry saved, and the same message as the frost check: "The low must be -60°C or warmer."                                                                                                         |
| Actual             | No entry saved, but the message is zod's default: "Too small: expected number to be >=-60". The frost check on the same page gives the plain message for the same value.                            |
| Severity           | **Minor**: wording only; the bad value is still refused.                                                                                                                                            |
| Priority           | **Low**: fix with other polish, or with DEF-01 since it is in the same flow.                                                                                                                        |
| Status             | Fixed in #83: `lowC` uses `FORECAST_LOW_RANGE` and the frost check's messages. Confirmation test: `packages/core/src/gardens.test.ts` (fails on `main`, passes with the fix). Retest: BB-04, BB-06. |

## Lifecycle

Found → logged here → fixed on its own branch with a confirmation test (#83) → CI green → merged → retested by the partner who ran the black-box cases → status set to **Closed** with the retest result.
