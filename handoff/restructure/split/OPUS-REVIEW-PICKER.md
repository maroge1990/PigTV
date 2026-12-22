# Adversarial review: area-based UI suite selector (c621418f, with 933c80e9)

**Verdict: needs-attention. Do not replace the coverage map with the area choice as it stands.** Merging it is harmless today, because mac-gate.sh never passes `--areas`.

What was run: real `select --areas` and `compare` calls on synthetic commits in /tmp/review-a (base 48117b0e). No Xcode here, so "would fail" is read from the suite's assertions and a search of the unit tests. It was not executed.

## HIGH 1: a change in an area does not run the suites of the areas that USE it
`Tools/test-impact.py:400-410` (`area_map`), `:252` (`_plan_one`); `Tools/test-areas.json`.

The selector parses each area's `uses` list from Package.swift (`manifest_areas`, :367) but uses only its keys, to check names. A change in area X runs only the suites that list X by hand. The package comment says a change "can only reach the areas that use it, which is what the area test runs rely on", but those dependents are not selected. The split also put code drawn by one feature in another feature's folder, so the "asserts, not runs through" rule fails in practice.

Each fault below is one line. The current map runs the suite that asserts it; the area choice skips it.

**(a) Apple TV sign-in fields disabled.** `SportUI/DetailComponents+SportUI.swift:224` (`pigField`, used by SettingsUI/SignInView.swift:124,237,244), tvOS branch, add `.disabled(true)`:
```
$ python3 Tools/test-impact.py compare --base HEAD~1
tvos: the map runs 33, the areas 23
  not run by area: OfflineUITests (no server: countdown, then sign-in)
  not run by area: SignInUITests (sign-in steps)
```
`SignInUITests.testEachStepChangeFocusesItsFirstControl` needs those fields to take focus. The table gives it `["SettingsUI"]` only. Unit tests mention `pigField` only in a source-style scan. Of the other `pigField` users, the Settings › Sport name search is only checked to exist (`SettingsSportPopUpsUITests:213`), which a disabled field still passes, and the TV Search suites use the system search field. So I found no selected suite that would fail: users could not sign in on the TV and the gate would pass.

**(b) Status column blank on every sport row.** `PlayerUI/SportSkeletonViews+PlayerUI.swift:189`, `Text(status.text)` -> `Text("")`:
```
tvos: the map runs 6, the areas 11
  not run by area: SportFitUITests, SportPagesUITests
iphone: the map runs 9, the areas 4
  not run by area: SportFitUITests, SportTouchSkeletonUITests
ipad: the map runs 16, the areas 8
  not run by area: SportFitUITests, SportTouchSkeletonUITests
```
(suite descriptions trimmed here and below) `SportPagesUITests:425` asserts "R3 3:20" in that row's label. No unit test refers to `SportSkeletonRowLabel`, and no other UI suite asserts that text. The sport row, badge, metrics and iPad sport page layout all live in PlayerUI/PlayerCore; no pure Sport suite names Player.

**(c) Guide hold menu item renamed.** `SportUI/ProgrammeMenu+SportUI.swift:39`, id `schedule` -> `channelSchedule`:
```
tvos: the map runs 12, the areas 23
  not run by area: GuideGridNavigationUITests, GuidePagesUITests
iphone: the map runs 7, the areas 11
  not run by area: PhoneGuideFilterUITests
```
`GuidePagesUITests.testChannelScheduleOpensTheChannelCard` looks for `menu.schedule`. No unit test asserts that id. The Guide's hold menu is defined in SportUI, yet no Guide-only suite names SportUI. Here the area choice runs nearly twice as many TV suites and still misses the right ones.

**Scale**
- 102 of the 190 files in the 11 feature areas have at least one suite that the map runs and the area choice skips (suites whose recording failed are left out). Running through a file is not proof of asserting it, so this is an upper bound.
- TV suites selected, now -> if dependents were included (of 45): PlayerCore 12->43, PlayerUI 12->43, SearchCore 6->43, GuideCore 20->43, RecordingsCore 18->43, SportCore 32->43, SportUI 32->41, RecordingsUI 18->32, GuideUI 20->26, SearchUI 6->6, SettingsUI 11->11.
- So the safe rule saves almost nothing except in SearchUI, SettingsUI and GuideUI. Most of the apparent saving comes from the unsafe skips.

**Impact.** The later checks do not cover all three devices: the Cloud plan is iPhone only, and `test.sh all` (Mac upload) runs on the Apple TV. No release tier runs the whole iPad set.

**Fix.** Select by dependents: a suite runs when the changed area is in the transitive `uses` closure of the areas it names. To get the saving back, either move cross-feature parts (`X+Area.swift` used by another feature) into a shared area, or run the union of the area choice and the map. Add a test on the real table for each case above.

## HIGH 2: `ReturnFromBackgroundUITests` asserts the Settings page but does not name SettingsUI
`Tools/test-areas.json:300`; `PigTVUITests/ReturnFromBackgroundUITests.swift:40,103,113`.

