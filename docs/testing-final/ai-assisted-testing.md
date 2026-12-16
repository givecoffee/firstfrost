# AI-assisted testing

Three focused prompts, each sent to Claude in a fresh conversation with only the context listed, asking for a plain-text answer. Every answer was checked against the code, the coverage report or a test run before anything was kept.

| #   | Testing activity                                              | Result used in                                                                                               |
| --- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 1   | Black-box design: partitions and boundaries for the frost low | [black-box-testing.md](black-box-testing.md), DEF-01, DEF-02                                                 |
| 2   | White-box: branch and loop coverage gaps                      | [`whitebox.test.ts`](../../packages/core/src/whitebox.test.ts), [white-box-testing.md](white-box-testing.md) |
| 3   | Defect triage: severity, priority, root cause, fix layer      | [defect-reports.md](defect-reports.md), #83                                                                  |

## 1. Equivalence partitions and boundary values

**Activity:** black-box test design for the frost journal entry's "Low (°C)" field.

**Context provided:** `EntryInput` from `packages/core/src/gardens.ts` (the journal entry schemas), `FORECAST_LOW_RANGE` and `FrostCheckInput` from `packages/core/src/frost.ts`, and the `AddEntry` form's `entry()` function from `apps/web/src/pages/Garden.tsx`, pasted below the prompt under "Attached context".

**Complete prompt:**

```text
Act as a senior QA engineer designing black-box tests for a TypeScript web app's input validation.

Context: the attached code is the shared zod schema for planting journal entries (EntryInput), the frost check schema (FrostCheckInput) that validates the same temperature range, and the React form function that turns the "Add an entry" form fields into the request body. The form and the API share EntryInput, so whatever the schema accepts is saved.

Task: for the frost entry's "Low (°C)" field only:
1. List the equivalence partitions (valid and invalid), including how the form converts what the user types before validation.
2. List the boundary values to test with two-value boundary analysis for each edge of the valid range.
3. For each partition and boundary, give one concrete input, the expected result a gardener should see, and what the current code will actually do, based only on the attached code.
4. Flag any place where the form's conversion or the schema's behaviour contradicts the frost check's handling of the same range.

Format: a partitions table, a boundary table, then a numbered list of discrepancies. Do not invent behaviour that the attached code does not show; say "cannot tell from the code" where that applies.

Answer from the attached context only.
```

**How the response was used:** it returned a partitions table, a boundary table and five discrepancies. Its first discrepancy, that `Number('')` turns a blank box into 0 and the schema accepts it, was checked by parsing `{ kind: 'frost', lowC: Number('') }` with `EntryInput` (accepted, `lowC: 0`) and became DEF-01. Its fourth, the missing messages, matched manual review finding SR-01 and became DEF-02.

| Accepted                                                                                                                                                                                                                                | Revised                                                                                                                                                                                                                                                             | Rejected                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Partitions valid, blank, below -60 and above 20 (EP-1 to EP-4). Boundaries -61, -60, 20, 21. The blank-to-0 discrepancy (DEF-01). The missing-messages discrepancy (DEF-02). The no-rounding discrepancy, logged as SR-02 and deferred. | It used a 0.1 °C step (-60.1, 20.1); we used a 1 °C step so the partner can type each case quickly. It could not tell the input's type; the form uses `type="number"`, so text the browser can't read arrives as blank and falls into the same partition as DEF-01. | Testing `1e1` and `0x0A`: a number input doesn't accept hex, and exponent input is not a gardener's case. The "leftover amount after switching kind" partition: the value stays visible in the same box, so the gardener sees what will be sent. |

## 2. Branch and loop coverage gaps

**Activity:** white-box test design for `assessFrostRisk` and `fieldErrors`.

**Context provided:** `assessFrostRisk` and its `tenths` helper from `frost.ts`, `fieldErrors` from `auth.ts`, all of `units.ts`, the test titles from `frost.test.ts` and all of `units.test.ts`.

**Complete prompt:**

