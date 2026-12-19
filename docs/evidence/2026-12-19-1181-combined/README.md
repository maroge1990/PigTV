# App 1.18.1 evidence: 1.17.0 + 1.18.0 + 1.18.1 in one build (Phase A off-Mac, Phase B on the Mac)

Mark, 18 Dec 19:23Z: two TestFlight builds. 1.16.0 goes ahead as planned, and the rest is worked in as a single build.
This build ships 1.17.0 (#413), 1.18.0 (#415) and 1.18.1 (#418) together as app 1.18.1, in one TestFlight.

- 1.17.0 evidence: [2026-12-18-1170](../2026-12-18-1170/README.md) (Recordings › Recorded)
- 1.18.0 evidence: [2026-12-18-1180-scheduled-recurring](../2026-12-18-1180-scheduled-recurring/README.md)
  (Recordings › Scheduled and Recurring, Stop on a recording in progress asks first)
- PARITY.md keeps its 1.17.0, 1.18.0 and 1.18.1 sections.

The 1.17.0 and 1.18.0 parts had finished their Codex rounds and were not reviewed again.

## Branches (b1180, local, not pushed; no build number or MARKETING_VERSION change yet: Phase B)
- Apple PigTV-Swift: the 1.18.0 head fb0f032, then the 1.18.1 commits cherry-picked from b1181 (ad8f78f, based on
  c74b112) with no conflicts and no shared files: fcfdadc (#411), 77ce861 (#395), 71b9255 (#407), 4899fc8 (#399 item 4),
  ee25e5d (#402), 0a5b0e9 (#393). Then the Codex fixes: ea7281f (round 1), fdc260b (round 2), 96f70dd and ee220f9
  (fix validation).
- Server PigTV: docs only. 64387cb5 (1.18.1 PARITY, cherry-picked from 1985a30a), then this README and the PARITY rows.

## Codex (1.18.1 code only, base fb0f032)
- Round 1, full review: 1 high, 3 medium, all fixed (ea7281f).
  - High (#393): a jump outside the loaded data moved `window` and the loaded edge before the server answered, so a
    slow or failed load could light the jumped-to day over the old day's rows. Now the day is asked for
    (`guideAskedWindow`), and the day, its edge and its rows change together on its first page.
  - Medium (#393): the grid reported where a move was going before it got there. It now reports from its real offset
    once the move has finished, and a move replaced part way never reports.
  - Medium (#402): the tab bar's picture kept the old layout's size and place through a turn. A turn or resize now
    brings the bar back and pictures it again.
  - Medium (#411): a moved checkout made the source scans skip locally too. Now only the cloud plan
    (`PIGTV_SOURCES_MAY_BE_ABSENT=1`) lets them skip.
- Round 2, full review (round 1 had a high): 2 high, 2 medium, all fixed (fdc260b).
  - High (#393): a jump with the same channels did not tell the Guide its programmes changed. It is now told in the
    same change as the day.
  - High (#411): the cloud plan ran a test that rejects its own flag. That test is now skipped there.
  - Medium (#402): a second size change within 400 ms cancelled the recapture. Each change now waits again.
  - Medium (#393): a freshness pass dropped a failed jump. It now asks for the jumped-to day.
- Fix validation 1: the four round 2 fixes were resolved, but a jump from the launch's small page was still lost
  (medium). Fixed in 96f70dd.
- Fix validation 2: the asked day was lost if the recovery failed again (medium). Fixed in ee220f9.
- Fix validation 3: **approve**, no material findings.
- No new high came up while validating fixes, so no independent reviewer was needed. Nothing is held, and nothing is
  left unfixed.

## Tests
- Linux harness: 24 ScheduledRules tests pass, and every changed Swift file passes `swift-frontend -parse`.
  Nothing has been compiled. The Mac runs the rest in Phase B.
- New or changed Mac tests from the Codex fixes, each failing before its fix:
  - GuideLoadReviewTests:
    - a jump's day and edge move only with its first page, and it is told as a programme change;
    - a failed jump keeps the old day, and Try again asks for the jump's day;
    - a freshness pass after a failed jump;
    - a failed jump from the launch preview, with a failed first recovery.
  - GuideDayStripTests: the grid reports only where it has got (an interrupted jump), and the controller test now
    waits out each move.
  - PigPopUpStructureTests and IPadPopUpMotionUITests: the turned-with-a-pop-up test turns three times, needs the
    picture back where the bar is, and then the bar answers a tap.
  - SourceFilesTests and TestPlanTests: the cloud plan's flag and skip list.
- Risk to check on the first Xcode Cloud run: the source scans now skip there only through the test plan's
  environment variable.

## Mac checklist (Phase B)
1. Compile both targets (tvOS and iPadOS). Nothing has been compiled off the Mac.
2. 1.17.0:
   - unit tests: RecordedDeleteTests, RemoveDownloadUndoTests, the SessionTeardownTests addition;
   - TV and iPad Recordings UI tests.
   - Risks: TV focus after a delete may race the Undo toast; the sign-out replay test assumes a stopped local server
     gives no answer.
3. 1.18.0:
   - unit tests: ScheduledRules, RecordingUndoTests and RecordingChooseTests (cancel route, checked choice),
     RecordingCancelCommittedTests (confirmed Stop);
   - UI tests: RecordingsUITests and IPadRecordingsUITests (including Stop asks first), IPadPopUpMotionUITests,
     BrandDepthUITests.
   - Check that XCTest can read the hidden `fixture.cancels` label.
   - Deploy order: server first.
4. 1.18.1:
   - #402: before and after iPad shots from IPadPopUpMotionUITests, including the turned-open shot. Check that the
     bar's picture really draws, that hiding it by alpha works on iPadOS 27, and that the turn test passes.
   - #393: Guide before and after (GuideDayStripTests, GuideLoadReviewTests), and a day chip beyond the loaded data
     on the TV and the iPad.
   - #395: PadPlayerUITests on the 13-inch iPad.
   - #411: PhoneGuideFilterUITests on an iPhone simulator. The full plan must show no source-scan skips.
5. T3: TV and iPad against Mocks 12-22.

## Phase B (Mac, 19 Dec)
- Apple PigTV-Swift b1180, rebased onto main after 1.16.0: builds 658 to 664, MARKETING_VERSION 1.18.1.
  - 659: first compile and the brand scans (selection tint, recording mark, type sizes, focus style list).
  - 660: TV focus after the Undo toast, the fixture delete, the select-several walk, the Recordings header exemption.
  - 661 to 663: Codex mediums (where focus goes after the toast, the sign-out replay order, the #402 test bounds).
  - 662: #402 on iPadOS 27: the visible bar is the floating bar, not `UITabBarController.tabBar`, which is in no
    window; the picture is taken of the floating bar.
  - 664 (T3): the floating bar's strip draws black outside its capsule, so the page shows only the capsule; a bar
    whose capsule is not found is not pictured at all.
- Server PigTV: 3.12.0, BUILD 1102. Mac gate full: PASS (3596 pass).
- Codex: every high and medium on 659 to 664 fixed; the last check (664) is **approve**. No high came up, so no
  independent reviewer was needed.

### Mac tests
- All tier on 660: PASS. Cloud plan (iPhone 17e) on 662: PASS, with no source-scan skips.
- 13-inch iPad: IPadRecordingsUITests, IPadGuideUITests, PadPlayerUITests, IPadPopUpMotionUITests (both #402
  tests, including the turned-open test): PASS on 664.
- Final all tier and cloud plan on 664: all tier PASS (3485 s; a first run failed one known flaky prune-coalescing test in CacheTests, which this build does not touch; it passed alone and in the rerun), cloud plan on iPhone 17e PASS (1229 s).

### T3 (fixture data; screenshots scaled to 640 px)
| Shot | Against | Result |
|---|---|---|
| ![](1170-recorded-ipad-13-portrait.jpg) | Mocks 12-13, Recorded | header, section strip, Continue watching, Library grid with the recording mark |
| ![](1180-scheduled-ipad-13-portrait.jpg) | Mocks 19-20, Scheduled | day heading, columns, the series row |
| ![](1180-recurring-ipad-13-portrait.jpg) | Mocks 21-22, Recurring | Sports teams and TV series groups |
| ![](402-topbar-ipad-13-portrait-programme-open.jpg) | #402, pop-up open | the bar is blurred with the page; only its capsule shows, the pig stays visible |
| ![](402-topbar-ipad-13-portrait-after.jpg) | #402, after | the live bar is back and answers a tap |
| ![](tv-recorded-page.jpg) | Mocks 12-16, TV Recorded | page title with the section strip, Continue watching, Library with the recording mark |
| ![](tv-1180-scheduled.jpg) | Mocks 19-20, TV Scheduled | day heading, columns, who scheduled it |
| ![](tv-1180-recurring.jpg) | Mocks 21-22, TV Recurring | rule groups with coverage and next recording |
| ![](tv-1180-stop-question.jpg) | 1.18.0, Stop asks first | Stop recording is focused, the page blurs behind |
- Not a product fault: the landscape top-band crops in the test come out black (the crop of a turned screenshot).
- Backlog: maroge1990/PigTV#440 (a team rule's coverage lowercases the sport), seen in the Recurring shots.
