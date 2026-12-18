# 1.18.0 Phase A evidence (off-Mac), #415

Scope: Recordings › Scheduled and Recurring on the Apple TV and iPad (BRIEF-1.18.0; Mocks 20–22). Scheduled lists
bookings under day headings. A press opens a pop-up with one action (Skip this game / Cancel recording / Stop recording)
that acts at once with Undo. Recurring groups the rules (Sports teams, TV series), and Stop recording also acts at once
with Undo. Empty sections show words only. The old TV page links and the iPad Scheduled card are retired. iPhone and web
are unchanged, and the iPhone keeps ScheduledPage. T3 screenshots against the mocks come in Phase B.

## Commits (no build-number bump; numbered from main in Phase B)
- Apple b1180 (from b1170 2193345): 42cbd6a (feature), 123d3d8 (Codex R1), 3873ba7 (Codex R2), 63e6f27 (fix check 1),
  aa3bc0e (fix check 2); then Stop asks first: e161701, bb960d7, c74b112 and fb0f032 (its validation fixes).
  Not compiled yet: every changed Swift file passes `swift-frontend -parse`. MARKETING_VERSION is still the project's
  (1.14.0 on this branch, as in 1.17.0 Phase A). It is set to 1.18.0 with the build number from main in Phase B.
- Server b1180 (from b1170 9c7f67f0): 2cdd9ee5 (PARITY), 43087f50 (R1), 2965dcab (R2), 70c770f3 (fix check 1), aa58b6f0
  (fix check 2: the routes as shipped) and this README. **This is a server code change**, additive: two new routes,
  `POST /api/recordings/scheduled/:id/cancel` and `POST /api/recordings/scheduled/:id/choose/checked`, and two
  `/api/info` flags, `recordingCancelOnly` and `recordingChooseChecked` (CLIENT-CONTRACT C-M "Cancel only" / "Checked
  choice" and the flags table). DELETE and `/choose` are unchanged from 1.17.0. It needs a build bump at push time.

## Tests
- Pure rules (ScheduledRules): 24 XCTest cases pass in a Linux SwiftPM harness. They cover day grouping and titles,
  start times, "Scheduled by", status lines, actions and their words, Undo words, Recurring groups, coverage, next
  recording and its words, stop words, focus after a removal, and a stopped rule's bookings. Each fails on b1170 (the
  type did not exist).
- New Mac-only unit tests:
  - RecordingUndoTests: a committed cancel goes to the cancel route (409 `ended` comes back in the server's words, 410
    is done); a server without the route (404) changes nothing and sends no DELETE; a confirmed clash choice waits for
    another change, goes only to the winners it named, and a server-side change is refused.
  - RecordingChooseTests: the checked route, 410 for started or gone, and 404 saying the server needs updating.
  - The existing cancel tests (RecordingUndoTests, RecordingCancelCommittedTests, ReconcileOutlastsOneMarkTests,
    SportPageCardTests, RecordAfterHeldCancelTests) now expect `POST …/cancel` (and `choose/checked`) where they
    expected the DELETE. This change is mechanical, but it has not run yet.
- UI tests (rewritten, Mac only):
  - Stop on a recording in progress asks first (RecordingsUITests and IPadRecordingsUITests, fixture
    `PIGTV_UI_TEST_SCHEDULES=recording`): the question, Keep recording or Menu sending nothing, then exactly one cancel
    with no Undo (`fixture.cancels`). RecordingCancelCommittedTests drives the confirmed stop: one cancel-only POST
    after a change in flight, still sent when every cover closes meanwhile, and no Undo.
  - RecordingsUITests (TV): day headings and Scheduled by; Skip + Undo with counts; Cancel then focus on the next row;
    the clash choice still reachable and confirmed; Recurring groups, coverage and next; Stop + Undo with both counts;
    empty sections.
  - IPadRecordingsUITests: Skip and Stop with Undo, both orientations.
  - IPadPopUpMotionUITests: the booking pop-up opens in the host; a tap outside closes it and does nothing.
  - BrandDepthUITests: a booking's Skip with Undo focus.
  - Fixture `PIGTV_UI_TEST_SCHEDULES=team|none`.
- Server `npm test` (Node 24, final head): 3599 tests, 3593 pass, 1 skipped. The 4 failures are the known WSL ffmpeg/AAC
  suites (recording-segments-media), which fail on b1170 too. An earlier run also had a recording-thumbnails failure
  while Codex was busy. It passed 53/53 twice when run alone, so it is load-sensitive and not caused by this change.
  The new route tests (cancel-in-flight, clashes) fail on the old code and pass now. api-404 lists both new routes in
  APPLE_CLIENT_ROUTES.

