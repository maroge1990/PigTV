# 1.16.0 Phase A evidence (off-Mac), #408

Scope: Settings › Sport (mock 8), Team pop-up (9), Choose competitions (10), Add favourite (11), and ESPN team ids.
The mock PNGs weren't on this machine, so the work follows the coordinator's text descriptions. T3 screenshots come in Phase B.

## Commits (provisional build numbers; renumbered from main in Phase B)
- Server b1160: 0b2c7b3f (1091) … ea67af19 (1101), from f903cf43.
- Apple b1160: 00f6df7 … 9c80f76, from b842953. Not compiled yet: every changed file passes `swift-frontend -parse`.

## Tests (server, Node 24)
- sport-team-ids: 27 pass. These include the migration golden (same games before and after), and each Codex fix has a test that failed before it.
- Targeted suites pass: contract-golden, sport-page-prefs, sport-follows-order, recording-rules*, the closed/moved game suites, api-404 and scheduling (146). verify-build.sh passes.
- Pre-existing WSL ffmpeg 8 failures fail on f903cf43 too: provider-pools, recording-segments*, recording-thumbnails*.

## Reviews
- Server Codex: R1 had 2 high and 2 medium (1092); R2 had 1 high and 3 medium (1093). The fix checks:
  - on 1093 → 1094; on 1094 → 1095; on 1095: approved;
  - Apple-side highs → 1096/1097; on 1097 → 1098; on 1098 → 1099; on 1099 → 1100;
  - on 1100 → 1101; on 1101: approved.
- Apple Codex: R1 had 3 high and 3 medium; R2 had 2 high and 2 medium. Fix checks → e3a74a7 → c5b3805 → 9c80f76 → fadf706 → ecba5ac → 4f4b31f (last: 1 medium, #410 filed).
- An independent Opus review of the new highs gave 1 high (NBA/WNBA id overlap) and 2 medium, all fixed in 1099/9c80f76. Its low item is #409.

## Defaults taken (no ask, overnight)
- An id that no roster matches keeps the name match. A rule name with two ids keeps the name. Inferred ids are metadata only.
- Search reads only the rosters the server keeps (it never fetches from ESPN).
- An id rule takes over the maker's own name rule and switches it on. Another account's rule that books nothing (dormant) is taken over the same way.
- A stopped sport's team rules book nothing until one of its competitions is followed again (SPEC Q2). This changes the iPhone "keep rule after unfollow" behaviour: the rule now goes dormant. To log in PARITY.
- ESPN ids are sport-wide for Football, Cricket and Rugby union, and per league elsewhere.
- One name with two ids shows as two cards. A name rule covering both is one shared setting.
- Unfollowing leaves the rule. The TV closes the pop-up before the Undo toast. Without the flag, + Add favourite opens the per-sport name picker.
- On an older server, the last competition can't be switched off while that sport's teams record (the app shows an update message).
- iPhone Record every game sends an id only for a name with one id.

## Phase B (Mac, 18-19 Dec)
- Rebased onto main (server f903cf43, Apple 61cc4fa / 1.15.0 build 651). App 1.16.0 builds 652-657. Server 3.11.0 (1101).
- First real compile (652-654): 2 compile fixes, 3 stale unit tests, 1 app fix (a competition removed by a stop counts as removed).
- Full gate on 654 had 5 tvOS UI failures. Fixed in 655-657:
  - favourites rows are focus sections, so Down from a full row reaches + Add favourite;
  - Add favourite opens with focus on its search;
  - switch rows keep the toggle trait and the tests find them by id;
  - Score delay is a button again.
  Codex round 1 on 655 (1 medium: the toggle trait, fixed). Codex fix checks on 656 and 657: approved.
- Gates: Apple `all` PASS on cc8f1c5 (657, 2909 s). Apple `push` and the new `cloud` tier PASS on 075ced3. Server Mac gate PASS (3594 pass).

### Xcode Cloud: why 1.14.0 (tf/648) and 1.15.0 (tf/651) never reached TestFlight
Both archives built. Cloud skips its TestFlight actions when a test action fails, and these did:
1. SportHoldMenuTests read its source with `(try? SourceFiles.text(...)) ?? ""`. Cloud has no sources, so its skip became an empty text and the scan failed on tvOS and iOS (both builds).
2. PhoneGuideFilterUITests expected "schedule" in the fixture's failure alert. Since Record checks the recordings first, the alert says nothing was recorded (iPhone, both builds). No Mac tier ran the iPhone UI tests.
3. tf/651 only: the iPad-only Upcoming tests ran on Cloud's iPhone (#420; skip cherry-picked).

Fixes (Apple 78ace8a, f774a0f, 075ced3):
- `SourceFiles.textIfAvailable`, plus a test that refuses `try? SourceFiles` reads;
- the alert test fixed, and the category test starts from All channels (the simulator keeps the category);
- a new `Tools/test.sh cloud` tier runs the XcodeCloud plan on an iPhone. Run it before every tf tag (AGENTS.md).

### T3 (Settings › Sport, mocks 8-11)
The mock PNGs were not on this machine, so the shots were compared with the coordinator's written descriptions. They were taken on 075ced3 in a debug copy with screenshot hooks (not committed) on:
- Apple TV 4K;
- iPad Pro 13-inch in landscape and portrait.

The shots are kept locally (~/scratch/1160/t3), not committed.

| Screen | Apple TV | iPad landscape | iPad portrait |
|---|---|---|---|
| Settings › Sport (8): Scores, My competitions + Add sport, My favourites cards (rose ring on the record-all team), + Add favourite | matches | matches | matches |
| Team pop-up (9): name, sport, Favourite, Record all games, Next recording when booked | matches; focus on Favourite | matches; tap outside closes | matches |
| Choose competitions (10): search, one switch per competition | matches; focus on the first | matches | matches |
| Add favourite (11): search; rows of name, competition and switch | opens on its search (field in the system's focused style) | two Sydney FC rows (A-League, League Cup) | rows shown; the switch tap failed, see maroge1990/PigTV-Swift#2 |

The portrait Add favourite switch is not covered by the gate, which runs landscape. It is filed as maroge1990/PigTV-Swift#2 for a check by hand.
