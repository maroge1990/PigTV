# The app's internal work for 2.0.0: refitted on 1.36.2, 26 Dec 2026

**STATE 26 Dec, 4:55 pm Sydney: READY to assemble as 1.36.3, 1.36.4, 1.36.5 (4-close without its 0005).**
- Run 51874509144, on 1.36.2 as it was (tree 6870279a): every unit test passes on Apple TV and iPad; iPhone 17e all but one,
  RecordWhileSavingTests.testTwoRecordsPressedTogetherBothEndUpBooked. The steps don't touch the booking code; it is an older race, PigTV #688: it fails
  4 times in 100 on 1.36.2 without the steps (run 51900645678; the half with the steps didn't start). Expect it now and then in any build's run.
- Screen tests: PadPlayerUITests (iPad), SportJourneysUITests and SportUpcomingPagedUITests (Apple TV) pass. SportSeasonUITests' filter width failed on Apple TV as it
  did on 1.36.1 without the steps: a test fault, corrected since in 1.36.2. The gate-script checks pass.

Base: 1.36.2, tree 100fd559 (beb44b53); the patches also fit the earlier 6870279a. Four small builds after it, in this order. No build numbers or versions in the
patches. Nothing the user sees should change.

| Folder | Build | Patches | Tree after it (without numbers) |
|---|---|---|---|
| 1-sport | 1.36.3: the old sport pages and banners nothing opens go (#624), Sport's models are @Observable | 7 | f02570a3 |
| 2-guide-search | 1.36.4: Guide, Search and the Recordings tab's place | 4 | 34e844bb |
| 3-player | 1.36.5: the players' models | 2 | 85563298 |
| 4-close | 2.0.0: CLOSE.md there. Its 0005 WAITS FOR MARK'S YES; the rest ships without it | 5 | 46e13e26 |

What changed since the first hand-over (kept in ../handover-on-1.35.0)
- The Top Shelf link fault in Sport (SportJourneysUITests, old 1.35.1) is fixed in 1-sport/0004; that class passed on Apple TV on the old base (run 51837641615).
- #544's `leaguePages` moved to @Observable with its two siblings; #685's pause and #687's `closedWith` are in the player step; #673's logos kept in TopShelfExport.
- Independent Opus reviews of the fix and of this refit: nothing high or medium; the one low point is in (0004 reads `model.labels` too).
- Linux logic tests on this code: 364 run, one failed (SportHomeRulesTests.testLiveNowRowsFillTheCardOnTheIPad); the same one failed on the older base, with and without the steps.

Left for the app thread: the full run and the picture comparison for each build, where nothing may differ. 2-guide-search: also `test.sh perf` (the Guide's scroll speed).
3-player: RealPlaybackTests; by eye, the closing movement of a Sport game (Apple TV, iPad), pause, Picture in Picture and the end of a recording.
Screen test classes first: 1-sport SportJourneysUITests, SportSeasonUITests, SportUpcomingPagedUITests, PadPlayerUITests.
Each build on its own was not compiled here; only the whole.
Codex: second look after 30 Dec, 3-player first, then Hide scores' new home (1-sport/0001).

Accepted small differences: a card's "records when it's listed" mark can show at once instead of at the next refresh; a recording paused by the system redraws at once.
