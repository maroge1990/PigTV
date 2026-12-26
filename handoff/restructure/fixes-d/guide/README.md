# Guide fixes for 1.36.2: #367 and #392

STATE: HANDED OVER, 26 Dec 2026 11:30 am Sydney.

Two patches on 1.35.0 (bbc3e79e; the final 98573411 has the same app code), one commit each, no build numbers:
- 0001 = #367: a correction that lists one start twice, or rows that come after a later page, can't leave the grid's cells out of step.
- 0002 = #392: a channel's card, its page and Search's "On now" start with today, whatever day the Guide shows.

**Fit.** `git am -3` on 1.35.0 + PigTV handoff/restructure/fixes-c (sport, recordings, iphone-popups, logos, alert-switches, player 0002): no
clash, same change. My 1.35.0 is the older tree, where player 0001 doesn't apply, so it wasn't in that check. iphone-leftovers applies after these two.
The tests ran on 1.35.0 only, not on top of 1.36.1.

**Review.** Independent Opus, four looks: no high or medium open. Codex has not seen it (out until 30 Dec): worth a look are
GuideGridView.swift `applyNow` / `rowsRevision`, GuideData.swift `schedule(of:)` / `keptToday`, ProgrammeMenu+PigState.swift `isAheadOfTheGuide`.

**Tests.** 6 new unit tests, all fail on 1.35.0's code (run 51839088611). New code, run 51849834255, all passed:
Apple TV 2,478 + 8 screens, iPad 2,479 + 2 screens (18 skipped), iPhone 17e 2,470 (27 skipped).
`Tools/release-evidence.py skips`, test_impact, move_check, snapshot_select, contracts: pass.
Run first: GuideLoadReviewTests, GuideGridCorrectionTests, GuideGridRevisionTests, SportBindingByGameTests; screens GuideJourneysUITests,
SearchTabUITests, IPadSearchUITests.

**Known limits**
- The days between today and the day shown are not on the card: the server has no schedule for one channel. That part of #392 stays open.
- A booking moved from late today into just after midnight of the day shown can still be taken for that programme's (as before).
- A days-long entry whose past start an update moves can show its old times on its own card.
- An update orders the old lists once more; not measured at 18,000 channels.
