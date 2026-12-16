# Demo run sheet

Only what's graded: the app running, one test executed, one defect, its fix and confirmation test. Both partners speak.

## Before recording

- Record before #83 is merged. App running from `main` (README, "Run it locally"), signed in, browser at http://localhost:5173.
- A garden `Test bed` with one planting and its journal started, open on screen.
- Terminal at the repo root with this ready to paste: `git switch fix/journal-entry-amounts && pnpm --filter @firstfrost/web test`
- PR #83 open in a second browser tab on **Files changed**.

## Script

| #   | Who     | On screen                                                                                                          | Say                                                                                                                                        |
| --- | ------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Rae     | The app, garden page with the journal open                                                                         | "This is FirstFrost running locally. [Partner] will show one of our black-box cases."                                                      |
| 2   | Partner | Kind: frost. Leave Low blank. Press **Add entry**. The list shows "low 0 °C, covered".                             | "Case BB-02: the low is required, so a blank box should give an error. Instead it saved a 0 °C frost. That's DEF-01, a Major defect. Rae?" |
| 3   | Rae     | PR #83, `entryForm.ts`                                                                                             | "The form turned the empty text into a number, and empty becomes zero. The fix keeps a blank box as missing."                              |
| 4   | Rae     | Terminal: paste the command. `5 passed`.                                                                           | "This is the confirmation test. It checks that a blank low now returns an error instead of zero. Back to you."                             |
| 5   | Partner | Refresh the page. Leave Low blank, press **Add entry**: "Enter the low in °C." Type `0`, add: "low 0 °C" is saved. | "Retest: the blank box is refused, and a real zero still saves. BB-02 passes and DEF-01 is closed."                                        |

## If you record separately

- Same browser, same window size, same zoom, and the same `Test bed` garden in both recordings.
- Rae records rows 1, 3 and 4; [Partner] records rows 2 and 5. Join them in that order.
- End each clip on the handoff line ("Rae?", "Back to you.") so the cuts land on a sentence.
