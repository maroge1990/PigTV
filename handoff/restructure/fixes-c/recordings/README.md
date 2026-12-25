# Fix build A, Recordings: #669, #670, #681 and #682 (written 25 Dec 2026, to go out after 1.35.0)

**Base:** 1.34.0 as assembled (tree 7e79151f, restructure-app/base/BASE.md). No build or version numbers.
Result on that base alone: tree 4397f4b. Also applies cleanly after sport-app-audit/fixes-2/on-1.34.0.
The 1.35.0 Player and Settings sets touch neither RecordedPage.swift nor ScheduledSection.swift (their current fits did not apply to this
base without the series before them, so they were not tried together).

| Patch | What |
|---|---|
| 0001 (#669) | The filter panel's list keeps room at its sides for the focused row's ring. A group's parts panel had the same fault, same fix. |
| 0002 (shared, SportUI) | `SportPageTopMask` takes an optional fade height. Default unchanged. |
| 0003 (#670) | Recorded, Scheduled and Recurring end under the header, on Apple TV, iPhone and iPad. |
| 0004 (shared, #681) | A record page can be opened for a booking (`BrowseModel.changeRequest`), bound by the booking's id. |
| 0005 (#681) | A booking's pop-up on Scheduled offers "Change recording", after its own action. Not for a game still waiting for its channel. |
| 0006 (#682) | A booking that moves to another channel says nothing ("Now recording on B instead of A." goes). A refused or failed move still says why. |
| 0007 (#682) | Plain success messages are gone (Mark approved the list, 25 Dec): recording changed, scheduled, cancelled or stopped, deleted, schedule deleted, rule on/off/deleted, won't be recorded, already removed, and the player's "Recording X". Kept: clash, already set to record, "Rule deleted; N cancelled", a new rule's count, waiting for the TV guide, every error. |
| web/0001, 0002 (#682) | The same in the web app (PigTV server repo, also on branch `claude/project-thread-pcuqf7`). Web tests pass apart from two that need npm packages this machine lacks; no build number, so bump it when it ships. |

#682: Opus reviews, no high; two findings (the player's line, a failure line staying up on the web) fixed and signed off. Left alone as outside
Mark's list: Settings > Sport's confirmation lines ("Recording every X game.") and the web's "Series rule added" without a count.

#681 checks: new `ChangeFromBookingTests`, `ScheduledChangeRecordingTests` and a journey test (Apple TV), none run. Opus review: no high; one
medium (Apple TV focus after cancelling from the page) fixed and signed off. Left: no unit test for the branch that opens a game's Sport card
page; nothing tests where focus lands (device check); backing out of the page leaves a harmless focus note set.

**Checks**
- Written without a Mac. Since then (25 Dec, GitHub run): compiled, all unit and screen tests passed on the iPhone 17e (2,504) and Apple TV (2,486 unit, 63 screen), except one Sport screen test that failed once and passed on repeat (slow Mac, not these patches, judged by reading). The iPad has not run yet. New tests: `RecordedPanelRoomTests`, `RecordingsUnderHeaderTests`.
  Their source-text checks fail on the base and hold with the patches (checked with a script); the number checks need a Mac.
  `Tools/test_impact_test.py` passes.
- Independent Opus reviews: no high. One medium (the fade could dim a focused card at the list's top), fixed and signed off.
- Low, left: the focus shadow in the panels is still trimmed at the sides (ring and lift fit).
- Codex has not seen it (out until 30 Dec). Nothing here is on its risk list.

**Screen test classes to run first:** RecordingsJourneysUITests and RecordPageUITests (Apple TV), IPadRecordingsUITests (iPad), TouchColumnsUITests and TouchLayoutUITests (iPhone).
0002 is in SportUI, so the area rule may pick Sport's too.

**Pictures wanted (T3):** Apple TV: each of the three lists scrolled down, then moving up one row at a time (top card's ring whole);
Change recording from a booking on all three devices, a change saved showing on the row, and on the Apple TV cancel from
that page and see where focus lands. Filter panel, first, middle and last row focused; a group's parts. iPhone: the three lists scrolled, light and dark. iPad: Recorded scrolled.

## Added 26 Dec: patches 0008-0013 (for 1.36.0)

**Base now:** 1.35.0 (tree bbc3e79e), then fix-builds/sport 0001-0005, then this folder 0001-0013. Result: tree 9daeea68.

| Patch | What |
|---|---|
| 0008 (#572) | A recording delete nobody was asked to stop sends `unlessRecording=true`. On the server's 409 the row comes back, shown recording, and says it was kept. |
| 0009, 0010 (#513) | A delete or cancel still offering Undo, or answered 401, when the server ends the session is logged and sent at that account's next sign-in. Nothing is sent once the refusal is confirmed. |
| 0011, 0012, 0013 (#363) | Change recording on a booking that has gone says "This recording has finished or no longer exists, so it cannot be changed." (Scheduled on all devices, the Apple TV Guide menu). The iPhone Guide card already redraws to "Record". |

- NOT compiled or run yet (GitHub run asked for). `Tools/release-evidence.py skips` and `Tools/test_impact_test.py` pass.
- Opus review found two highs (tests in the wrong class; a delete lost if refused before the refusal was confirmed). Fixed, then two mediums, fixed and signed off. No high or medium open.
- Low, left: no test covers a removal committed for a Record press; a 401 check that gets no answer counts as the session standing;
  `finishRuleRemoval` could still wait forever with two rules for one game if refused mid-wait; the Guide menu's sentence would also show for
  a booking held by its own Undo (not reachable from that menu in practice).
- **For Codex after 30 Dec:** 0008, 0009, 0010 decide what gets deleted.
- **Screen test classes to run first:** RecordingsJourneysUITests (Apple TV), IPadRecordingsUITests; unit classes RecordedDeleteTests, RecordingUndoTests, SessionTeardownTests, GuideQuietTests, ChangeFromBookingTests.