## Reviews (Codex, FULL rule for recording rules and actions)
- R1 (full) found 1 high and 3 medium. All are fixed with tests in 123d3d8 / 43087f50.
  - High: a Skip, Cancel or Stop sent after its 10 s Undo (or replayed later) used the same DELETE that deletes a
    failed or missed schedule with its failed recording files (0207). If the booking failed during the Undo, its
    partial file went. Fix: `?cancelOnly=1` answers 409 `ended` and deletes nothing.
  - Medium: a stopped rule's bookings could come back from a stale schedules read after the rule's key settled with
    the rules. Fix: a `rule-bookings:` tombstone settles only with a schedules read begun after the removal.
  - Medium: a confirmed clash choice was dropped silently while another change was being sent. Fix: it waits, then
    checks again.
  - Medium (docs): the PARITY row put the rule-stop count drop on a live Stop. Corrected.
- R2 (full, because R1 had a high) found 1 high and 1 medium.
  - High: an older server ignores `cancelOnly` and still deletes.
  - Medium: a queued clash choice could displace a different winner.
  - First fix (3873ba7 / 2965dcab): a flag, a re-read fallback, and a client-side winner check.
- Fix check 1 said both were still open. The re-read left a moment before the delete, and the winners were checked
  only on this device. Fix 63e6f27 / 70c770f3: no cancel at all without the flag; the server checks the winners.
- Fix check 2 said both were still open on a server rolled back mid-session, because the flag is cached at sign-in
  and an older server would ignore the query and the body. Fix aa3bc0e / aa58b6f0: dedicated routes (`…/cancel`,
  `…/choose/checked`). An older or rolled-back server answers 404 and changes nothing, and the app says the server
  needs updating. There is no fallback.
- Fix check 3: **approve** in both repos, with no material findings and no new high. Its only note (add the routes to
  api-404's APPLE_CLIENT_ROUTES) is done.
- No NEW high came up while validating fixes, so no Opus reviewer was needed.
- Stop asks first (Mark, SPEC Q4), validated on its own. Check 1 found 2 medium: the confirmed stop ran only after the
  pop-up closed, so playback elsewhere could drop it, and the tests didn't see the request. Fixes: bb960d7 starts it at
  once with `cancelCommitted`; c74b112 adds `ScheduledRules.outcome`; fb0f032 adds a DEBUG-only fixture cancel count
  (`fixture.cancels`), asserted by the TV and iPad UI tests. The final check **approved**, with no high or medium, and
  confirmed release builds compile the fixture path out.

## Defaults taken (no ask; Mark offline). Also in docs/PARITY.md § 1.18.0 and #415
- Stop on a recording now asks first, by Mark's decision (SPEC Q4, 18 Dec, relayed by the coordinator): Stop in
  progress and Sign out keep a confirmation. Today's Stop on Scheduled had none, so one is added. The pop-up's "Stop
  recording" turns the card into "Stop recording X?" ("What it has recorded so far is kept."), with Stop recording
  focused, as 1.17.0's Stop and delete is, and Keep recording. Back or Keep recording changes nothing. Once answered it
  stops at once, with no Undo toast. Skip, Cancel and Recurring's Stop recording still act at once with Undo. Stop
  elsewhere (the Guide's Record pop-up) is unchanged in this build.
- Action words: a series rule's booking says "Skip this episode", and a rule this device can't read "Skip this
  recording". A one-game rule's booking reads "One-off" and offers "Cancel recording". A game waiting for its channel
  cancels its rule, as today.
- The clash: the pop-up adds "Record this one instead" under its one action for a booking that loses. It keeps the
  "Record X instead?" confirmation.
- Recurring lists only rules that are on. Rules that are off or dormant, and one-game rules, are left out. Keyword
  (sport) rules go under Sports teams with "Every game", and a series recording every episode reads "Every episode".
- Next recording: "Recording now" / "Today 3:00 pm" / "Tomorrow …" / "Mon 14 Dec 3:00 pm". With none, "No upcoming
  games" / "No new episodes".
- Scheduled N counts every row shown (recording now included). Recurring's Stop hides that rule's bookings still to
  start during the Undo and until the schedules are read again; one recording now stays.
- A booking that started before today sits under Today. Column heads are shown once above each list.
- Needs attention (missed and failed) has no TV or iPad home any more: follow-up #416.

## Open (for Phase B)
- Compile and unit tests on the Mac (only `-parse` ran here), then the UI tests above and T3 screenshots vs Mocks 20–22.
- The TV focus-after-removal UI test waits for the toast to end (15 s), then checks focus is on a row. Check this on
  the Mac.
- Server build bump for the two new routes. **Deploy order: server first.** On a server without them, 1.18.0's
  Cancel / Skip / Stop and "Record this one instead" change nothing and say "Update PigTV on the server…". That
  includes the iPhone, which uses the same cancel.
- The web has the same deferred-cancel data-loss risk (pre-existing, out of scope): finding #417.