```text
Act as a senior software engineer reviewing unit test coverage with white-box techniques.

Context: the attached TypeScript functions are from the shared core package of a garden app (assessFrostRisk, fieldErrors, formatTemperature and the conversions), with the titles of the existing Vitest tests for each file.

Task:
1. For each function, list every statement group, every decision outcome (each side of each if, ternary, ??, ??=, filter predicate, sort comparator tie-break and early return) and every loop, numbered.
2. Mark each item as covered or not covered by the existing tests, judging from the test titles and bodies shown.
3. For loops, state the iteration counts worth testing (zero, one, many) and which are already covered.
4. Propose the smallest set of new Vitest test cases that reaches 100% statement and branch coverage for fieldErrors and formatTemperature, and adds zero/one/many loop tests for fieldErrors and assessFrostRisk. Give each case as: name, input, expected output, which numbered items it covers.

Keep the cases independent and deterministic. Do not propose tests for behaviour that the attached code does not have.

Answer from the attached context only.
```

**How the response was used:** it numbered every decision outcome and loop, marked `fieldErrors` as entirely untested and `formatTemperature` as already complete, and proposed five cases. The coverage run before the new tests confirmed both claims: `auth.ts` at 0% branch coverage, `units.ts` at 100%.

| Accepted                                                                                                                                                                                                                                                                                                               | Revised                                                                                                                                                                                                                                                                                                                                   | Rejected                                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| The tie-break case (two crops with equal margins) and the all-false case for `assessFrostRisk`. Zero, one and many issue cases for `fieldErrors`. Its note that `?? 0` on line 92 can never run: the coverage report shows that exact branch uncovered, so it is recorded as an open finding instead of a forced test. | It built `ZodError`s by hand with custom issues; we produced them from real schemas (`RegisterSchema` and a small password schema) so the tests use the same errors the app sees. We added explicit statement and zero/one/many loop cases for `assessFrostRisk`, which it judged already covered, so each technique has a labelled test. | Testing negative zero in locales that use the U+2212 minus sign: real, but `formatTemperature` is outside this project's scope; noted only. |

## 3. Defect triage

**Activity:** defect management: severity, priority, root cause, where to fix, and which defect to show in the demo.

**Context provided:** the two draft findings (steps, what the code does, the exact messages seen) and one paragraph on what journal frost entries are used for.

**Complete prompt:**

```text
Act as a senior QA lead triaging two findings from a testing project before they are filed as defect reports.

Context: the attached notes describe two findings in a garden and frost-tracking web app, with the relevant code behaviour and the product context.

For each finding:
1. Say whether it is a defect, and why, in one or two sentences.
2. Assign severity (Critical, Major, Minor, Trivial) based on impact on the user's data and decisions, and priority (High, Medium, Low) based on how soon it should be fixed, with a one-line justification for each.
3. Identify the root cause at the code level.
4. Recommend the smallest correct fix and where it belongs (form, shared schema or API), explaining why that layer.
5. Describe one regression test that would fail before the fix and pass after it.

Then say which of the two is the better candidate to demonstrate live in a short recorded demo, and why. Keep each finding under 200 words.

Answer from the attached context only.
```

**How the response was used:** its severity and priority went into the defect reports as given, with its reasons. Its fix layers were followed: the form for DEF-01, because only the form can tell a blank box from a typed 0; the shared schema for DEF-02, so the API's messages change too. It chose DEF-01 for the demo because the wrong entry is visible on screen.

| Accepted                                                                                                                                                                                                                                                                     | Revised                                                                                                                                                                                                                                   | Rejected |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Major/High for DEF-01 and Minor/Low for DEF-02. Root causes and fix layers. DEF-01 as the demo defect. Its warning that once blanks are caught, a missing value reaching the schema would still show zod's wording: the fix adds "Enter the low as a number." to the schema. | It suggested a form test that checks no request is sent. The web app has no DOM test setup, so the body builder moved into `entryForm.ts` and is tested as a plain function with the same assertion: blank gives an error, not `lowC: 0`. | Nothing. |
