# Build 1.19.0 / server 3.13.0: evidence

TestFlight 1.16.0 findings, maroge1990/PigTV issues #421–#436 and #405 (#437 out of scope). Commits say Refs, never Fixes.

## What shipped

| Repo | main | Version | Builds |
|---|---|---|---|
| PigTV (server) | 4d988703 | 3.13.0 | 1103–1112 |
| PigTV-Swift (app) | 247511f, then b93b2b8 | 1.19.0 | 665–707: tf/706 failed on Cloud, then tf/707 |

Added to this build after the Mac go: #402 (the iPad tab-bar stand-in under a pop-up is removed, build 704; #402 stays
open for a real blur in 1.20.0) and #426 (the only Sport home lane left fills the page, build 705: 9 cards, 12 on a
four-row 13-inch iPad; the same for Live now alone). Left out: #441 (Recordings starts low on the iPad, 1.20.0) and
#438 (sport reordering on Apple TV and iPad, removed for now).

## Gates (MacBook, `.gate-log`)

| Commit | Tier | Result |
|---|---|---|
| server 4d98870 | full (package-lock changed) | PASS, 3,615 pass, 2 skipped |
| app 247511f | push (build, contracts, unit, regression UI on Apple TV) | PASS, 2,689 s |
| app 247511f | cloud (the Xcode Cloud plan on iPhone 17e) | PASS, 1,228 s |

The 4 `recording-segments-media` failures seen in WSL do not happen on the Mac (0 fail there): WSL-only.

Lean regime from build 706 on (Mark, 19 Dec): targeted `-only-testing` reruns while fixing, then one push tier and one
cloud tier on the final commit; no `all` tier.

## Codex

| Round | Findings | State |
|---|---|---|
| R1 (server + app) | 1 high, 8 medium, 1 low | all fixed (server 1108–1109, app 690–694) |
| R2 (server + app) | 1 high, 6 medium, 1 low | all fixed (server 1110–1111, app 695–698) |
| Fix check | 1 high, 2 medium | fixed (server 1112, app 699–700); the high signed off by an independent Opus reviewer, the accent medium by Codex |
| 704 + 705 (narrow) | none | approve |
| 706 (narrow) | none | approve |

Left for the backlog (low): when the recovery read confirms a stop, the older "Not saved" line can show beside the Undo
toast.

## Mac gate failures and what was done

Builds 702–703 (compile and unit):

- `PigLogoContrast.colour` read main-actor colours from a nonisolated enum: made `@MainActor` (702).
- SourceShapeTests: the generated line-art file now opens with its import (703).
- SourceFilesTests: a source read moved out of an assertion (703).
- SportCardTintTests: the 90° diagonal is compared to 1e-9 (703).

Push tier on 705: 10 regression UI tests failed, and the iPad check found 1 more.