The test goes to Settings, backgrounds the app and requires Settings to still be shown (on iPad through `settings.menu.about`). The table lists Sport and Guide only. Dependents (HIGH 1) would not fix this, because SettingsUI is above both. Changing the menu ids in `SettingsUI/SettingsView.swift`:
```
tvos: the map runs 27, the areas 9    not run by area: ReturnFromBackgroundUITests
iphone: the map runs 13, the areas 4  not run by area: ReturnFromBackgroundUITests
ipad: the map runs 21, the areas 5    not run by area: ReturnFromBackgroundUITests
```
Impact: it is the only suite that checks a Settings page survives the background. Other suites would probably catch this particular rename; they would not catch a fault that appears only on return.
**Fix:** add `SettingsUI`. I compared every dotted accessibility id in the suites with the area that defines it. This was the only other clear direct omission besides (c); `StagingSportTVUITests` also uses sign-in and Settings ids, but only runs against the rig.

## MEDIUM 1: nothing checks that a table entry is complete
`Tools/test_impact_test.py:404-424`.

The test needs only one suite somewhere to name both sides of a crossing, and the four or so "every tab" suites satisfy all of them. I removed each of the 242 suite-area entries one at a time: the check failed for **0**. I then emptied every suite except TouchLayout, TabSwitch, TabPush and PageHeaderPlacement: still green. A typo, a bad merge, or a new test method that crosses into another area silently becomes an unsafe skip.
**Fix:** check each suite against evidence, such as ids asserted against the defining area plus the last coverage recording, with a written reason for each exception.

## MEDIUM 2: it still depends on the map it is meant to replace
`Tools/test-impact.py:448` (base), `:408` (skip list), `:304`.

- **No map, no `--base`:** every suite on every device. That is safe, but there is no saving.
- **No map, with `--base`:** `PIGTV_SKIPOK_*` is empty and iPad suites are selected for the TV and iPhone. test.sh then fails the gate ("left no pass (skipped only)").
- **Map kept, base moved per push:** an old "skip" becomes permanent. I removed the iPad `XCTSkip` from `SportHeaderPinUITests` in one commit and changed SportUI in the next:
```
own commit: 1 (selected)   next push, base HEAD~1: 0   base before both: 1
```
The suite now runs on iPad, but no later SportUI change selects it there.

Today the base is the map's commit, 52 commits back, and that range includes Package.swift, so `select --areas` currently returns "full" everywhere.
**Fix:** put per-device skips in the area table (or derive them), and define the base as the last commit whose gate passed. Never use HEAD~1 or an unverified base.

## LOW: the wrong reason is printed when the base is unusable
`Tools/test-impact.py:464-466`. A bad or non-ancestor `--base` runs everything (correct) but reports "no test impact map (record one...)", which sends the reader to an hours-long recording.
**Fix:** report the base problem.

## Tried and found safe
- **Runs everything:** PigTV/ target file, asset catalogue, project file beyond build numbers, plist, Package.swift, renamed area folder, JSON resource in an area, non-ASCII file name, UI helper, area table edited or broken, bad base, newer (non-ancestor) base.
- **Selects correctly by its own rule:** new file, deleted file, file moved between areas (both sides), merge commit from the true base, untracked file with `--worktree`.
- **Unit tests** are not narrowed: the changed tier always runs all of them.
- **Notifications:** the app-wide "close covers" one is defined and posted in shared areas, which run everything.
- **Suite list:** every gate suite is in the table. The 39 selector tests pass.

## Is it fit to replace the map?
No. On these faults it is weaker than the map, and sometimes slower too. Before switching:
1. Fix both highs, then review every entry against evidence.
2. Run both selectors on every push for a period, running the union. Explain each "not run by area" line; any suite that fails there blocks the switch.
3. Plant faults on the Mac and require the area choice alone to turn red on the right device.
4. Decide the base and the skip list without the map.
5. Keep a full run on all three devices before a release, iPad included.

Planted faults to use: (a), (b) and (c) above, plus:
- `settingsFirstFocus` never focusing (SportUI). The area choice skips GuideCategoriesUITests, which the map runs; SettingsUITests is still selected.
- `GuideDayStrip.playPauseTarget` two hours late (SportCore). The area choice skips GuideGridNavigationUITests; a unit test does catch this one, so it tests the selector only.
- Settings lost on return from the background (SettingsUI).
- `SportPadPageLayout` too wide on iPad (PlayerUI), for SportFitUITests and SportTouchSkeletonUITests.

## Not checked
- Nothing was compiled or run on a simulator.
- Not every suite was read in full: about 20 were read in part or whole, the rest only by the id comparison.
- Environment values, launch arguments and UserDefaults keys were not traced across areas one by one.
- The contract-script and brand-script changes in 933c80e9 were read, not run. The unit-test scan helper (`SourceFiles.swift`) was not reviewed.
- mac-gate.sh was read, not run.
