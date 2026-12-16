# Presentation outline

Each slide names who presents it. Both partners speak and both take part in the demo.

| #   | Slide                          | Presenter | Content                                                                                                                                                              |
| --- | ------------------------------ | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | FirstFrost: testing final      | Rae       | Project name, both names, course                                                                                                                                     |
| 2   | The application                | Rae       | What FirstFrost does; React, Node, Postgres, MongoDB; the four features under test                                                                                   |
| 3   | Test plan                      | Partner   | Objectives, scope (in and out), environment and tools, entry and exit criteria                                                                                       |
| 4   | Risks and approach             | Partner   | The five risks and their mitigations; the order: static → black-box → white-box → defects                                                                            |
| 5   | Static testing                 | Rae       | Manual review of `gardens.ts`: four findings. Automated: ESLint, tsc, Prettier, audit all clean; stricter run gave 21 warnings, rejected. Neither tool caught DEF-01 |
| 6   | Black-box testing              | Partner   | EP and BVA tables for the frost low; password boundaries; 8 cases with pass and fail counts                                                                          |
| 7   | White-box testing              | Rae       | Statement, branch and loop cases; coverage before and after (branches 72% → 89%); the unreachable `?? 0` branch                                                      |
| 8   | Defects                        | Partner   | DEF-01 (Major, High) and DEF-02 (Minor, Low): steps, expected, actual, status                                                                                        |
| 9   | AI-assisted testing            | Rae       | Three prompts and what each changed: what was accepted, revised and rejected                                                                                         |
| 10  | Demo                           | Both      | See [demo-run-sheet.md](demo-run-sheet.md)                                                                                                                           |
| 11  | Results and quality assessment | Partner   | Pass/fail totals, both defects fixed and retested, coverage, what remains open (SR-02, SR-03, the unreachable branch)                                                |
| 12  | What we'd do next              | Rae       | Component tests for the web forms, rounding frost entries to tenths, range messages for every journal field                                                          |

**Quality assessment for slide 11.** Validation is strong where the frost check is concerned: shared schemas, strict types and clean lint across 80 files. The weak spot was the journal form converting text to numbers on its own, which no static tool flagged and only an input-partition test found. After #83, both defects are fixed with tests that fail on the old code. Remaining risks are low: precision differences between frost entries and frost checks, and a few fields without plain-language messages.
