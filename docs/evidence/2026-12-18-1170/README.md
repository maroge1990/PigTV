# 1.17.0 Phase A evidence (off-Mac), #413

Scope: Recordings › Recorded on the Apple TV and iPad (BRIEF-1.17.0; Mocks 12–18): header and section strip,
Continue watching, the Library grid, press = play by context with the play choice, the event and series panels,
the filter, the hold menu, Select several, iPad Remove download with Undo, and the empty library.
iPhone and web are unchanged. The mock PNGs weren't on this machine, so the work follows the coordinator's text
descriptions. T3 screenshots come in Phase B.

## Commits (no build-number bump; numbered from main in Phase B)
- Apple b1170 (from b1160 4f4b31f): 7400667, 1a7e9cc (Codex R1), 8f41398 (R2), e5bfaf2 (fix check 1),
  0d8de14 (fix check 2) and 2193345 (Opus review fix). Not compiled yet: every changed Swift file passes `swift-frontend -parse`.
- Server b1170 (from b1160 636cd121), docs only (PARITY, DESIGN, this README): 14a0c9e2, 5d17e101, ec969a12,
  2e62278e, 23fb5b3c and the README commit. No server code or contract change, so no semver bump.

## Tests
- Pure rules (RecordedRules: grouping, continue-watching selection, play choice, counts line, filter, hold rows,
  selection, delete questions): 28 XCTest cases pass in a Linux SwiftPM harness. Each one fails on the old code
  (the type did not exist).
- New XCTest suites for the Mac: RecordedDeleteTests (delete several + Undo, partial failure, live left out,
  sign-out keeps an unanswered delete), RemoveDownloadUndoTests (Undo keeps the file, toast end deletes, download
  during Undo), and SessionTeardownTests (sign-out commits the pending Undo). These run only on the Mac.
- UI tests (rewritten for the new page, Mac only): RecordingsUITests, IPadRecordingsUITests, BrandDepthUITests,
  TouchColumnsUITests and IPadPopUpMotionUITests. They cover press and hold, the panels, the play choice, delete,
  multi-delete and Undo, and focus after a removal.
- Server `npm test` (Node 24): 3597 tests, 3591 pass, 1 skipped. The 4 failures are the known WSL ffmpeg/AAC suites
  (recording-segments-media, recording-thumbnails), which fail on b1160 too.

## Reviews (Codex, FULL rule for recording actions)
- R1 (full) had 2 high and 4 medium (one game's recordings grouped by title, Select several from Continue, batch
  errors hidden, stale position lookup, re-download during Undo, iPad Sport data) plus a live-capture delete high.
  All were fixed with tests in 1a7e9cc.
- R2 (full, because R1 had highs) had 3 high and 1 medium: page/card delete of a live recording, a selection hidden
  by a refresh, title-made groups deleted unseen, and sign-out dropping a pending Undo. All were fixed in 8f41398.
- Fix check 1 found 1 high and 1 medium left over (the part list was missing for live groups and Delete N, and the
  sign-out send was unconfirmed). Fixed in e5bfaf2.
- Fix check 2 found 1 NEW high: a play could start during the sign-out wait that e5bfaf2 added. It also found
  1 high and 1 medium left over (Delete N's review going stale, and same-account replay). All fixed in 0d8de14:
  the wait is gone, Delete N is checked again on confirm, and an unanswered delete is kept and replayed.
- The NEW high went to an independent Opus reviewer. It confirmed the sign-out and Delete N fixes, and it found a
  build break (0d8de14 dropped `signingOut`) and a replay-timing gap. Both were fixed in 2193345, and its re-check found
  nothing high or medium. Two lows remain, and in both nothing is deleted: re-showing the Delete N question on iOS
  can be ignored, and a tile missing from `recordings` makes Delete N ask again.

## Defaults taken (no ask, overnight)
- Grouping: one game id makes an event. Without an id, the same title on a run of consecutive days makes one (Test
  days, a GP weekend), and title + channel makes a series. A single part or episode is a plain tile.
- A Delete always asks first when the tile is still recording, or when it is a group made from titles. It lists each
  part (name · channel · day, "Recording now"). Every other Delete acts at once with a 10 s Undo, as the brief says.
- Select several can't choose a recording still in progress, and deletes only cards still on screen.
- The filter lasts for the session. Continue watching is hidden while a filter is on.
- After a delete, focus moves to the next card, else the previous one.
- iPad keeps PigPageHeader, and Scheduled and Recurring open today's views (1.18.0 replaces them).
- The empty library keeps "No recordings yet" and "Open the TV Guide" and drops the hint line.
- Sign-out sends a delete waiting on its toast at once. One left with no answer is sent by the account's next session.
- Every TV and iPad deviation is in docs/PARITY.md § 1.17.0.

## Open (filed or for Phase B)
- No UI-test hook for a downloaded item, so iPad Remove download + Undo is covered by unit tests only (#414).
- The TV focus-after-delete UI test may race the Undo toast taking focus. Check it on the Mac.
- The sign-out replay test assumes a stopped local server yields `.unknown`. Confirm it on the Mac.
