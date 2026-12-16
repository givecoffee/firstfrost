# Black-box testing

Two techniques: **equivalence partitioning (EP)** and **boundary value analysis (BVA)**, applied to two inputs from their stated rules only.

## 1. Inputs and their rules

| Input                             | Where in the app                                                              | Rule                                                                     |
| --------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Frost journal entry, **Low (°C)** | Gardens → a garden → a planting's **Journal** → **Add an entry**, Kind: frost | Required. A number from -60 to 20 °C, the same range as the frost check. |
| Registration **Password**         | **Sign up** (/register)                                                       | 12 to 128 characters.                                                    |

## 2. Test design

### Equivalence partitions: Low (°C)

| Partition | Class              | Representative | Expected                             |
| --------- | ------------------ | -------------- | ------------------------------------ |
| EP-1      | Valid: -60 to 20   | -3             | Entry saved, shows "low -3 °C"       |
| EP-2      | Invalid: blank     | (empty)        | Error under the field, nothing saved |
| EP-3      | Invalid: below -60 | -75            | "The low must be -60°C or warmer."   |
| EP-4      | Invalid: above 20  | 35             | "The low must be 20°C or colder."    |

### Boundary values: Low (°C), two-value BVA with a 1 °C step

| Edge  | Just outside | On the edge |
| ----- | ------------ | ----------- |
| Lower | -61          | -60         |
| Upper | 21           | 20          |

### Equivalence partitions and boundaries: Password length

| Partition | Class             | Boundary values tested |
| --------- | ----------------- | ---------------------- |
| EP-5      | Invalid: under 12 | 11                     |
| EP-6      | Valid: 12 to 128  | 12                     |

## 3. Test cases

Initial run on 2026-12-16 in Chrome at https://firstfrost.app before #83 merged. BB-01 through BB-06 used a basil planting in the outdoor garden `Test bed`.

| ID    | Technique | Input                                                | Expected result                                                  | Actual result                                                                                                 | Status |
| ----- | --------- | ---------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------ |
| BB-01 | EP-1      | Low `-3`, Covered ticked                             | Entry added; the list shows "low -3 °C, covered"                 | Saved “low -3 °C, covered”.                                                                                   | Pass   |
| BB-02 | EP-2      | Low left blank, Covered ticked                       | An error under Low asks for the low; no entry is added           | Saved “low 0 °C, covered” without an error (DEF-01).                                                          | Fail   |
| BB-03 | BVA       | Low `-60`                                            | Entry added; shows "low -60 °C"                                  | Saved “low -60 °C, uncovered”.                                                                                | Pass   |
| BB-04 | BVA       | Low `-61`                                            | No entry added; the message says the low must be -60°C or warmer | No entry added. “Check the highlighted fields.” Low showed “Too small: expected number to be >=-60” (DEF-02). | Fail   |
| BB-05 | BVA       | Low `20`                                             | Entry added; shows "low 20 °C"                                   | Saved “low 20 °C, uncovered”.                                                                                 | Pass   |
| BB-06 | BVA       | Low `21`                                             | No entry added; the message says the low must be 20°C or colder  | No entry added. “Check the highlighted fields.” Low showed “Too big: expected number to be <=20” (DEF-02).    | Fail   |
| BB-07 | BVA, EP-5 | Register with an 11-character password `abcdefghijk` | Not registered; "Password must be at least 12 characters."       | Reported pass for the 11-character password check.                                                            | Pass   |
| BB-08 | BVA, EP-6 | Register with a 12-character password `abcdefghijkl` | Account created and signed in                                    | Signup completed. The dashboard showed “Signed in as” and a Gardens link.                                     | Pass   |

## 4. How to run them

1. Start the app as in the main README's [Run it locally](../../README.md#run-it-locally), and open http://localhost:5173.
2. **BB-07, BB-08:** press **Sign up** (http://localhost:5173/register). Use a new email each time, for example `bb07@example.com` and `bb08@example.com`. Stay signed in after BB-08.
3. **Setup for BB-01 to BB-06:** **Gardens** → **Add a garden**, name it `Test bed`, kind outdoor. Open it, add a planting (any crop), press **Journal** on that planting, then **Start a journal**.
4. In **Add an entry**, set **Kind** to `frost`. For each case, type the input into **Low (°C)** (clear it first), leave the note empty, press **Add entry**, and record what you see.
5. Record any case that fails as a defect in [defect-reports.md](defect-reports.md), or note the defect it matches.

## 5. Retest after the fix (#83)

Switch to the fix with `git switch fix/journal-entry-amounts` (or pull `main` once #83 is merged), restart `pnpm dev:web`, and run these again.

Retested on https://firstfrost.app on 2026-12-16. The basil journal stayed at five entries throughout.

| ID    | Defect | Actual result after the fix                            | Status |
| ----- | ------ | ------------------------------------------------------ | ------ |
| BB-02 | DEF-01 | No entry saved. “Enter the low in °C.”                 | Pass   |
| BB-04 | DEF-02 | No entry saved. “The low must be -60°C or warmer.”     | Pass   |
| BB-06 | DEF-02 | No entry saved. “The low must be 20°C or colder.”      | Pass   |
