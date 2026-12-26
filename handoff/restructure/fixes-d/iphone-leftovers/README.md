# Leftovers from the iPhone screens (#579) and the undeleted download (#376), for 1.36.2. FINAL (refitted 26 Dec)

**Base:** final 1.35.0 (tree 98573411) + fix-builds sport 0001-0007, recordings 0001-0013, iphone-popups 0001-0003 = tree c8f8534b;
result tree ba68a4c4. No build numbers. `git am` in order. `release-evidence.py skips` and `test_impact_test.py` pass.

**Refit, 26 Dec:** 0002 clashed with recordings 0008 and 0009 in RecordingsData.swift. Both sides are kept. An independent Opus review of the
refit found no fault in the app code: the two still agree on what is deleted, kept or sent again. One new test could fail now and then
because of recordings 0008's extra read; corrected. Old code (tree c8f8534b, iPhone 17e, run 51864135364, 26 Dec 10:38 am
Sydney): all seven new tests failed, each for its own fault. New code: in the joined run held7 (tree a9366be9, all three devices), every test:
iPhone (2,535) and iPad (2,572) passed with nothing repeated. Apple TV (run 51859764031): 2,511 unit and
27 screenshot tests passed; of its screen tests 64 passed and 2 failed, neither on something these patches change by reading:
SettingsUITests/testSignOutConfirmsInsideItsRow passed on repeat; SportSeasonUITests (from fix-builds/sport) failed twice, 378 against
390 wide, most likely because sport 0007's new width check first measures the League filter while it is focused and drawn 3% larger.

| Patch | What changes |
|---|---|
| 0001 Recordings (downloads), #376 | A removed download's file that can't be deleted yet is tried again until it goes, also after a restart, with no leftover record needed. Only files no entry names |
| 0002 Recordings (left-over deletes), #579 | One that was kept is named even before the library loads; its words follow a newer change's instead of replacing them; a server that hangs holds up Record and Delete for 8 s, not 35 s each |
| 0003 Sport, #579 | A filter choice that arrives while the pop-up is up can be chosen; one that goes as it closes falls back to All |
| 0004 test only, #579 | The Sport header's check proves that the page moved |

## Proof before the refit, on tree 62252f29 (GitHub, iPhone 17e, run 51853879648, 26 Dec 9:25 am Sydney)
New code: 186 unit and hosted tests and SportHeaderPinUITests passed. Old code: all seven new tests failed, each for its own fault.
The joined run above covers the refitted version on all three devices.

## Every point of #579
- Fixed here: the filter (both ways), left-over deletes (title, own words, 8 s), the header test.
- Already settled in 1.35.0: a kept left-over delete says so; a failed Sign out no longer stays marked as signing out.
- Looks, LEFT AS THEY ARE (the coordinator's call, 26 Dec 6:48 am Sydney, not Mark's; either can be picked up later):
  1. In a narrow iPad window (two apps side by side) pop-ups are the iPad's cards, not sheets from the bottom (`PigPopUpSheet.swift`,
     `PadIdiom.isPad`; every pop-up, so it needs wide testing).
  2. When Search can't refresh results already on screen, the older ones stay and nothing says so (`LibrarySearch.swift`, `recheck`).
- Text size: the whole app uses fixed sizes, not only the Sport home, so it needs its own plan, not a fix here.
- Suggested not worth it: the Live games panel test (its background is attached to the box the test measures); reopening the booking
  in the unsaved-change test (nothing is sent without Save).

## Reviews
Opus, one full round (no high; two mediums and three lows, fixed) and a check of the fixes. Two lows left: a downloads folder that cannot
be listed at launch is swept at the next launch, as before; a left-over delete's "couldn't be removed", when joined to other words, stays
until the next action even if the delete turns out to have worked. **Codex after 30 Dec: 0001 first, it deletes files.**

Run on an iPhone (hosted, iOS only): SportListFilterHostedTests, RecordingDownloadsTests, RecordedDeleteTests; screen: SportHeaderPinUITests.
