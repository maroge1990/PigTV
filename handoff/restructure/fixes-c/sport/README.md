# Sport fixes from Mark's tests of 25 Dec (#671, #672, #675, #676, #677): for their own build after 1.35.0

STATE 26 Dec, 1:20 am Melbourne: READY TO TAKE after 1.35.0, on Apple TV and iPhone. All five written, reviewed (no high open) and passed on GitHub's Macs:
0001-0004 on iPhone 17e and Apple TV (the GitHub thread's joined run), 0005 on Apple TV (run 51783840908). iPad: passed 26 Dec in the joined run on 1.35.0, as did the other two devices.
Branch `claude/project-thread-kv0yfu` holds the clean series (tree 485d9c70); the trial test and workflow are gone from its tip.
- **Base:** everything planned for 1.35.0: PigTV-Swift `claude/project-thread-e1xpts` 65c86ae (1.34.0 + Sport 18) + app-player-audit/runway (18)
  + app-settings-rest-audit/on-1.34.0 (8). Base tree 9b4ce733; with 0001-0004: 0d8290ca; with 0005: 485d9c70. One clash while building the base: the player's
  0013 in AppModel.swift, where `warmer` goes and Sport's `askedWatch` above it stays.
- 0001 #672 Apple TV: each filter one width (Sport and Sort 290, League 370, Team 400); header always two lines; All live games' filters too.
- 0002 #677 iPhone home: Coming up alone shows up to 5.
- 0003 #676 iPhone: a two-sided match with several airings is drawn with its badges.
- 0004 #675 iPhone lists: followed rows rose, others no backing with a line between. MARK CHOSE THIS LOOK (option 1, card, 25 Dec 9:22 pm); board/.
- **Checked:** on Linux the new rule tests pass, and fail with the old behaviour put back; PC checks pass. Independent Opus review of 0001-0004: one high and one
  high-ranked test fault (a compile error in an iOS test, a filter 10 pt too narrow for Wolverhampton Wanderers), corrected; no other high or medium. The corrections are signed off by a second Opus check.
- **Left, low:** a two-sided match with several airings no longer shows its stage ("Quarterfinals") on the iPhone, as one with a single airing never did.
- **Pictures:** pictures/ has the iPhone 17e's lists (light, dark), five cards and a season; all as meant. Coming up on Apple TV and iPad too. Not seen: a large iPhone (that simulator isn't on GitHub's Macs).
- 0005 #671 shared (PigBase/TabPush.swift, a commit of its own): **cause proven** on a GitHub simulator (run 51768658337, "T671" lines): with our page slide's
  delegate the focus lands on the bar's Sport (there it then took the page back to Sport); without it, on Recordings. The bar's own colours (TabBarStyle) play no part.
  Fix: a switch made in code while the focus is in a page is the system's own, with no slide. TELL MARK: All recordings no longer slides. Hops along the bar still do.
  Reviewed by Opus: no high. Its two medium points were answered by run 51783840908: the fix works (testAllRecordingsOpensRecordingsWithItsTabChosen), and a switch
  made in code while the focus is ON the bar also marks the new tab, so it needs no more code. SportHomeUITests, SportJourneysUITests and TabPushUITests all passed.
- For a Codex look after 30 Dec: 0005 only.
- 0006 #544 (whole season in Coming up, asked for by the app thread for 1.36.0; refit of PigTV handoff/restructure/all-events/0021 on 0001-0005):
  **PROVEN 26 Dec on Apple TV, iPhone 17e and iPad** (run 51838939848: compile, 126-127 unit tests, the new screen test and the other Coming up screen tests, no failure; pictures/). Rules pass on Linux (62 tests). Independent Opus review: no high. Corrected from it: two competitions
  of one name (cricket's and football's International) are offered apart; a cancelled page offers Try again. Corrections signed off, except the last one-line change
  (the sport filter starts from what is on show), which only the Linux build and tests have checked in part (it is in a view).
  Left, low: a 404 on a competition's request turns its season off until the list is reopened; and the four points on the issue.
  New screen test: SportSeasonUITests (all three devices): the season to its end, the spinner, Try again.
- 0007 #672 on the iPad, found in 0006's pictures (pictures/ipad-season.png now shows it corrected): held upright, the filters beside the title were cut to "S", "N", "T" though there was
  room. One line in the header (their own width); SportSeasonUITests checks that each filter keeps its width. **PROVEN** on iPad (run 51855071894, all passed, picture checked). Not separately reviewed; Apple TV and iPhone
  run it first in 1.36.0's full run (the Apple TV doesn't use this line). Branch `claude/project-thread-kv0yfu` holds the clean series 0001-0007.
  26 Dec 12:25 pm: 0007 REPLACED, its test only: the width check failed on Apple TV in the joined run (378 against 390) because it measured a focused filter: 370 wide,
  378 with its ring, times the focus lift (1 + 12/370) = 390. No fault in the app. The check now runs on iPad and iPhone only. Run 51876953113 (Apple TV, iPad) queued.