| Test | Verdict |
|---|---|
| SettingsSportPopUpsUITests (5 tests) | updated to spec: the sport tiles are switches to accessibility (#405, #436), so the tests find them as toggles |
| SettingsUITests (2), SportSettingsUITests (1) | updated to spec: same |
| SportFrontUITests.testTheAppOpensOnTheSportHomeAndItsThreeColumns | updated to spec: with nothing to catch up on there is no Catch up lane (#426); the test now checks it is absent |
| PageHeaderPlacementUITests.testTheSportFrontPageHeaderSitsWhereTheGuidesDoes | updated to spec: same (#426) |
| IPadParityUITests (iPad, same fixture) | updated to spec: same (#426) |
| IPadSettingsUITests.testTheSportPageIsEditedInPlace | updated to spec: Hide scores is the app-drawn switch (#405) |
| SettingsSportPopUpsUITests.testTheLastCompetitionStaysOnAndTheTileStopsTheSport | **bug fixed** (706): on the Apple TV, Choose competitions asked for focus on its first row, disabled when it is the sport's last competition, so nothing had focus. Focus now goes to the first row that can be switched (`SettingsSportHome.firstFocusable`, unit-tested). And a locked row read as enabled to VoiceOver (`.disabled` sat inside the row's one accessibility element); it is now outside |

No test was deleted or skipped; each kept what it checked.

## TestFlight: tf/706 failed on Xcode Cloud, tf/707

Xcode Cloud run #428 (tf/706, 247511f): both archives built, but Test - iOS and Test - tvOS failed, so nothing was
uploaded.

| Test | Cause | Fix |
|---|---|---|
| PigSwitchTests.testTheOffRolesAreInTheCatalogue, PigChoiceTests.testTheRolesAreInTheCatalogue (iOS and tvOS) | the colour-asset read (`colorset`, through `SourceFiles`) sat inside `XCTUnwrap` / `XCTAssertNotNil`, so its Xcode Cloud skip (no sources there) was recorded as a failure. The Mac has the sources, so its cloud tier could not see it | 707 (2cbc6bd): the reads go in a `let` first. `SourceFilesTests.testNoAssertionWrapsASourceRead` now also catches a `colorset` read inside an assertion (5 lines on the old code, 0 now) |
| SportSettingsUITests.testAFullPageScrollsUnderTheTabBarUnseen (tvOS) | each tab-bar band stopped at the clock, which was measured again for each shot. A minute ticked over between the shots, so the clock's width changed and the bands differed in size (764,712 vs 765,624 values). Flaky since 1.14.0 | b93b2b8: the stop is read once and both bands use it |

The full source-read scan of PigTVTests finds no other read inside an assertion in a class the cloud plan runs.
TestPlanTests does read inside assertions, but the cloud plan skips it.

## Screenshots (simulator, 20 Dec)

How they were taken:
- Shots1190UITests is a temporary UI test (not committed), using offline fixtures only.
- 1.19.0 is PigTV-Swift b93b2b8; 1.18.1 is 02c10de.
- Devices: Apple TV 4K, iPad Pro 13-inch, and iPad Pro 11-inch (1.19.0 only).
- XCUIScreen saves landscape iPad shots sideways; the #402 and coming-up-only ones are turned upright here.

| Check | Files | What it shows |
|---|---|---|
| #402, iPad pop-up background | `402-ipad13-upcoming-popup-before.jpg`, `-after.jpg`, `-after-portrait.jpg` | 1.18.1: the tab bar under the pop-up is a squared-off block (the stand-in). 1.19.0: the real tab bar keeps its capsule shape and there is no black strip under the status bar; the bar is blurred and dimmed with the page. The simulator cannot fully show what a real iPad draws there, so the device check stays |
| #426, only Coming up | `tv-coming-up-only-before.jpg`, `-after.jpg`, `ipad13-coming-up-only-*.jpg` | 1.18.1: an empty Live now column beside Coming up. 1.19.0: Coming up across all three widths, 9 cards on the TV, "All coming up" full width under them |
| #421, #424, #425, home tint, line art and badges | `tv-home-before.jpg`, `tv-home-after-tint-lineart.jpg`, `tv-home-pages-after(-light).jpg`, `ipad13-home-after.jpg` | Cards tinted by the two sides' colours, sport line art lower right, faded; plain cards before |
| #436, #435, #405, My sports | `tv-settings-sport-before.jpg`, `tv-settings-sport-after.jpg` | Before: sport rows. After: "My sports" tiles, four to a row, with the app's switch and line art; Hide scores with the same switch |
| #427, #431, My favourites | `tv-favourites-after.jpg`, `ipad13-favourites-after.jpg` | Every card is one height, with the club and its sport |
| #436, hold a tile | `tv-tile-hold-choose-competitions.jpg` | Holding Football opens Choose competitions. The log shows the tile still On after Menu ("unchanged: true"), and holding Rugby league (not followed) opens nothing and leaves it Off |
| #434, iPad Choose competitions | `ipad11-choose-competitions-after.jpg`, `ipad13-choose-competitions-after.jpg` | The rows and their switches inside the pop-up's edges |
| #405, two-way choice and switch | `tv-two-way-choice-focus.jpg`, `tv-switch-labs-on.jpg` | Following / All events with the ring on All events; the Labs switch on |
| #429, the list comes back | `tv-hold-menu-return-before.jpg`, `-after.jpg` | After Record from the hold menu, 1.19.0 is back on All live games with the held row focused (log: "list back true ... same true"; on the iPad, "list back true ... shown true"). 1.18.1 lands back on the home ("list back false") |
| #422, focus rings at the edges | `tv-focus-ring-list-edge.jpg` | The last row's ring is whole inside the list card |

Not shown (the screenshot test could not reach them; these are test-step gaps, not app failures):
- Recording rules has no switch on the TV's Scheduled fixture.
- On the iPad, the Choose quality card was not found from the hold menu (the TV's was).
- The test's lookups of `sport.home.comingUp` and `settings.competitions` miss on 1.19.0, although both screens are drawn (see the shots).

Not covered by a screenshot: a lost stop reply still showing Undo, a refused Undo then a tile press, and a merged club's rule under its other name. Their unit and UI tests cover them.
