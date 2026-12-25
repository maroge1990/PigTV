# iPhone pop-ups and the Settings swipe (#674, #402, #678): FINAL, for the fix build after 1.35.0

**Base:** 1.34.0 + Sport (18) + player (18) + Settings (8): PigTV-Swift a7545b30, tree 9b4ce733; result tree b52c411e. The two
patches in notifications/patches-1.34.0-fixes were not in it (they clash with that base; none of their files is touched here).
No build numbers in the patches. Apply with `git am` in order.

| Patch | What changes | Cause, as measured |
|---|---|---|
| 0001 shared, #674 | The iPhone's sheet slides up, and down again | An offset inside `animation(_:body:)` is set at once, never animated (read on every frame, simulator) |
| 0002 shared, #402 | The page is blurred up under the status bar, iPhone and iPad | The opaque blur cuts the picture off at the page's frame, below the status bar |
| 0003 Settings, #678 | A sideways swipe across the iPhone's Settings menu opens nothing | A scroll view lets go of a pressed row only when it scrolls |

## Proof (GitHub, iPhone 17e and iPad)
Runs 51769528297 and 51788346746. Each fix's own test failed on the old code and passed on the new:
- #674, the slide test: old jumped in all three tries on the iPhone; new passed on the iPhone.
- #402, the strip test: old failed on iPhone and iPad; new passed on both. All of IPadPopUpMotionUITests passed too.
- #678, the swipe test (iPhone only): old opened "Sport"; new passed.
Fades and growing do animate through `animation(_:body:)`, only an offset jumps, so the iPad card needed no change.

**Corrected tests rerun:** two tests had failed through their own timing (read mid-slide; a stalled Mac) and were corrected.
In the GitHub thread's joined run on 1.35.0 with the other held fixes (26 Dec), all six PigPopUpSheetHostedTests passed first
time on iPhone 17e and iPad. The Apple TV part passed but for the release gate's own test,
which refuses a skip it doesn't know: the slide test's Reduce Motion skip. That line is now a plain check that Reduce Motion is
off (`python3 Tools/release-evidence.py skips` passes); it compiled on GitHub and all six passed again on iPhone 17e.

**Run first:** PigPopUpSheetHostedTests, GuidePhoneTests, SettingsPhoneTests (iPhone, iPad); TouchLayoutUITests (iPhone 17e, iPad);
IPadPopUpMotionUITests (iPad).

## Known, left
- On a very slow phone the 180 ms close could lose its last few points of travel.
- Only the Settings menu is fixed for #678; other iPhone pages of buttons were not checked.
- Full suites were not run on these patches alone.

## Reviews
Opus, two full rounds, no high open, then a narrow check of the later changes and the corrected tests: signed off. Codex has not seen it: second look after 30 Dec.

## On the phone and iPad, once released
1. iPhone: open a game, a recording and a hold menu: each slides up from the bottom and down again.
2. iPhone and iPad: with a pop-up open, the top edge behind the clock is blurred like the rest.
3. iPhone, Settings: swipe sideways across the rows: nothing opens; a tap still opens a row.

Trial branch: claude/project-thread-3cnmzh (never merged; not the hand-over).
