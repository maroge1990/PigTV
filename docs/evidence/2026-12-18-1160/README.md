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
