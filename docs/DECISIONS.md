# Decisions

Numbered decisions: context, choice, consequence. **Added to, never rewritten.** A later decision that changes an earlier
one says so, and the earlier entry gets a one-line "Superseded by D-n" note. Decisions are Mark's unless marked
otherwise. Older detail: [`archive/blueprint-2026-10-30.md`](archive/blueprint-2026-10-30.md) §5 and the archived
reviews.

### D-1. Stability over channel-change speed (20 Sept 2026; reaffirmed 23 Sept)

- **Context:** an IPTV server with a web app and Swift clients (Apple TV first, then iPad and iPhone).
- **Choice:** picture quality and stream stability come first, then less overhead and complexity. Stability and quality
  outrank channel-change speed ("quality of image should be the priority", 23 Sept).
- **Consequence:** playback changes are judged on picture and stability before zap time; see D-27 for the 30 Oct
  zap-speed work that keeps this order.

### D-2. One delivery path (23 Sept 2026)

- **Choice:** every play is resolve → HLS session; the web's recovery is a fresh session, not a remux.
- **Consequence:** no remux, legacy pipe or browser-side strategy; `/api/remux` answers the JSON 404
  ([`architecture/playback.md`](architecture/playback.md)).

### D-3. Claude pushes to `main` (23 Sept 2026)

- **Choice:** development moved to the MacBook and Claude pushes to `main`; CI publishes the image only after the tests
  pass.
- Superseded by D-15 (16 Oct): Claude commits but never pushes.

### D-4. The web app is admin plus light viewing (23 Sept 2026, review)

- **Choice:** Xtream-emulation routes and fork code removed (0122); picture quality first (frame-rate matching in); one
  player on the TV.
- **Consequence:** Movies, Series and VOD are gone from the web (0122); the Apple TV has PigTV's own player only.

### D-5. Build, then test in one block; risky behaviour off by default (24 Sept 2026)

- **Choice:** build everything, then test in one block; risky behaviour ships off by default behind a switch.
- **Consequence:** the Settings switches for the relay, standby, segmented recordings, renewal and the dashboard.

### D-6. Mark's test rounds (24–26 Sept 2026)

- **Choice:** **channel numbers are labels only** (0139); **the UIKit guide is the only guide**; **HE-AAC passthrough is
  always on** for the Apple client; **sport is recognised per programme** with a follow list (C-I replaces C-H's row);
  replays in their own section; 72 h of sport; **Home is the tab the app opens on**; **Swift 6** language mode; the iOS
  player uses PigTV's own touch controls.
- **Consequence:** the guide keeps the provider's order; the 72-hour sport views are superseded by D-33's sport pages.

### D-7. Multi-provider failover (30 Sept 2026)

- **Choice:** one primary with backups, cold standby only by default (D1 of the brief); links used only when auto,
  approved or manual.
- **Consequence:** [`ARCHITECTURE.md`](ARCHITECTURE.md) › Providers, backups and failover; the brief is
  [`archive/MULTI-PROVIDER-BRIEF-2026-09-30.md`](archive/MULTI-PROVIDER-BRIEF-2026-09-30.md).

### D-8. No Siri or App Shortcuts (2 Oct 2026)

- **Context:** they failed on tvOS.
- **Choice:** removed in Apple build 37; not wanted.
- **Consequence:** `pigtv://play` and `pigtv://home` links (Top Shelf) remain.

### D-9. Stream auth always on (3 Oct 2026)

- **Choice:** media routes always need a token (0196); it was off while VPN-only.

### D-10. Tuner model removed (4 Oct 2026)

- **Choice:** the tuner model (shared tuners, timeshift, HLS recordings) removed, never having run on a device (0204);
  segmented recordings (audit R13) skipped.
- **Consequence:** the R13 skip is reversed by D-13; timeshift and Start over are gone from the Apple client (build 39).

### D-11. Plan B: no Dispatcharr; adopt its ideas natively (13 Oct 2026)

- **Context:** the Dispatcharr review ([`archive/DISPATCHARR-REVIEW.md`](archive/DISPATCHARR-REVIEW.md)) found that
  Dispatcharr and PigTV overlap in the provider layer but not the viewer layer, and that Dispatcharr opens each channel
  once and fans it out, where PigTV opened a connection per ffmpeg. Its Plan A (use Dispatcharr as PigTV's upstream, the
  R1 spike) was considered.
- **Choice:** PigTV stays standalone and does **not** run Dispatcharr. It adopts the ideas it was missing: the shared
  ingest (R2, R7), segmented recordings (R3), a recording end that follows the guide (R4), series rules (R5), artwork
  (R6), ingest filters (R8), the event-channel guide (R9), EPG matching tune-ups (R10), a webhook (R11), nightly backups
  (R12). Plan A is not pursued.
- **Consequence, what not to copy:** Dispatcharr's stack (Celery, Redis, Postgres: PigTV is one Node process with SQLite);
  VOD, catch-up, plugins, multi-user permissions, network ACLs, Schedules Direct; user-authored ffmpeg command profiles
  (PigTV keeps fixed, tested argument builders); its unfinished preemption. Dispatcharr is AGPL: read, never copied.
- **Guard-rails: what PigTV does better and must keep**

| # | Keep | Where | Why it matters |
|---|---|---|---|
| K1 | **Capability-driven, copy-first HLS** with Apple master playlists (`VIDEO-RANGE`, `FRAME-RATE`), HE-AAC passthrough, `hvc1` fMP4, the AVFoundation -11868 fallback | `playbackStrategy.js`, `transcodeSession.js`, `hlsPlaylist.js` | Picture quality, HDR and 50 Hz switching on the Apple TV. Dispatcharr can't feed AVPlayer at all |
| K2 | **Per-feed timestamp classification** (even/uneven → `igndts`), `-dts_delta_threshold`, read-rate burst for finite sources | `streamProbe.js`, `transcodeSession.js` | 0085 showed what a blanket flag does. Dispatcharr's blanket `+genpts` is exactly that pattern |
| K3 | **Channel profiles** (cached probe results, 7 days, deleted on a failed start) | `channelProfiles.js` | Repeat plays skip ffprobe |
| K4 | **`stream-doctor` and the capture-first rule**, with the sample corpus | `scripts/stream-doctor.js`, `/app/data/samples` | Dispatcharr has nothing comparable. It's what makes every playback change safe, *including* the Plan A hop |
| K5 | **Recording-versus-viewer policy**: idle reclaim, ask once, 3-minute hand-over, partial recordings with the missing span, takeover terminal status, superseded resolves (499) | `streamCoordinator.js`, `routes/playback.js` | Dispatcharr's preemption doesn't act. This is real household UX |
| K6 | **Admission leases** (no double-booking during a probe) | `streamCoordinator.js` | Same idea as Dispatcharr's INCR-first reservation. Keep it (scoped down in Plan A) |
| K7 | **Cross-provider matching**: region from `XX\|`/group/tvg-id suffix, quality pairing (UHD with UHD), event/PPV slots never linked, Fox 50x by number, D5 (own backup feed first; skipped when the whole provider is down) | `channelLinks.js`, `providerRouting.js` (D5 part) | Dispatcharr has none of it (§8) |
| K8 | **Sport**: per-programme kinds, league canonicalisation, team-merge, ESPN fixtures with graceful fallback, replays, 72 h, background rebuild | `sportsEvents.js`, `sportsClassify.js`, `sportsFixtures*.js` | Unique to PigTV |
| K9 | **Channel health and diagnostics**: per-start rows, stalls per hour, least reliable, interruptions, first-picture timing, Status page that never shows a URL | `channelHealth.js`, `playbackEvents.js`, `routes/status.js` | Better aimed at "why did this channel fail" than Dispatcharr's stats |
| K10 | **Security posture**: opaque playback handles, provider URLs never sent to clients, fixed error sentences (C-B), redaction | `playbackHandles.js`, `playbackErrors.js`, `redact.js` | Dispatcharr's Redirect mode hands out provider URLs by design |
| K11 | **The Apple contract** C-A…C-K, `/api/info` flags, `library_rev`, paged library, device pairing | `docs/CLIENT-CONTRACT.md`, `routes/library.js`, `deviceAuth.js` | The client depends on it. Plan A must not change a single field the client sees |
| K12 | **Recording playback on Apple**: MP4 preparation, resume positions, markers, live break detection, compression | `recordingMedia.js`, `recordingPost.js`, `adDetect.js` | Dispatcharr finalises to MKV, which AVPlayer can't play |
| K13 | **Provider order kept, channel numbers as labels**, placeholder grouping | `channelNumbers.js` | Mark's 24–26 Sept decision |
| K14 | **Predictive warming** (next/previous channel) | `channelWarming.js` | Dispatcharr only lingers, which is harmful with one connection (§8) |
| K15 | **One Node process + SQLite, 882 tests, `verify-build.sh`, CI gate before publish** | repo | Small, fast, understandable. Plan A must not move PigTV's logic into Dispatcharr's plugin system |

  Built as 0213–0226 and 0282–0292; what is still open is in the issues (#30, #95, #94, #96).

### D-12. Apple client deferrals (Apple blueprint §7, October 2026)

- **Choice:** no session keep-alive (recovery is needed regardless and idle reclamation protects recordings; revisit
  only if actual pause usage requires it; see D-26 for the 30 Oct live-pause policy); no AirPlay; no speculative VOD or
  series work (the server removed VOD in 0122); do not inherit the server build number as the Swift build number.
  Minimum OS versions, supported devices and distribution policy are decided before a release (today: iOS/tvOS 26.5,
  development signing only; D-30: later).
- **Correction (30 Oct):** iOS has had a bare `AVPlayerLayer` player with PigTV's own PiP and background audio since build
  41; the earlier "PiP and background playback outside scope" no longer describes the app.

### D-13. Segmented recordings approved; tvOS icon option B (16 Oct 2026)

- **Choice:** **R3 segmented recordings approved** (reverses 4 Oct's R13 skip): watch from the start while recording
  (sport that starts early), segments in appdata then the MP4 to the share, behind a switch off by default; provider use
  and a restart/takeover test day agreed. **tvOS icon option B** (kit 1.7.1).
- **Consequence:** [`architecture/recording.md`](architecture/recording.md) › Segmented recordings; the test day is #31.

### D-14. Wave 4 build choices (16 Oct 2026)

- **Choice:** R3 joins **one folder per ffmpeg run** instead of `append_list`, and makes the Apple TV's fMP4 copy with a
  local follower only on request (the archive stays MPEG-TS, 0203). R6 uses the guide's own image only (no TMDB-style
  lookups). R9 reads unnamed slot times as North American Eastern.

### D-15. Claude commits but never pushes (16 Oct 2026)

- **Choice:** Claude commits to `main` but never pushes; Mark reviews and pushes. Supersedes D-3.
- **Consequence:** [`../AGENTS.md`](../AGENTS.md) › How changes ship.

### D-16. The shared ingest reads with plain HTTP (17 Oct 2026, Wave 5)

- **Choice:** the ingest reads with **plain HTTP in Node, not ffmpeg** (subscribers must see the provider's own
  timestamps, 0191); phases ship off by default, each after the via-ingest bench; R7's thresholds wait for real rates.
- **Consequence:** [`architecture/ingest.md`](architecture/ingest.md).

### D-17. Adversarial review threshold (25 Oct 2026)

- **Choice:** a batch above a threshold (functional change to recording/DVR, rules, the playback path, provider routing
  or admission, caches or shared ownership/accounting, auth/redaction, anything in `CLIENT-CONTRACT.md`; any fix for a
  review finding; more than ~150 changed non-test lines) gets a Codex adversarial review before Mark is told it is ready.
- **Consequence:** [`../AGENTS.md`](../AGENTS.md) › Reviews; who launches it changed in D-32.

### D-18. F4 policy for cancelled rule schedules (25 Oct 2026)

- **Context:** the guide has no durable programme identity, so a cancelled schedule cannot always be paired with the
  airing it belonged to.
- **Choice:** accepted as proposed: a cancelled schedule holds only when its pairing is unambiguous, otherwise the
  candidates are recorded; keep the 72-hour horizon; series airings without episode data pair on their channel up to
  3 hours. A heuristic, not durable identity.
- **Consequence:** implemented in 0259 (refined 0260); C-M states the policy;
  [`architecture/recording.md`](architecture/recording.md) › Rules.

### D-19. At most two Codex rounds per batch (26 Oct 2026)

- **Context:** 12 rounds on 25–26 Oct each found a narrower edge; real-system evidence was worth more.
- **Choice:** at most two Codex rounds per batch: the first review, and one of the fixes it prompted. After that only
  **high** findings block the handoff; medium and low ones are recorded for Mark to prioritise. Nothing is dropped
  silently.
- **Consequence:** since 30 Oct they become issues labelled `finding` (D-22).

### D-20. Shared ingest default, adaptive limits, keep the standby (27 Oct 2026)

- **Choice:** feed-lag limits are **per channel, by exception, and self-correcting** (every channel starts at the default;
  one that goes past its limit moves up about 2 s and comes back down once the feed behaves); **live with** TNT Sports
  4's offset (FR-14); **keep the hot standby** (B4 no longer retires the relay's stitching or standby; the 0143 retries
  and warm leases stay for direct connections); **shared ingest on by default** for new installs; close R8's sync
  measurement and the E3 samples (no longer of value).
- **Consequence:** 0290–0292; [`architecture/ingest.md`](architecture/ingest.md).

### D-21. Renewal-budget exhaustion quarantines the channel only (29 Oct 2026)

- **Choice:** when a relay's renewal budget runs out, only the channel is quarantined; the provider-wide breaker is not
  tripped.
- **Consequence:** 0314; [`architecture/ingest.md`](architecture/ingest.md) › How the shared ingest works.

### D-22. Documentation and testing reset (30 Oct 2026)

- **Context:** the blueprint, four roadmaps, a findings register and dated status notes had overlapping, stale homes.
- **Choice:** the reset proposal, approved with eight amendments: one home per fact; docs describe the present; work lives
  in GitHub Issues in `maroge1990/PigTV` (labels `bug` · `feature` · `finding`, `P0`–`P3`, `server` · `apple` · `web`,
  `needs-device-test`); size budgets warn, never fail; handovers are not documents; an end-of-session docs check; the
  five test tiers T1–T5 with T3 live once the Unraid rig is; security matters go to private advisories, never public
  issues; `docs/FINDINGS.md` retired into issues.
- **Consequence:** [`../AGENTS.md`](../AGENTS.md), [`TESTING.md`](TESTING.md), [`../ROADMAP.md`](../ROADMAP.md); the
  proposal itself is in git history (`docs/RESET-PROPOSAL.md` before this migration).

### D-23. Exposure: Tailscale only (30 Oct 2026)

- **Choice:** PigTV is reachable only over Tailscale, not the public internet. The remaining security items are P2.

### D-24. The A/V offset stays P1 (30 Oct 2026)

- **Context:** sound behind the picture on iPhone/iPad (#3); the mitigations appear to work; seen once in real use since.
- **Choice:** P1, not P0.

### D-25. Relay timeline renewal off in production (30 Oct 2026)

- **Choice:** renewal stays off in production until reconnect handling is tested on the fake provider and in a planned
  device test (Mark unticks it in Settings → System; Claude confirms over SSH).
- **Intent recorded:** renewal makes a reconnect behave like a fresh start; it does not re-apply the 30 s live hold.
- **Consequence:** #4.

### D-26. Live pause policy (30 Oct 2026)

- **Choice:** a paused live play keeps its provider connection up to 30 minutes, with a warning 2 minutes before the end;
  a recording that needs the connection still takes it; another device can take over via "Stop the other stream and
  watch here"; if the stream ends, the player says why and Play returns straight to live.
- **Consequence:** #37.

### D-27. Channel switching without waiting for release (30 Oct 2026)

- **Choice:** the Apple client no longer waits for its own release before resolving the next channel (the server already
  ends a device's previous stream first). Prove it on the fake provider at a one-connection limit, then a device check.
- **Consequence:** part of the zap-speed work, #36; replaces the client rule "preserve release-before-switch".

### D-28. One connection, one stream (30 Oct 2026)

- **Choice:** one provider connection carries exactly one stream, for playback or recording. A recording's connection is
  not used for anything else, except watching the same thing being recorded. Recordings of the same channel at the same
  time share one connection. Clashes are shown when scheduling, never silent.
- **Consequence:** #12 (overlapping recordings).

### D-29. Per-channel airing times wait for the sport rebuild (30 Oct 2026)

- **Context:** Apple Codex round 2 on build 63 found a high finding: C-I event bounds cover merged broadcasts, not the
  selected channel.
- **Choice:** deferred to the sport rebuild as a P1 requirement (#20, part of #21); the Live now dashboard stays gated
  meanwhile.

### D-30. Migration defaults (30 Oct 2026)

- **Choice:** Mark accepted the migration's proposed defaults: known problems split between `PRODUCT.md` (what a user
  notices) and the architecture pages (technical); sport design notes in `DESIGN.md`; raw evidence (big screenshots, full
  logs, raw captures) kept off GitHub, referenced by path and SHA-256; the viewing-history file removed from the repo and
  kept locally; spoilers are **one global switch** replacing the per-account settings (#68); the old device-check backlog
  (22–26 Oct batches) closed as in daily use; the Live now device check folded into the sport rebuild (#21); the Apple
  release policy decided later.

### D-31. Roadmap order (30 Oct 2026)

- **Choice:** Now = #6 (Tuning and buffering), #5 (second stream loss), #7 (30 s hold at start), #12 (overlapping
  recordings), #8 (hung recordings share); then the sport rebuild #21, absorbing #22–#24 and #20.
- **Also:** "stuck on Tuning while recording" (iPhone) closed by Mark; the ESPN feed survey (rebuild step 1) and the Apple
  Codex rounds on builds 62–63 are done.

### D-32. Process (30 Oct 2026)

- **Choice:** Claude launches Codex adversarial reviews itself (the codex-companion script); agents close issues only
  after Mark confirms the fix was checked; every question to Mark is asked one at a time, with options and a marked
  recommendation.
- **Consequence:** [`../AGENTS.md`](../AGENTS.md).

### D-33. Sport product vision (30 Oct 2026)

- **Choice:** sport gets two levels: Live now (reassessed) and a page per sport built from shared templates; Apple TV
  first; following a team or driver replaces the team logic; one global spoiler switch; live scores essential but never a
  dependency of playback.
- **Consequence:** supersedes the per-sport "next 72 hours" views and the team-follow logic of the 29 Oct dashboard
  design; [`PRODUCT.md`](PRODUCT.md) › Sport; #21.

### D-34. Claude pushes reviewed batches (30 Oct 2026)

- **Choice:** Claude may push `main` itself (both repos) once a batch has passed its Codex review rounds (D-17, D-19:
  at most two, every finding filed and fixed or answered) and its tests; a docs- or test-only batch, which needs no
  review, once its tests pass. Deploy and rollback stay Mark's. Supersedes D-15.
- **Consequence:** [`../AGENTS.md`](../AGENTS.md) › How changes ship; Claude watches CI after each push and fixes or
  reverts a red run at once.
- Amended by D-77 (22 Nov): for the Apple repo the push waits for the MacBook gate, not for GitHub's Apple CI.

### D-35. Work in batches by area (30 Oct 2026)

- **Choice:** Mark's rule across his projects (PigMusic D-50, 30 Oct 2026). Open issues that touch the same code and the
  same risk (one subsystem, one platform) are fixed as one batch, which pays its fixed costs once: at most two Codex rounds
  (D-19), one push, one CI build; a release to production bundles a few batches. Inside a batch each fix is its own commit
  (`Refs #n`) with its own failing-before test; targeted tests run per fix, the full gates once before the first review
  round and again before the push. One platform per batch where possible; unrelated areas are never batched to save
  time, and a fix whose live effect must be proven alone ships where it can be told apart. The review focus names the
  batch, its issues and its first commit, against the commit before the batch. After round two only high findings
  block; mediums and lows stay open as issues (security ones private advisories). A batch with no high finding left
  after its rounds is pushed by Claude (D-34); each release to production still needs Mark's go-ahead.
- **Consequence:** [`../AGENTS.md`](../AGENTS.md) › How changes ship, Work in batches, Reviews.

### D-36. The live start builds its hold by playing slightly slower (30 Oct 2026)

- **Context:** #7: a new live play meets the provider's first delivery pause within ~5 s, and the fixed 30 s hold turns it
  into a ~26 s frozen picture. Measured four ways ([`evidence/2026-10-30-live-hold-variants/`](evidence/2026-10-30-live-hold-variants/README.md)).
- **Choice (Mark, 30 Oct):** RATE. The Apple player starts a live play without the fixed hold and plays at 0.97× (pitch
  kept) until it is 30 s behind the live edge, then at 1.0: the same 30 s buffer, built while the picture moves. If
  Mark finds 0.97× noticeable on his TV, the fallback is the hold that grows at each stall (GROW).
- **Consequence:** an Apple build of its own (released apart from other changes, D-35), then Mark's device check: 10 cold
  plays per test channel with a stopwatch.


### D-37. Working without Mark for batches 3b–7 (30 Oct 2026)

- **Context:** Mark will be unavailable, and no device testing (T5) is possible, while batches 3b–7 are built.
- **Choice (Mark, 30 Oct):** Claude builds, tests, reviews and pushes batches 3b–7 without asking. It deploys to
  production only when a deploy helps testing; otherwise it carries on without one. Batch 8 (#4, relay renewal: a real
  provider capture and a device test with renewal on) waits until Mark is back. A read-only copy of the production
  database sits on the Unraid test share (`/mnt/user/appdata/pigtv-test/prod-snapshot/`, owner-only, never in Git) for
  rehearsing migrations. Anything that needs Mark's approval is shown to him before he goes: the Cricket (Apple TV), F1
  iPhone and iPad, and web channel-change mock-ups were added to the "PigTV Sport mock-ups" canvas on 30 Oct.
- **Claude's defaults (Mark may change any):** new provider groups arrive hidden and are listed as "New on the provider"
  (#10); guide sync at a fixed 4:30 am, retrying after 15 min, 1 h and 3 h, with a warning under 36 h of guide (#11); a
  playlist more than 30% smaller, or a guide more than 50% shorter, is held until accepted (#42); spoiler-free and
  "Following" are server-wide, so every device agrees (#68, #67); the sport page's bells use the existing "watch when it
  starts" reminder (#69); channel up/down after a play from Home or the Top Shelf follows the guide order (#13); the web
  player's own preferences stay in the browser, and Show all / Hide all ask with counts and can be undone (#9, #16).
- **Consequence:** issues stay open until Mark's device checks after his return (AGENTS.md › Work tracking).

### D-38. Process reset: one review round, closing on evidence, cheaper gates (31 Oct 2026)

- **Context:** the week since 24 Oct: 36 server pushes at ~10 min of CI each (83 of 213 commits were docs- or test-only
  and each still built and published an image), 17 Apple pushes at ~23 min each plus `test.sh push` (25–40 min) before
  every commit, two Codex rounds per batch, and 183 open issues of which 104 had a fix on `main` waiting for Mark's
  check. Mark asked for less time in gates, fewer immaterial issues, and the sport front page first.
- **Choice (Mark, 31 Oct):**
  1. **One Codex round per batch**; a second only when round one leaves a high finding. A finding fixed inside the batch
     is listed in the batch's evidence README, not filed; a high, or anything left unfixed, becomes a `finding` issue.
     After round two only highs block the push (D-19's cap stays).
  2. **Apple gates:** `Tools/test.sh fast` before each commit; `push` once per batch before its review round and again
     before the push; CI on every push is the full gate.
  3. **Docs-only pushes skip CI** in both repos (`docs/**`, any `.md`, the issue templates). Docs-only commits have no
     build number.
  4. **Closing on evidence:** Claude closes an issue once its fix is pushed with T1–T3 evidence (the failing-before test;
     the rig for user-visible work), in a comment naming the build. An issue whose acceptance names T5, or labelled
     `needs-device-test`, waits for Mark's device report; those steps live on his Test Round checklist, not as issues. A
     closed issue is reopened if a device check contradicts it.
  5. **The issue list holds live work only:** fixed issues closed under 4; the sport family tracked under #21; device
     checks on the Test Round; P3 items parked under one label and one tracking issue.
- **Consequence:** `AGENTS.md` › How changes ship, Work tracking, Reviews (both repos); `docs/TESTING.md` › Tiers;
  D-19, D-34, D-35 and D-37 read with this where they say two rounds or that Mark closes.
- Amended by D-77 (22 Nov): the Apple push waits for the MacBook gate, not GitHub's Apple CI. Amended by D-78: an issue whose acceptance names T5 no longer waits for the device check.

### D-39. The Sport front page, the following model, and opening on Sport (31 Oct 2026)

- **Context:** the Live now dashboard (C-O) was built but never became a page people open; Mark reviewed seven mock-ups
  on 31 Oct (a baseline, options A–C, blends 1–3 of A and C) on the "PigTV Sport mock-ups" canvas.
- **Choice (Mark, 31 Oct):**
  1. **Front page = Blend 1.** Under the app's tabs: the followed sports as tiles (live dot, one line, press for the
     sport's page); a **hero band** (left: the selected follow's live event, or their next game with Remind me and
     Record; right: the followed teams and drivers as a list that flips the hero); then **a rail per followed sport**
     (live cards first, then results and next starts, each with its action). With more than three follows the list
     keeps the band's height: compact rows, live first then soonest, a "N more" row. Nothing comes from a sport that is
     not followed.
  2. **Following model:** a sport is followed first; inside a followed sport a team or driver can be followed. One
     household store (sports → teams) replaces the dashboard's admin keyword list and the pages' separate following.
  3. **Hero rule:** a followed team or driver live (closest to finishing wins a tie) → else a live event in the
     highest-ranked followed sport → else the next start for a follow → without the scores feed, the guide's live sport
     channel. Sticky until the event ends unless a follow goes live; long press "Make this the hero" overrides.
  4. **Team badges** beside every score and team name, from the feed's logos, with the monogram disc as fallback.
     Circuit maps are served as PNG.
  5. **The app opens on Sport.** Home moves to second place as **TV** (Recently watched, Favourites on now, Starting
     soon). Plays record which tab they started from; after two weeks of use Mark decides whether TV stays or Recently
     watched becomes a row at the foot of the Guide.
- **Consequence:** #21 (the brief and its addenda); `DESIGN.md` › Sport pages; the server batch adds the data the page
  needs to C-O (followed flag, next-up, per-channel airing times, results, logos, one following store); Apple TV first,
  then iPad (the same page at iPad scale, one column in portrait), iPhone after #177.

### D-40. Every sport through one league page, TestFlight from build 90, and sport pages fail closed (31 Oct 2026)

- **Context:** Mark wants a sport experience covering every sport quickly. His developer account cleared on 31 Oct.
  Apple 90's two Codex rounds found three spoiler highs (#192).
- **Choice (Mark, 31 Oct):**
  1. **No more bespoke mock-ups** for other sports until NFL, Cricket and F1 have been tried on a device. Every other
     ESPN team league gets one general server page (C-T, 0388) and, after that device check, one Apple page design.
     Sports without two teams (tennis, golf, UFC, IndyCar, NASCAR) need their own matching work and come later.
  2. **TestFlight replaces one-off device installs** from build 90 (internal testing). The Mac keeps the API key
     outside the repositories (`~/.pigtv-testflight.env`). Signing needs the login keychain, so an upload runs in the
     Terminal panel, where Mark types the Mac password.
- **Choice (Claude, recorded):**
  3. **Overrun (#191, 0386–0387):** while the delayed score feed says a game is live, its ended airing (≤ 4 h) is
     reported as airing until now + 10 min, rolling. On the pages, this applies only while their last good ESPN answer
     is ≤ 15 min old.
  4. **Spoiler choice fails closed (Apple 90):** an unknown household spoiler choice hides scores on every sport page
     and the front page. That covers reopening, a failed read, and an answer older than the latest read.
- **Consequence:** C-O, C-P to C-T in `docs/CLIENT-CONTRACT.md`; ROADMAP › Now; the Test Round page is checked on
  TestFlight builds.

### D-41. Following: sport → league → team, per account, from fixtures only (1 Nov 2026)

- **Context:** after a night of testing, Mark asked to settle how sports, leagues and teams are chosen before more pages
  are built. Today a "sport" is really a league (EPL, UEFA and NFL side by side), teams are stored per league, the list
  is shared by the household (D-39), and the dashboard makes a second card from the guide whenever a listing does not
  match an ESPN game. Facts checked on 1 Nov: ESPN gives a team one id across competitions (Arsenal 359, Australia 628);
  a cup's team list fills in only as clubs enter (no Arsenal in the FA Cup until January); international cricket comes
  as one-off tours, never a fixed league (54 competitions listed for Nov 2026–Apr 2027, 12 of them men's tours); the
  Australian Open is in ESPN's ATP feed, marked `major`, with every draw.
- **Choice (Mark, 1 Nov):**
  1. **Three levels.** A sport (Football) holds leagues (EPL, Champions League), and at least one league must be picked.
     Teams or individuals are optional, picked from the chosen leagues only, each team once however many of those
     leagues it plays in, and highlighted in all of them.
  2. **A followed team shows only in leagues you picked.** The app suggests the other competitions it plays in: when
     you follow it, and again when it gains a fixture in a new one (the FA Cup third round). "No thanks" is remembered.
  3. **Per account, not per household** (replaces D-39 point 2). Each account has its own sports, leagues, teams, order
     and spoiler-free switch, synced to every device signed in to it. New accounts start empty; only Mark's account
     takes over today's follows, for testing.
  4. **Groups where the feed has no fixed league.** Cricket and football each offer *International (men)* and
     *International (women)*, which take in tours, qualifiers, friendlies and World Cups on their own; club
     competitions are picked by name under headings (cricket: Franchise, Domestic, A teams and youth; football:
     Domestic leagues, Domestic cups, European club competitions, Women's). Champions League and Europa League become
     separate leagues. A group shows tournaments in full, and tours, qualifiers and friendlies only for nations the
     account follows (everything when it follows none).
  5. **Motorsport follows drivers only;** backing a team means following both its drivers.
  6. **Tennis and golf have a majors league:** Grand Slams (men's and women's draws together), ATP Tour, WTA Tour;
     Majors, PGA Tour, DP World Tour, LIV, LPGA. A major appears only under its majors league; players are followed
     across all.
  7. **A curated list only** (about 60 leagues, PRODUCT.md › Sport), no search of ESPN's whole catalogue.
  8. **The fixture is the only source of games.** Every league has a fixture feed: ESPN; AFL's own API for AFLW;
     Champion Data for NRLW and Super Netball; MotoGP's API; Supercars' calendar page. The guide only attaches channels
     to a fixture's game and never creates one; an unmatched airing leaves the game without Watch ("No TV listing
     found"), never a second card.
  9. **Men's and women's sides are separate teams** (Adelaide Crows and Adelaide Crows AFLW).
  10. **The account's order** sets sport tiles, dashboard rows, sport-page tabs and the hero's sport rank; on the Live
      dashboard a league with a live game moves to the top until it ends.
  11. **"Record every game"** on a followed team creates a household recording rule on that team's fixture, shown in
      Recordings with who set it; unfollowing asks whether to keep it.
- **Choice (Claude, recorded):** a sport with one league picks it automatically and its page has no tabs; removing a
  league removes, after a warning, the teams that play in no other picked league; recording rules and guide sport
  detection stay household-wide, and the server fetches each league any account follows once; Settings gets a Sport
  section on every platform; Super Netball's eight badges are added by hand, AFLW and NRLW reuse their clubs' logos.
- **Consequence:** PRODUCT.md › Sport › Following; build issues #193–#200 (ROADMAP › Now); C-R's household
  preferences and C-O's guide-only cards are replaced through `docs/CLIENT-CONTRACT.md` when each issue lands.

### D-42. Sport revamp: scope and five clarifications (1 Nov 2026)

- **Context:** after D-41, Mark asked which open issues belong to the revamp and for every open question to be asked
  before the build.
- **Choice (Mark, 1 Nov):**
  1. **Deployed and tested as a whole** once the revamp is complete, not batch by batch, unless a deploy is needed.
  2. **Fifteen open issues join the revamp:** #29, #12, #52 (server), #187, #186, #177, #190, #18 (Apple), #64 (web),
     and #20, #22–#24, #191, #192 in the combined test (ROADMAP › Now).
  3. **The admin Sports keyword list is retired.** The leagues any account follows (and marked sport categories)
     decide which guide programmes are sport.
  4. **Recording clashes (#12): the first scheduled wins** and keeps the connection; the other is flagged ("Clashes
     with …") in Recordings and on the game's card until someone chooses. Clashes show when scheduling (D of 30 Oct).
  5. **Coverage before play (#203):** while a game's coverage is on and play starts within about 30 minutes, it reads
     **"On air · starts 3:10"** with the live dot, Watch and a place among live leagues; every sport, not only F1.
  6. **iPhone sport pages (#177) split into sections** (Games · Results · Table; F1 Weekend · Results · Championship),
     three mock-up options for Mark before any build; Apple TV and iPad keep the full page.
  7. **"Record every game" recordings are kept** until deleted by hand; retention stays with #40.
- **Consequence:** the issues named; ROADMAP › Now; PRODUCT.md › Sport › Following.

### D-43. Apple TV sport pages: one banner everywhere, and a layout per sport (1 Nov 2026)

- **Context:** with tennis, golf, UFC, IndyCar and NASCAR cards built (0406–0408, #197) but no pages, Mark asked for
  three to five mock-up options for every kind of sport page, the existing F1, NFL and Cricket pages included, so the
  whole platform feels like one experience: Apple TV first, then iPad, then iPhone. That reverses D-40 point 1. The
  options are on the canvas "PigTV Sport mock-ups" (rounds 1–3); each draws only what the sport's feed supplies.
- **Choice (Mark, 1 Nov):**
  1. **Bespoke mock-ups again** for every page type, before the device check D-40 point 1 waited for (supersedes it).
  2. **One banner on the front page and every sport page:** the hero and a list in one header (follows on the front
     page, the sport's leagues on a sport page). It grew out of a league banner Mark liked (shell C), merged with the
     front page's hero so the two never look alike but mean different things.
  3. **The list shows four items and scrolls in place;** it keeps the account's order, with anything playing moved to
     the top (as D-41 point 10 does for leagues), replacing "live first, then soonest".
  4. **A sport with one league, or only one picked, gets a full-width banner** with no list.
  5. **The front page loses its sport tiles** (D-39's tiles); rail headers open the sport pages.
  6. **Per sport:** motorsport, fixture leagues, cricket and UFC take the lead-and-columns layout (DESIGN.md › Apple TV
     sport pages); tennis takes rails, its Your players rail only when a followed player plays; golf takes the
     leaderboard with your players' cards and Also this week beside it, no rounds column.
- **Choice (Claude, recorded):** a sport page's hero follows C-R's order within that sport, and with nothing live or next
  for you shows the league's next game; followed teams keep the pink tint and star; tennis set scores and golf round
  strokes are confirmed on a live event before the build relies on them.
- **Consequence:** DESIGN.md › Sport pages › Apple TV sport pages; C-R's follow order and tiles change through
  `docs/CLIENT-CONTRACT.md` when the build lands. Order (Mark, 1 Nov): build and test on the Apple TV first, then
  the iPad and iPhone mock-ups together (D-42 point 6).

### D-44. Apple TV app screens beyond Sport: one menu, one record flow, the TV tab retired (2 Nov 2026)

- **Context:** with the Sport pages chosen (D-43), Mark asked for 3–5 mock-up options for every other Apple TV screen
  and menu, with one option per screen in the Sport design, on a new canvas "PigTV Apple TV app mock-ups" (round 1:
  every screen; round 2: the consolidated set). He also asked to retire the TV tab (formerly Home, #216).
- **Consolidation (Mark agreed):** one long-press menu with Record first, on the Guide and Sport alike; one record flow
  (that menu, then a full-screen record page for anything more); "Channel and favourites" folded into the channel page;
  Scheduled, Recording rules and Needs attention on one page; one confirmation style; Search and Jump to on one page;
  Spoilers & delay moved into Settings › Sport; the recording tile menu dropped (long press opens the recording).
- **Choices (Mark, 2 Nov):**
  1. Tabs: Sport · TV Guide · Recordings · Settings, opening on Sport. Recently watched is dropped, not re-homed.
  2. TV Guide: the full grid with a slim focus strip (round 1, B).
  3. Recordings: no library; one featured recording across the top, the other recordings as large cards, Coming up
     as a slim strip along the bottom (round 2, row 10 C). Scheduled opens from the strip: two columns (round 2, A).
  4. Long-press menu: a card beside the focused programme or Sport card (round 2, A/D).
  5. Record page: the centred sheet (round 2, A; round 1 screen 9 A), shared with Sport.
  6. Programme details stays a page: hero card (round 1, A). Channel page: hero and day list (round 2, A).
  7. Search with Jump to: side by side (round 2, A).
  8. View recording: full-screen art with an info bar, real team logos for sport (round 1, C).
  9. Delete, cancel and remove-rule act at once with Undo for 10 s; no confirm dialogs. Sign out keeps a confirm,
     inside its row (round 1, Account C), as it cannot be undone.
  10. Settings: a menu beside the page (round 1, A); Settings › Sport in the same frame (round 2, A).
  11. Sign in: two steps, server then two big tiles (round 1, C). Server unreachable: the retry ring (round 1, C).
  12. iPad and iPhone (same canvas, page "iPad and iPhone"): the iPad follows each Apple TV choice closely (top tabs,
      split view in Settings). The iPhone takes the one-column version (A) of every screen, except Recordings: a
      swipeable card stack with Coming up as a pull-up sheet (C). The iPhone guide keeps today's behaviour: upright it
      lists what is on now; sideways it is the scrollable grid.
      The tabs stay the system TabView, so the iPhone keeps its Liquid Glass bottom bar and the iPad its floating
      top bar (Mark, 2 Nov): no custom-drawn tab bar.
  13. Sport on iPad and iPhone (D-43's pages): the iPad follows each Apple TV page; on the iPhone the front page is a
      short swipeable carousel of follows (212 pt cards) then Now and next, and every sport page uses the same pattern
      (its leagues as chips, its items in the carousel, its own lists below). Below the carousel, each group (a sport on
      the front page; Live, Later today, the grid, the leaderboard on a sport page) is one card under a "Name ›"
      header, rows on one grid with the time and channel on a second line. Fixture rows: logo, Team v Team, logo,
      left-aligned, with the score right-aligned on the same line.
  14. Brand check against Pig family 1.7.0 (Mark: apply all, 2 Nov): brand tokens only (canvas #15111A, surface
      #1E1925, danger #EF4444, warning #F59E0B); the corner bloom on every page; Apple TV focus is the pink ring over a
      22% pink fill (as TVActionStyle today), not the white fill of the D-43 mock-ups; one rose primary action per
      screen; the PigTV mark on tab pages and the stacked lockup on sign-in; figures in SF Pro Rounded with tabular
      digits; no ticks for app-owned state; Apple TV heroes 32 pt.
- **Consequence:** DESIGN.md › Apple TV app screens; #216 carries the tab change. Next: the build, Apple TV first.

### D-45. Production follows a release tag, never `latest` (7 Nov 2026; mechanism Claude's, rule Mark's of 4 Nov)

- **Context:** production's template followed `:latest`, so a Force Update shipped whatever CI built last: 0476 went
  live on 4 Nov with 0452–0476 untested on the devices (#236).
- **Choice:** `:latest` stays the rig's. Production follows `:release`, moved only by `release.yml` on a `v*` git tag or
  a manual run, and only to an image CI already built and tested for a commit on `main` (promotion, not a rebuild). A
  release is named `v<build>`.
- **Consequence:** a release is a deliberate step on Mark's go-ahead; rollback is releasing the earlier version again.
  `verify-build.sh` fails if `docker-publish.yml` gains a tag or release trigger or publishes `:release`, or `release.yml` gains another trigger.

### D-46. A fix for a round-two high gets a narrow Codex check of its own (7 Nov 2026)

- Amended by D-90 (10 Dec): another high goes to an Opus reviewer first, not straight to Mark.
- **Context:** D-38 allows a second Codex round when round one leaves a high, and after round two only highs block the
  push. It said nothing about the fix for a round-two high, which is the batch's newest code and was written to close a
  hole a reviewer had just found; read literally, it shipped on its failing-before test alone (batch 2, 0480).
- **Choice (Mark, 7 Nov):** the commits that fix a round-two high get one narrow Codex check (`--base` the commit before
  the fix, focus: the fix only). Clean: push. Another high: it goes to Mark rather than another round. Medium and low
  findings from the check are handled as in D-38. Amends D-38 point 1; D-19's cap otherwise stands.
- **Consequence:** AGENTS.md › Reviews says so; the batch's evidence README lists the check and its verdict.

### D-47. Doc budgets: the client contract stays one file, old evidence is history (7 Nov 2026; Claude, from the audit)

- **Context:** the 6 Nov audit (#242) found `CLIENT-CONTRACT.md` at 1,025 lines against the 600-line budget and 13
  evidence READMEs from before the audit at 62–209 lines against 40, so `verify-build.sh` warned on every run.
- **Choice:** the contract stays one file with its own budget of 1,200 lines: the Apple client and its reviews read it
  end to end, and it is linked by section from both repos and the tests, so a split would cost more than it saves.
  Evidence folders dated before 7 Nov 2026 are frozen history, like `docs/archive/`: the 40-line budget applies from
  that date. D-22's other budgets stand.
- **Consequence:** `verify-build.sh` › Doc size budgets; a contract nearing 1,200 lines is the signal to split by area.

### D-48. Every recording is segmented (8 Nov 2026; Mark)

- **Context:** the 7 Nov F1 qualifying recording kept 6 minutes when a weekly backup stopped the container; 0490 made a
  segmented recording resume after a stop, which a part-based one cannot.
- **Choice:** Mark: "we should always use segmented anyway at this point". From 0494 the switch is gone: a stored "off" is
  dropped once, and the web no longer offers it.
- **Consequence:** the part-based path stays in the code for its tests only; [`architecture/recording.md`](architecture/recording.md).

### D-49. Apple CI: a push runs build, contract, unit and playback; the full UI run gates TestFlight (10 Nov 2026; Mark)

- **Context:** the 10 Nov audit (#269) measured an Apple push at about 23 minutes, most of it UI tiers that had also
  just run on the Mac.
- **Choice:** every push runs the build, the contract checks, the unit tests and the playback tests. The full UI tests
  are a required step before a TestFlight upload, for that commit. No nightly run: releases are irregular and TestFlight
  is the milestone. The regression UI tests run once per batch on the Mac before the push, not twice. Amends D-38.
- **Consequence:** `PigTV-Swift` `ci.yml`, `Tools/testflight.sh` (refuses to upload without the pass), its `AGENTS.md`
  and `TESTING.md`.
- Superseded by D-77 (22 Nov): the MacBook runs the unit, interface and speed tests before every push; GitHub's Apple CI is a non-blocking backstop.

### D-50. Server CI: a sport-only or web-only push skips the ffmpeg test files (10 Nov 2026; Mark)

- **Context:** #269: a server push waited about 7 minutes whatever it touched, and ran the suite on two Node versions.
- **Choice:** a push that touches only files on the workflow's listed sport or web paths skips the test files that need
  ffmpeg. Any other change, and any path not on the list, runs the full suite; so does every release before it
  promotes. No nightly run. Amends D-34.
- **Consequence:** the safe paths are listed in `scripts/ci-test-plan.js`, nowhere else; `release.yml` runs the full
  suite; [`TESTING.md`](TESTING.md).
- **As built (10 Nov):** no sport file under `server/` is on the list, because recording, the sync or `server/index.js`
  requires every one of them; a test fails if a listed server file is required by an unlisted one. So the short run
  covers web-only pushes (`public/js`, `public/css`, the two HTML pages) and skips 7 files, and only when the commit
  before the push already has a published image.

### D-51. Codex: sport and web batches fix highs only, and every finding's fix goes back to Codex (10 Nov 2026; Mark)

- **Context:** #269: review rounds on sport and web batches spent most of their time on mediums and lows; and under
  D-38 and D-46 a fix for a round-one finding could ship on Claude's own say-so.
- **Choice:** for sport and web batches only highs are fixed in the batch; mediums and lows are listed in the batch's
  issue. Every fix made for a finding goes back to Codex for sign-off before the push, even as one narrow check: Claude
  never signs off its own fix. Recording, playback, providers, sign-in and the client contract keep the full rule.
  Amends D-17, D-19, D-38 and D-46.
- **Consequence:** AGENTS.md › Reviews in both repos.

### D-52. Node 24 is the only supported runtime (10 Nov 2026; Mark)

- **Context:** CI ran every test on Node 22 and 24; the image and every deployment run 24.
- **Choice:** Node 24 only. The Node 22 CI leg goes and `engines` is `>=24`.
- **Consequence:** `test.yml`, `package.json`, AGENTS.md › Commands.


### D-53. The Apple app requires a server with the Sport front page (10 Nov 2026; Mark)

- **Context:** #277: the app compiled three generations of the Sport tab and a second code path for every flag an
  older server might not send, although the server has sent those flags as constants for many builds.
- **Choice:** the app may require a server that has the Sport front page and the flags it now always sends. Sport
  generations 1 (events list) and 2 (dashboard) and the old-server branches are removed.
- **Consequence:** the Apple app's Sport files and `/api/info` handling; [`CLIENT-CONTRACT.md`](CLIENT-CONTRACT.md).

### D-54. Scores switched off: the Sport tab is the front page without scores (10 Nov 2026; Mark)

- **Context:** #277: with scores off on the server the app fell back to an older Sport screen.
- **Choice:** no separate screen. The Sport tab shows the front page, without scores.
- **Consequence:** the Apple app's Sport tab no longer chooses a screen by `sportFront` or `sportsDashboard`.
- **As built (10 Nov, server 0503):** every game card, a future game's included, comes from the score collector, so
  with it off the page carries the followed sports and the links to each sport's page and no game cards. Drawing the
  games as future-style cards from the fixture list is #282. `features.sportFront` still says whether scores are collected.

### D-55. Focus never warms a channel (10 Nov 2026; Mark)

- **Context:** #277: the docs said a focused live Sport card warms its channel; only the generation 1 screen did it.
- **Choice:** no warming when a live card has focus (brand 1.8: focus never takes a stream). The warming-on-focus code
  goes with generation 1; only the player's channel-up/down target warms.
- **Consequence:** the Apple repo's `docs/ARCHITECTURE.md` › Performance and its `ChannelWarmer`.

### D-56. The part-based recording path is retired (10 Nov 2026; Mark)

- **Context:** #271: after D-48 the part-based (`.ts`) capture path could be reached only by tests, yet failover, guide
  end, event end, schedule edits and share hangs were proven on it, not on the segmented path production runs.
- **Choice:** Mark: retire the path, after moving across the tests that have no segmented twin. Ad detection during
  capture, reachable only from that path, goes with it. Amends D-48.
- **Consequence:** `recordingEngine.js` captures segmented only and `PIGTV_PART_RECORDINGS` is gone; recordings already
  on disk from the old path still play, list and delete; [`architecture/recording.md`](architecture/recording.md).

### D-57. The oldest database PigTV opens is one from build 0476 (10 Nov 2026; Mark)

- **Context:** #270: about 280 lines of one-time migrations (db.json import, provider consolidation, stored badges,
  tvg_id fill, retired settings, the admin Sports keyword list) had run on every database in use; production was on 0502.
- **Choice:** a database last opened by build 0476 (v0476) or later opens; anything older (a lower `schema_build`, data
  with no build recorded, a `db.json` never moved in) is refused at start, untouched, with one message: start v0502 once,
  then this version. The one-time migrations go. Four start-up steps stay because today's code still writes rows they
  fix: the stable-id, favourite and history backfills, and the favourite id clean-up.
- **Consequence:** no upgrade straight from before 0476, and no restore of a backup older than 0476 without v0502 first;
  `services/dbMinimum.js`; [`OPERATIONS.md`](OPERATIONS.md) › Restore.

### D-58. Production stays on `:latest` (14 Nov 2026; Mark)

- **Context:** the 14 Nov read-only check found production's container on `ghcr.io/maroge1990/pigtv:latest`, not
  `:release` as D-45 says; both pointed at 0579, so nothing had shipped unreleased yet.
- **Choice:** Mark: keep `:latest`. Amends D-45: `release.yml` and `:release` stay (a named version to roll back to),
  but production no longer waits for them.
- **Consequence:** every green push to `main` reaches production at Mark's next Force Update, so a server push is
  treated as a deploy: its T1–T3 checks and reviews pass first, and Mark is told what a Force Update would bring in.

### D-59. A recording with every provider down keeps trying until its end (14 Nov 2026; Mark)

- **Context:** #288: a recording gave up after 20 resumes (about 5 minutes with every provider down), and once every
  provider was held back only the primary was retried, so a backup that came back first was not used.
- **Choice:** Mark: keep trying every provider, in turn, until the scheduled end; never end early because the feeds
  dropped. Pace: one try per provider at once, then one per 15 s tick; after 10 minutes of outage at most once a minute
  (Mark, the same day, so a long outage does not hammer a provider's account).
- **Consequence:** no resume cap; a recording's route (`plan(…, { keepTrying })`) lists every held-back provider, the one
  that failed longest ago first. A viewer's play is unchanged. [`architecture/recording.md`](architecture/recording.md).

### D-60. A stall on a channel's only provider stays out of its breaker (14 Nov 2026; Mark)

- **Context:** #304: since 0576 a silent recording on a channel with one provider counted toward that provider's
  breaker, so Status could show it down and the provider-down notice could fire for one quiet channel.
- **Choice:** Mark: such a stall is not held against the provider. Real failed connections (refused, errors) still count.
- **Consequence:** applies to a channel with no backup link even when backups exist (`route.oneProvider`).

### D-61. A recording stopped for low disk space says so and sends a notice (14 Nov 2026; Mark)

- **Context:** #286: a recording stopped because appdata ran low ended "completed" with no reason.
- **Choice:** Mark: the schedule says "Stopped early: free space in appdata ran low", and a `disk-low` notice is sent.
- **Consequence:** a new webhook event, listed in [`PRODUCT.md`](PRODUCT.md) and the Settings hint.

### D-62. iPhone and iPad run from iOS 17; the Apple TV stays on tvOS 26.5 (9 and 14 Nov 2026; Mark)

- **Context:** #262: Mark wants the app on iPads running iPadOS 17 and later; the iOS target was 26.5.
- **Choice:** Mark: iOS and iPadOS 17.0 is the minimum, tvOS stays 26.5. Amends D-12's minimum OS line. The newer
  looks (Liquid Glass, scroll geometry) are kept on 26 and replaced by the nearest older ones on 17 and 18. On 14 Nov
  Mark chose not to download an iOS 17 simulator: 17 is checked by compiling and on his iPad, not in a simulator.
- **Consequence:** `PigBackDeploy.swift` in the Apple app holds every fallback; a new API newer than iOS 17 goes through
  it (the compiler refuses one that does not). Apple 240 and 241.

### D-63. Re-encodes run at fixed values; hardware and User-Agent settings are admin-only Advanced; no web upscaling (14 Nov 2026; Mark)

- **Context:** #322: the Apple apps read no server setting, yet the web offered transcode choices (resolution, quality,
  audio mix), upscaling that forced a re-encode on every web play, and player comforts stored on the server.
- **Choice:** Mark: a re-encode is always 1080p, medium quality, audio mix auto; the hardware encoder, GPU decode, CPU
  scale and User-Agent stay, in an Advanced block only admins see; web upscaling is removed; the overlay shows 5 s and
  the last volume is always remembered. The other playback switches (in-stream recovery, standby, warming) stay.
- **Consequence:** the retired keys are in `server/retiredSettings.js` and `settings.get()` never hands one out, so an
  old stored value changes nothing; default installs keep byte-identical ffmpeg arguments (the golden test). Server 0639
  to 0643. `sharedIngestEnabled`, `maxProviderStreams`, `viewerIdleTimeoutSec` and `recordingPromptLeadMin` were read
  and kept: code paths in admission, ingest and recording still use them.

### D-64. TestFlight uploads are cloud-signed over plain SSH, with no keychain (15 Nov 2026; Mark)

- **Context:** an upload needed the Mac's login keychain unlocked, so Mark had to type his Mac password in a terminal
  tab for every release. Piggyback already uploads without it.
- **Choice:** Mark: do it Piggyback's way from the next release. `Tools/testflight.sh` archives unsigned and the export
  is signed by Apple's cloud-managed distribution certificate, authorised by the Admin-role App Store Connect API key
  (an App Manager key cannot cloud-sign). The build number stays the project's (`Tools/bump-build.sh`), not the commit
  count, so builds and commit subjects keep one number. D-49's full UI run still gates an upload.
- **Consequence:** an unsigned archive carries no entitlements, so the script stamps the App Group back on with an
  ad-hoc signature before the export (checked 15 Nov: app and Top Shelf signed "Apple Distribution" with
  `group.au.markrogers.PigTV`, both platforms, via `--export`, which uploads nothing). Device installs
  (`install-device.sh`) still use the keychain.

### D-65. Channel pickers: one row per channel with its best measured quality; touch and hold opens its qualities (16 Nov 2026; Mark)

- **Context:** #265/#266: an F1 race listed Sky Sports F1 about a dozen times. The channel audit (#331) showed the
  copies are real quality versions (4K, 1080p, 720p, SD; 50 or 25 fps), and that names lie: 18 of 62 names stating a
  quality measured something else. Mark compared four Apple TV layouts and three iPhone layouts on a mock-up canvas.
- **Choice:** Mark picked option C. Apple TV and iPad: one row per channel name (a simulcast on another channel stays
  its own row), with one chip per measured quality and frame rate, best first; copies with the same name, quality and
  frame rate fold into one chip. iPhone: one row per channel showing its best quality; a tap plays (or, before the
  game, records) the best copy, and touch and hold opens the row in place with the quality chips (scrolling sideways)
  plus Record… and, before the game, Watch at the start time. Web follows: the iPad layout in a wide window, the iPhone
  one in a narrow window (as #326). A quality the audit or a play has not measured shows a dashed badge taken from the
  name; a blank (placeholder) copy is not offered; a channel in one quality has no chips to choose.
- **Consequence:** the badge comes from the measured stream (#265 step 2), so the server needs a stored measurement per
  channel and the client contract gains a channel's qualities; watch and record still pick the best working copy and
  fail over as before (#332). Grouping is display only.

### D-66. Top Shelf shows live games with scores unless the game is being recorded; search stays the side-by-side page (16 Nov 2026; Mark)

- **Context:** #232 and #57: Mark compared four Apple TV options for each on mock-up canvases.
- **Choice (Top Shelf):** option A, the carousel: one slide per live game (followed teams first, then other live games in
  followed leagues) with both teams' badges and where the game is up to, and Play (the best channel) and Game card
  buttons. Scores follow the account's Scores setting, and a game that anyone in the household is recording shows
  "Recording" in place of its score: the only reason to hide a live score is a game saved for later. With scores off,
  or the setting unknown, the slide shows where the game is up to. Switching scores off clears the saved Top Shelf at
  once (the #192 stale-choice risk).
- **Choice (search):** option A, today's side-by-side page (D-44) kept, with Search / Jump to and grouped results
  (team, games, programmes, recordings), reached from a magnifier in the top bar of every page rather than only from
  the Guide. No Search tab.
- **Consequence:** Top Shelf needs the household's active recordings next to its live games; search needs the server's
  programme search (#57's index) and the programme fields of #56.

### D-67. Players: a sport player that lists live games, a guarded Go to live on recordings, the quality badge everywhere (16 Nov 2026; Mark)

- **Context:** #58 had blended two needs into one "overlay rework". Mark: the live and recording players work well
  and stay as they are; a game opened from Sport needs a list of games, not channels; a recording still in progress
  needs a way to catch up to live.
- **Choice:** (1) #334: from Sport, the list that shows nearby channels lists the other live games instead, as score
  cards (badge, code and score per team in fixed columns, a divider at the same place on every card, then league and
  where the game is up to), in exactly the channel list's look on each platform; selecting one plays its preferred
  channel with no picker; scores follow D-66. (2) #335: Go to live on an in-progress recording is never a pop-up, always
  the last action, red with its own icon, and followed by an 8-second "Back to <time>" undo. (3) Every player shows the
  D-65 measured quality badge in place of today's resolution tag. The iPhone's player panels are see-through like the
  iPad's.
- **Consequence:** building any of these needs simulator screenshots of the Apple TV, iPad, iPhone and web players
  side by side, confirming they look the same (Mark's condition). #58 stays as the audit's other player inputs.

### D-68. Sport cards: select plays or records, hold for the rest; Remind me only in the hold menu (18 Nov 2026; Mark)

- **Context:** from TestFlight 291, Mark found the card actions scattered: select opened a details page for an upcoming
  game, Remind me had its own buttons, and the hold menu differed by platform and page.
- **Choice:** selecting a game card plays its preferred channel when live, opens the recording options when it has
  not started (including a game no channel lists yet), and plays its recording when it has finished (the whole
  recording, else one still finishing; nothing when there is none). Holding a card opens a menu on the card itself:
  live, Watch another channel and Record; upcoming, Record and Remind me; Make this the hero stays on the front page.
  Remind me appears nowhere else. The game details page is retired. The same rules apply on Apple TV, iPad, iPhone and
  the web (#345).
- **Consequence:** a recording carries the game it records (`gameId`, C-M), so a finished card can find it.

### D-69. The splash plays in full and the pig flies into the Home header (18 Nov 2026; Mark)

- **Context:** the splash switched to a second pig drawing halfway, vanished before the logo registered, and cut hard
  into the app (#342). Mark chose option C of four animated mock-ups.
- **Choice:** one pig from the launch frame to the end; the name alone fades in under it; then the pig glides into
  its place in the Home page header as the page rises in, about 3.2 s from launch. The splash holds its full length
  even when start-up is quicker. This replaces PigBrand's rules that the splash never adds delay (brand 1.8 §8) and
  that the wordmark image is not used on its own (§3) for the splash only. No splash without a saved sign-in, as
  before; Reduce Motion gets a plain cross-fade.
- **Consequence:** PigBrand's guide should record the exception at its next release.

### D-70. Release jobs run in Xcode Cloud; the Mac does quick checks, one PigTV job at a time (18 Nov 2026; Mark)

- **Context:** the Mac clogged on 18 Nov (three PigTV builders testing at once beside two other projects; SSH refused,
  then a reboot). Mark has free Xcode Cloud hours (25 a month).
- **Choice:** the full Apple test run, both archives and the TestFlight upload run in an Xcode Cloud workflow started at
  release time, never on every push. The Mac keeps quick simulator checks of unpushed work, one PigTV job at a time,
  shutting down only its own simulators and deleting its build files afterwards.
- **Consequence:** Mark does the one-time Create Workflow and GitHub access in Xcode on the Mac; the workflow fetches
  the server's `test/golden` for the contract checks. Until then TestFlight uploads stay on `Tools/testflight.sh`.
- Superseded by D-77 (22 Nov): the MacBook is the test gate before every push (it is no longer shared); Xcode Cloud stays for TestFlight (D-75).

### D-71. Every return from the background starts from scratch: the opening tab, at its top, with the splash (18 Nov 2026; Mark; replaced by D-73)

- **Context:** the splash's pig flies into the header (D-69). That works only when the header is on screen at a known
  place, and a return to a scrolled page or another tab left it nowhere to land.
- **Choice:** each background→active return resets to the opening tab, scrolled to the top, and plays the splash
  (Apple 320). A minimum time away (5 minutes was suggested) is still open with Mark.
- **Consequence:** a quick switch away and back loses the place on the page; the player is not interrupted while it plays.

### D-72. Record waits while a cancellation is in progress (18 Nov 2026; Mark)

- **Context:** cancelling a schedule that is recording takes time to stop. A new Record for the same programme or game
  during that time raced the cancellation (#347).
- **Choice:** the server marks the schedule `cancelling` (0861), and a new request makes a new schedule. Clients show a
  disabled "Cancelling…" in place of Record until the cancellation has finished.
- **Consequence:** the Apple client's part is held from build 320 (see #347); until it ships, the client lists the
  row as "Cancelling".

### D-73. The splash plays on a cold launch only, and lands on a page that is already still (19 Nov 2026; Mark; replaces D-71)

- **Context:** on TestFlight 324 the splash replayed on every return from the background (D-71), and on iPad and TV the
  Sport page shifted just after the pig had landed.
- **Choice:** the splash plays only when the app starts fresh (it was not in memory). A return from the background
  shows exactly where Mark left it: same tab, page and scroll position, with no splash and no reset. On a cold launch the
  splash waits until the opening page has loaded and laid out, up to a few seconds, before the pig flies into its header.
- **Consequence:** a slow server makes the splash a little longer; past the cap it hands over anyway.

### D-74. The server refuses Record while that airing's recording is still being cancelled (19 Nov 2026; follows D-72)

- **Context:** D-72 had clients wait while a cancellation runs, but the server still accepted a new request, so two
  devices acting within seconds could start a replacement while the original was stopping (#347, Codex sign-off).
- **Choice:** `POST /recordings/schedule` answers 409 `cancelling` while the same airing's recording is being
  cancelled, checked in the insert's transaction (a recording rule's own moves are unchanged). A slot held by another game is not refused by the server (Mark, 19 Nov: simpler); the Apple client refuses
  an answer that names another game.
- **Consequence:** Record succeeds only once the cancellation has finished. Older Apple builds show a generic failure
  for the 409; the web and current Apple builds show the reason.

### D-75. TestFlight builds come only from Xcode Cloud, one run per finished set (20 Nov 2026; Mark; extends D-70)

- **Context:** Xcode 27's workflow editor offers only "Use scheme settings" for a Test action, and two release runs on
  20 Nov used about 1 h 52 min of the 25 free hours a month for one set of fixes. Xcode Cloud also numbers builds with
  its own counter (Apple 365 went to TestFlight as build 322), which would collide with Mac uploads near 358.
- **Choice:** `XcodeCloud.xctestplan` is the PigTV scheme's default (the Mac and GitHub CI name `-testPlan PigTV`); a
  release is an annotated `tf/<build>` tag on a CI-green Apple commit, started only once Mark says the current set of
  Apple builds is complete, never per push. TestFlight uploads no longer go through `Tools/testflight.sh`; every
  release note gives both numbers ("Apple 365 = TestFlight 322"). A test that fails only on the cloud runners for
  timing joins the cloud plan's skipped list (pinned by `TestPlanTests`) instead of a second run.
- **Consequence:** about one hour of Xcode Cloud per release; day-to-day testing stays on GitHub and the Mac.

### D-76. The Record sheet: the date once, two rows, and "Usual" Finish late is ESPN's end for a game (20 Nov 2026; Mark)

- **Context:** the record page repeated the date up to five times and asked four sections before Record (#358).
- **Choice:** one sheet on every platform: a header with the date once, a What switch (this game / every team / every
  league), a Channel row and an Extra time row that each open their own page (Channel: tick, BEST, quality; Extra
  time: Start early and Finish late as − value + with no other text), Record and Cancel; iPhone uses a half-height
  sheet. For a game ESPN follows, the usual Finish late is 0: a confirmed final stops at ESPN's end (never before the
  guide end); with no score decision, or the game gone from the catalogue, the stop is the guide end + Settings' Finish
  late (a safety net, also at start-up). Clients read the usual padding from `GET /api/settings` each time the sheet
  opens and send only what the person changed.
- **Consequence:** server 0881–0884, web 0882, Apple 366–370. #356 (recording a game that overruns) must keep this rule.

### D-77. The MacBook is the test gate for both repos before every push (22 Nov 2026; Mark; replaces D-49 and D-70)

- **Context:** the MacBook is no longer shared (D-49 and D-70 were written when it was). GitHub's Apple runs failed 16
  of 71 before 10 Nov and 3 of 29 since, mostly interface tests that pass on a retry, and one runner started 5.5 hours
  late; server CI failed 5 of 91, at least 2 from timing on slow runners. iPad and iPhone unit tests run nowhere (#53)
  and one fails unseen (#346). 4 ffmpeg tests fail on the WSL machine for tool reasons. Both repos are public, so the
  gain is time and trust in the result, not money.
- **Choice:** before every push, the gates for that repo run on the MacBook (M1 Air, 8 cores, 8 GB, Xcode 27.2, Node 24,
  ffmpeg 9.0.2; ssh host `mac`). Server: every test file with the speed budgets on, plus `verify-build.sh`. Apple: unit
  tests for Apple TV, iPad and iPhone, the interface tests and the speed tests. The tree is rsynced to
  `mac:~/pigtv-build/`; git is never run in the Mac's own checkouts; one simulator job at a time (8 GB); build folders
  are cleaned after each run (disk is tight). GitHub still builds and tests the server image on every functional push:
  it is the only publish route and is still watched (red: fix or revert at once). GitHub's Apple CI stays as a backstop
  but is non-blocking and is not watched. Xcode Cloud is for TestFlight only, one run per finished set (D-75 stands). A
  one-command runner per repo, the iPad/iPhone tier and the non-blocking Apple workflow are built in the speed
  programme's batch 1 (D-79); until then the same gates are run by hand on the MacBook. If the MacBook cannot be reached
  (try 192.168.1.35 then 192.168.1.146), ask Mark; do not push ungated.
- **Consequence:** replaces D-49 and D-70; amends D-34 and D-38 for the Apple repo (the push waits for the MacBook gate,
  not for GitHub's Apple CI).

### D-78. Built issues are closed on trust (22 Nov 2026; Mark; amends D-38)

- **Context:** on 22 Nov 145 issues were open, about 110 of them built and waiting only on Mark's device checks, the
  oldest from 30 Oct; several checks were out of date. The list hid the 27 that still need code.
- **Choice:** an issue that is built, has T1–T3 evidence and is in production or on TestFlight is closed with a comment
  naming its build; Mark reopens it or files a new one if he sees the fault in daily use. The 22 Nov sweep closed
  everything delivered by server 0886 or earlier (production's build that day, read from `/api/version`; the review had
  assumed 0861), or Apple 372 (TestFlight 323) or earlier. From now on an issue closes
  when its build reaches production (Mark's Force Update) or TestFlight; its numbered device steps still go in a
  comment, as a guide to what changed, not a gate. Stay open: anything not fully built, and anything a read-only check
  by Claude can settle first. The `needs-device-test` label is kept only for the few checks only a device can make that
  Mark has asked to keep open.
- **Consequence:** amends D-38 (an issue whose acceptance names T5 no longer waits for the device check). ROADMAP's
  "Waiting on Mark" shrinks to what is built but not yet in production or TestFlight.

### D-79. One speed and efficiency programme in batches 0 to 7 (22 Nov 2026; Mark)

- **Context:** Mark finds the TV Guide on Apple TV slow (each single press up or down often hangs); the review of 22 Nov
  (https://claude.ai/artifact/6K7yotbLASsn4RMd3Fz5eS) found eight likely causes in the app from code, a server that is
  quick but sends 9 to 11 MB for the whole guide, and no test that measures either.
- **Choice:** batches in order: 0 tracker reset; 1 test bench on the MacBook and the Guide baseline; 2 Guide quick wins
  (Apple); 3 Guide data (server, then Apple; a client-contract change); 4 Apple structure and launch; 5 operations (may
  run beside 2 to 4); 6 player and channel change; 7 playback reliability (released alone). Measure, change,
  measure: no speed fix ships without before and after figures from the same test on the same machine, and if the
  baseline contradicts the review's ranking the measurement wins. Targets, fixed as numbers after the batch 1 baseline:
  a single focus move with no hitch over 100 ms; the Guide's first screen within 1 s of opening the tab; a first guide
  page under 300 KB. One batch per session, ended with a handover note as a comment on the batch's issue. Scope may
  grow where real gains are found; each addition gets an issue.
- **Consequence:** ROADMAP's batches A to F are replaced by batches 1 to 7.

### D-80. The Guide's speed targets, as numbers (22 Nov 2026; Claude, from the batch 1 baseline)

- **Context:** D-79 left the targets to be fixed after the baseline
  ([`docs/evidence/2026-11-22-guide-baseline`](evidence/2026-11-22-guide-baseline/README.md)). The MacBook simulator
  does not reproduce the hang Mark sees: its focus moves take 27 to 58 ms at the median and 70 ms at worst (run 5), or 105 ms when a
  page of guide data lands mid-scroll. So its
  milliseconds cannot prove a fix; its counts can, because they are the same on every machine.
- **Choice:** three kinds of target.
  1. **On Mark's Apple TV** (Settings › Guide speed readout, the real proof): the slowest press to its frame under
     100 ms and the typical one under 50 ms over a session of at least 100 presses; the Guide's first screen within
     1,000 ms.
  2. **Counts in `GuidePerfUITests`** (production fixture, 1,250 channels; these become the test's budgets as each fix
     lands): GuideView body evaluations per press 0 (baseline 1); per 30 s tick, 0 body evaluations and no more cell
     configurations than cells whose text changed (baseline 1 and 20 to 24); cell configurations per vertical press no
     more than 8 until batch 3's G3, then no more than 2; no rows applied while focus is moving.
  3. **Milliseconds on the MacBook simulator** (a guard against getting worse, not proof of better): worst focus move
     under 100 ms; first screen under 1,000 ms, paged or whole; and for the server, a first guide page under 300,000
     bytes gzipped (baseline 817,564) and under 250 ms (`test/guide-perf.test.js`, batch 3).
- **Consequence:** a Guide fix is reported with its count before and after from the same test on the MacBook, and
  batch 2 closes on Mark's readout from one TestFlight build ("after" only: Mark chose not to install a measuring-only
  build first, so "before" on the device is by feel). The frame gap just over 100 ms that the simulator shows in
  nearly every scenario, idle included, is not a target until its cause is known.

### D-81. Relay timeline renewal on by default (8 Dec 2026; Mark; follows D-25, which stays as written)

- **Context:** D-25 kept renewal off until reconnect handling was tested. Builds 0904–0907 hardened it (#4): a renewal
  that cannot land is noted `renewal-failed`, quarantines that channel only, blocks renewal for the rest of the play and
  recovers as from a stall. 0909 and 0911–0915 (#371, five Codex rounds, signed off on 0915) made a renewal join only
  the feed its pin holds (no lease, nothing released, no feed of its own) and told plays apart by play, not by owner, so
  another tab of the same login is never ended by a renewal or its recovery. Proven on the fake provider (relay rig, A/V
  meter: the -50 ms of #370 is the rig consumer's join, each leg in step) and in tests, not on a real provider or a
  device. Production already had the switch ticked, so for it the default changes nothing.
- **Choice:** Mark, 23 Nov 2026 ("Turn it on"), held until #371 was signed off; confirmed 8 Dec 2026: from 0924
  `ingestReconnectRenewal` defaults on. It acts only on plays with in-stream recovery and the shared connection on.
- **Turning it off:** Settings → Playback → Stream recovery → untick "Renew timeline after a reconnect" (new plays;
  explicit off is 0903's relay, pinned by the model test). On an upgrade it goes by what is stored: a stored false
  stays off (a fresh install initialised with 0307–0923's defaults stored it, and that cannot be told from a
  deliberate off, so it is kept until the switch is ticked); a stored true stays on (production); no stored value
  reads the new default, on (`test/db-retired-settings.test.js`). Check the switch after upgrading.
- **What to watch on Status:** relay reason `reconnected` is the renewal's attempt, noted when it begins. It landed
  when the relay's switch count goes up with no `renewal-failed` after it; `renewal-failed` (also an interruption row
  with that reason) is an attempt that did not, followed by the ordinary recovery (`promoted`, or `no-candidate` when
  nothing could take over: the case to report). A play the viewer replaced during the attempt just ends. Also
  `renewal-budget` and `renewal-primary-fallback`.

### D-82. The MacBook gate runs the test files a change needs, from a test impact map (4 Dec 2026; Mark)

- **Context:** the 4 Dec audit (https://claude.ai/artifact/GmWyy8UcaZ7Z7m8VkCCGB6): every push ran all 353 test files on the
  MacBook, whatever it touched. Replayed over the last 335 code commits, running only the test files that read a changed
  file would have taken 32% of the test time (the median commit 5%) and picked 498 of the 499 test files those commits
  edited. A hand-kept list (D-50) or the `require` graph can't do this: 31 server modules form one cycle, and 181 test
  files load the server from a temp copy.
- **Choice:** a full gate run records, per test file, the repo files it loaded or read (`scripts/test-impact.js`); before a
  push the gate runs `--changed`: the test files that read a changed file, any changed test file, and `verify-build.sh`.
  It fails open to every file when it can't judge. A full run is still made when it falls back, at least every 40 commits,
  and before a `:release` tag. GitHub's gate stays the full suite: it is the only route to a published image.
- **Consequence:** amends D-77 (the MacBook's server tier before a push); [`TESTING.md`](TESTING.md) › The test impact map.

### D-83. A finished recording's file is never written in place (8 Dec 2026; Mark)

- **Context:** iPad offline downloads (#374) resume with `If-Range` and the file's strong ETag (its identity and change
  time). Codex showed that a process writing into a file in place (a shared mapping, an editor) can change its bytes
  while every stat field stays the same, so no validator taken from stat can see it, and a resumed download would join two
  versions. The alternatives were no resume at all (a cut download starts again) or a frozen copy per download (double the
  disk).
- **Choice:** a finished recording's file is never written in place: every writer (segment publish, remux, compression,
  adoption) makes a new file and renames it into place, as they already did. Serving a finished recording also makes its
  file read-only (best effort, as a share may ignore it). Only a finished recording gets a strong ETag; a file still being
  written gets a weak one, which `If-Range` never matches.
- **Consequence:** a new writer of recordings must write a new file and rename it; editing a published file in place is a
  bug. [`architecture/recording.md`](architecture/recording.md) › Rules; [`CLIENT-CONTRACT.md`](CLIENT-CONTRACT.md).

### D-84. The Sport front page is built around followed teams (8 Dec 2026; Mark)

- **Context:** the D-43 banner (a hero and a follows list) showed one game at a time and said little about how a team or
  driver is going. Mark worked through 38 rounds of mock-ups on the design canvas (8 Dec,
  https://claude.ai/artifact/CZuaBkiB4bKo6Yr5HpSiyS) and handed the build to Claude up to TestFlight.
- **Choice:** the Sport front page opens with a carousel of banner cards, one per follow (team, national side, driver,
  player), each with its featured game, session tiles (F1 sessions, Test days), a ladder slice and the last five games
  as logo tiles with a result chip and a watched dot; then live and starting-soon games grouped by competition, then
  equal sport chips. The server builds the cards (C-Z, `GET /api/sports/front/banners`) and applies spoilers there:
  no result, score or ladder while the account is spoiler-free or has a recording of it not fully watched, judged
  cautiously (a team's ladder counts that competition's unwatched recordings of any age). iPhone: stacked cards that
  swipe; iPad: the TV layout at touch size in landscape, the iPhone card widened in portrait.
- **Brand exceptions (PigBrand 1.11.0, #279's one focus treatment):** the big banner cards take the lift and rose ring
  without the pink focus fill (other controls keep it), and selection is a rose tint with no selection bar. Both are
  listed in `BrandRulesTests` with this reason.
- **Consequence:** D-43's front-page banner is replaced; its sport pages stay until they are redesigned (a sport page is
  about the sport, the front page covers follows). [`DESIGN.md`](DESIGN.md) › Sport front page;
  [`CLIENT-CONTRACT.md`](CLIENT-CONTRACT.md) › C-Z.

### D-85. App-wide visual standards, sport lists and the full-list screen (9–10 Dec 2026; Mark)

- **Context:** the round 48–54 Sport boards (design canvas) settled rules that are not Sport's alone. Mark picked them on
  9 Dec (round 49 boards 1B 2B 3A 4B 5B 6B 7B 8B; round 51 choices 1B, 2, 3A, 4A; full-list screen A) and asked that
  they hold for the whole app; on 9 Dec 15:42Z he agreed every recommended approach of the rollout plan, and his answers
  to its eight questions and the twelve N rules were relayed on 10 Dec. The round 50 Sport build's eleven questions
  were answered on 10 Dec, 11:12–11:19Z.
- **Choice, the standards:**
  1. **S1 Live** is a red dot and red status text (`--color-error-text`, #F37171 dark); the time or state is the label.
     No LIVE badges anywhere, and "Live", never "LIVE" (N2: sentence case). Red only while a programme is on air (N7):
     a provider's live flag on a programme that has not started is grey text with no dot. Replaces D-84's red LIVE badge.
  2. **S2 Off-screen hints** are narrow and dimmed (about 28 px at 45%; faded tiles at row ends).
  3. **S3 Brand colours** stay on sport chips and team banners; red means live only in text and dots. "Channel
     unavailable" is a grey dot and words.
  4. **S4 Follow** is a pink fill or tint and a star right after the followed name, on tiles, rows, tables and draws,
     Settings › Sport's follow lists, and favourite channels in the Guide's channel column and the Live TV list (the web
     heart stays the toggle). No outline (replaces the outline in D-43's and D-84's DESIGN.md notes).
  5. **S5 Buttons on Apple TV** are translucent white at rest and rose only when focused, 26 pt semibold and at least
     56 pt high (N10); the player bar's focused pill is rose too (D-67 is narrowed to the players' layout). No Cancel or
     Back button is drawn on TV: Menu goes back (N5). Touch and web keep one rose primary button per screen at rest.
     Secondary buttons are a translucent white fill on every platform, never outlined (rule 33): 10% white on dark, 6%
     black on light. A per-row action is secondary.
  6. **S6 Text on a coloured banner** (and over video) is solid white; hierarchy comes from size and weight.
  7. **S7 Only focus draws a ring.** Future, live, followed, recorded and selected are shown by fill, dots, stars or
     text. On touch and web there are no selected rows: selection is a tint on pills, strip chips and the banner bar's
     featured tile only (rule 26); a Settings menu row keeps its tint (navigation), a chosen option gets a checkmark.
     The web TV Guide marks now with the rose "now" pill and shades the elapsed part of an on-now programme. Web draws
     the ring on `:focus-visible` only (rule 35). UHD and SD quality badges are neutral, not rose.
  8. **S8 Spare height** goes to even gaps between sections before any block grows.
  9. **Recording marks are rose** everywhere: ring = will record, dot = recorded not watched (or recording now), half =
     partly watched, on a 22 px dark disc on tiles (rules 14, 41), top-right (N9). Status pills for the recording state
     are removed. Failures, errors and destructive actions keep red.
  10. **Admin screens** (Status, EPG matching, Providers) take only the live and recording marks; their layouts stay.
- **Choice, lists and pages:**
  1. **Rule 47 List rows:** iPad and web game rows are 92 pt (104 px in the web mocks), TV 116. A list longer than its
     slots shows 9 items and an "All N ›" row (followed team's game first, then live, then starting next, then most
     recently finished, shown in kick-off order); the iPhone scrolls the whole list. The player's Live games list (TV,
     touch and the web Live TV sidebar) takes this design, replacing D-67's channel-list look: pill tabs, a "Live games ·
     N live" heading, game rows with a status column (red dot and clock; "League · channel"), team discs and both names,
     the score, the follow tint and star and rose recording marks, and no selected row.
  2. **Rule 48 Sport priority:** any surface that lists sports or games follows the user's sport order. The front page has
     4 sections: a sport qualifies with something live or starting within 12 hours, in that order; a lower sport only
     when 3 or fewer higher ones qualify; fewer than 4 are filled with the next sports, even with nothing on (they show
     their next game or last result). Every other sport is a More sports tile, live first, with "● N live". The TV chips
     use the same order.
  3. **Rule 51 Full-list screen:** every "All N ›" row opens one shared screen with the page's header, title and pills;
     the heading line becomes "Week 14 · counts · all N games"; one list in kick-off or rank order across the page's
     columns (TV 6+6+4, tall shapes 8+8); it scrolls only when it can never fit. TV: Menu goes back; touch and web: a rose
     chevron in the margin, the title is the back control.
  4. **N rules as adopted:** N1 content between x 80 and 1840 (sport pages keep the header line at y 140); N2 sentence
     case; N3 64 and 84 rows only for focusable rows (display-only tables keep 36 and 52), 116 the TV game row; N4
     arrival focus on the live row, then the followed team's next game, then the first row, never a chip; N5 nothing
     drawn for Back on TV; N6 at most one hero per page (Sport pages none; the front keeps its banner bar); N7 red only
     while on air; N8 one route per action (a front chip and its section heading never both open the same page); N9
     recording marks top-right, the follow star after the name; N10 TV buttons 26 semibold, 56 high; N11 Sport's state
     card in the main area, one shape; N12 a sport page's heading may repeat the selected strip chip. The pig-led tvOS
     header (pig, title, pills, Search pill; tab roots only) is kept for the rollout; its layout is still to be chosen.
- **Choice, the round 50 Sport build:**
  1. A table while a recording is unwatched shows the newest snapshot taken before that game's kick-off, labelled "after
     <period>"; until one exists it is hidden.
  2. A sport with one league is titled by that league (NFL, NHL, MLB); no "College football" pill.
  3. The web header stays as it is (icon tabs and search; no wordmark or clock), and so does the tvOS tab bar in the
     Sport build.
  4. A strip chip shows the rose recording dot whenever something in its period records or is recorded.
  5. The web row "⋯" shows on hover or focus with a mouse, always on touch.
  6. "Live", not "LIVE", in the shared web status word, Live TV's games list included.
  7. Leagues with weeks or rounds in the data (NFL, AFL, NRL) show them; football and basketball show day chips.
  8. "Finished" is grey; Apple TV sport rows use the house sizes (26/23 pt).
- **Consequence:** `rules/app-standards.md` and `rules/consistency-rules.md` (build folder) are the detailed source;
  [`DESIGN.md`](DESIGN.md) › Apple TV and iOS patterns, Web patterns and Sport front page are updated; `BrandRulesTests`
  gains source checks for LIVE words, red recording marks and outlined controls; the rollout outside Sport is
  `APP-STANDARDS-ROLLOUT.md`. D-84's LIVE badge, D-67's channel-list look for the games list and the outline wording in
  DESIGN.md are superseded.

### D-86. Parity order: iPad first, then web and iPhone in parallel (13 Dec 2026; Mark)

- **Context:** the Apple TV was redesigned one area at a time (1.1.0 to 1.6.0); iPhone, iPad and web had no design
  pass since 1.0. Claude proposed one device at a time, iPad first. The Mac is the bottleneck: one build at a time.
- **Choice:** iPad first, as the baseline with the Apple TV. Then web and iPhone in parallel: web needs no Mac (server
  releases, GitHub CI), so its build runs while the iPhone's design and builds use the Mac. Each device: audit, design
  rounds for the gaps only, builds by area, close ([`../ROADMAP.md`](../ROADMAP.md) › Parity).
- **Consequence:** [`PARITY.md`](PARITY.md) is the per-element ledger every build updates. The web's narrow layout
  (under 768 px) is the iPhone layout, so it follows the iPhone's design for each area.
- **Priority:** Apple TV, then iPad, then iPhone, then web. When the lanes clash, the higher one goes first; minor web
  gaps that fall through are acceptable.

### D-87. No server switch for the score collector alone (22 Dec 2026; Mark)

- **Context:** `PIGTV_SPORTS_DASHBOARD=0` stopped only the score collector, and kept a second ESPN fetcher, its store and a
  second front page alive for it (#282, #297).
- **Choice:** remove the switch and that code. `PIGTV_SPORT_FIXTURES=0` stays: no fixtures, so no scores either, and D-54's
  front page without cards. Hiding scores in the app and on the web is unchanged.
- **Consequence:** the variable is ignored, whatever its value. The `sport_fixtures` table stays, read only for what an older build
  stored ([`architecture/sports.md`](architecture/sports.md) › One fetcher, one store).

### D-88. Disabling the main provider hides its channels (22 Dec 2026; Mark)

- **Context:** Disable only stopped the provider's syncs: its channels stayed in every list, with a guide going stale.
- **Choice:** its channels leave the Guide, channel lists, search and Sport until it is enabled again. Favourites, numbers,
  hidden choices and backup links are kept. Recordings already booked on it still record; rules book nothing new on it.
- **Consequence:** the web asks before disabling it, with the number of recordings still to come
  (`GET /api/sources/:id/disable-preview`). Disabling a backup is unchanged.

### D-89. The app and the server are paired by one number (22 Dec 2026; Mark)

- **Context:** the restructured server and app are the baseline; older builds are not supported beside them for ever.
- **Choice:** `GET /api/info` sends `pairing: 1`. It moves only when the two need each other; most releases leave it alone.
- **Consequence:** on a mismatch the app says which side to update. The server goes first, then the app. The app checks it from
  the build that completes the restructure; until then nothing is refused by it.

### D-90. A new high in a fix check goes to an Opus reviewer first (10 Dec 2026, written down 23 Dec; Mark)

- **Context:** D-46 and D-51 sent a new high found while Codex checks a fix straight to Mark, who does not read code.
- **Choice:** it goes to an independent Opus reviewer, never the one who wrote the fix, until the highs are resolved. It is held for Mark
  only if Opus can't resolve it. Amends D-46 and D-51; the rest of both stands.
- **Consequence:** AGENTS.md › Reviews.

### D-91. A stream whose sound can't match its picture is recorded only when no other copy is free (23 Dec 2026; Mark)

- **Context:** #549. One provider's 9 Gem sends its Dolby sound about 32 s before its picture, and stamps it with a wrong clock. PigTV can
  see the wrong clock and correct the sound's speed; nothing in the stream says how far ahead the sound is.
- **Choice:** Mark chose another provider's copy. A recording begins again on one when the fault shows at its start, and the next ones start there.
  With none free then, it stays to the end, with sound at the right speed but early. Not chosen: a fixed 32 s delay for that channel (wrong as
  soon as the provider changes its stream). Dropped after review: moving later in a recording, since two formats in one file lost the picture or the MP4.
- **Consequence:** `docs/architecture/recording.md`. Live play is unchanged (#550).

### D-92. The playback switches with one right value are fixed; two stay (22 Dec 2026, built 23 Dec; Mark)

- **Context:** Mark asked for every web setting to be reassessed. On his server only In-stream recovery and Hot standby, of nine playback
  switches, had ever been changed.
- **Choice:** Mark: those two stay in Settings → Playback. Fixed at the live values, with no switch: shared provider connection on, renew
  timeline on, warming off, encoder Auto, GPU decoding on, CPU scaling on; and the recording prompt waits 3 minutes. The User-Agent moves
  to Providers. Notifications move to Status. Amends D-63 (its Advanced block goes) and D-81 (renewal has no switch of its own).
- **Consequence:** `server/fixedSettings.mts` holds the values; `settings.get()` lays them over what is stored and `settings.update()` never
  saves one, so a server that had one the other way changes at the upgrade. The code for the other values stays for now, reached only by
  tests (`settings._fixedForTests`): warming and the unshared connection can each be removed as a change of its own.
  Two stored choices still count: an encoder other than Auto is used until Auto can fall back to software by itself
  (Status › Detected hardware names it and can go back to Auto), and a group on the
  pilot's list never to import is imported hidden (`hiddenChannels.mts`), after an upgrade and after restoring an older backup.

### D-93. How many recordings run at once is worked out, not set (22 Dec 2026, built 23 Dec; Mark)

- **Context:** the setting said 1 with three providers of one connection each. Mark picked automatic, with one connection kept for watching.
- **Choice:** Mark: the enabled providers' connections added up, less one; the setting goes. Claude's rules: never below one; sources that
  are one account count once; an expired provider gives nothing; a channel records on its own provider or a backup it is linked to, never
  another; recordings of one channel share a connection (D-28); the one booked first still wins (D-42), so a recording that could only
  start by taking the one provider an earlier booking has waits instead, and says for which.
- **Limits:** the connection kept for watching is a number, not a provider: a recording whose channel is only where somebody is watching asks
  them, even with another provider idle, and one who does not answer is stopped after `recordingPromptTimeoutMin` (3 minutes). With one
  provider and no backup its connections are `maxProviderStreams` (1 unless changed; no web page offers it), so an account that allows 4
  still gives one recording, as everywhere else (`providerLimit`). A running recording that drops out and finds nothing free waits without asking anybody.
- **Consequence:** `streamCoordinator.recordingSlots()`; `recordingClash.mts` puts each connection on a provider that has its channel, so two
  channels only the main provider has now clash with a hold (amends 0411), and two that fit no longer warn (amends #136). A recording starts,
  joins and goes on where it costs the others least (`costsOf`), and is never put on a connection another recording holds. A recording
  joins one of its channel at no cost only when that one lasts at least as long; one that goes on longer is weighed as a connection of its own.
  A provider with wrong sound (#549) comes after a good one that costs only later bookings. `maxConcurrentRecordings` is retired.

### D-94. The web has no Live TV page; the player fills the window (22 Dec 2026, built 23 Dec; Mark)

- **Context:** the web's Live TV page (channel list beside a small player) had no counterpart on the iPad, whose layout the wide web follows.
- **Choice:** Mark: no Live TV page; the web opens on Sport. Claude's rules: Close stops and returns to the page before; Picture in
  picture returns with the picture floating; a browser without it (Firefox) keeps playing behind a bar. Supersedes #276's start page.
- **Consequence:** `#page-live` stays as the player's own page. Gone with the channel list: its search and provider filter (Search and
  the Guide do that), hiding a channel from it (Settings › Channels) and Copy stream URL. The setup steps are on Settings › Status.

### D-95. The app's own alerts are looked for once a minute, beside what they report on (23 Dec 2026; Claude, scope Mark's)

- **Context:** Mark wants alerts on the iPhone and iPad, every kind on with a switch each. They must not hold up a recording,
  reveal a score, or be sent twice or lost in a restart.
- **Choice:** one look a minute at the schedules; what is new is written down with who it is for, then sent. Nothing in the recorder
  calls it. Words are fixed sentences made as it is sent. Without a push key and a registered device it does nothing.
- **Consequence:** an alert can be up to a minute late. Quiet hours (10 pm to 7 am) start on and can be changed: Claude's proposal,
  not confirmed by Mark. The key is a file on the server only.

### D-96. Nothing starts the next channel ahead of a play (24 Dec 2026; Mark)

- **Context:** a server could start the channel a viewer would probably play next on a spare connection (R12). It was fixed as off (D-92),
  so it never ran, and playback, admission and the relay each carried a branch for it.
- **Choice:** Mark: remove it. Everything else plays, records and hands over connections as before.
- **Consequence:** an installed Apple app still reads the `warming` flag and has the call, so the flag stays true, `warmingEnabled` stays
  false and `POST /api/playback/warm` answers 204, as it did while off. `warmNextChannel` is a retired setting. The unshared connection of
  D-92 is still there.

### D-97. A game's recording booked by hand follows the game when it is moved (24 Dec 2026; Mark)

- **Context:** only its end followed the guide. A programme moved to another time was missed, and what replaced it was recorded. A rule's
  bookings already followed.
- **Choice:** Mark: games only (24 Dec, after the reviews; first any programme), up to 6 hours earlier or later. A guide alone proves no move
  (each review found one that would lose a recording), so a game is followed when its official start moved too. Any other booking keeps its
  start; following other shows is a future feature (Mark).
- **Consequence:** a moved booking can clash with another, which the clash rules settle as for any booking (D-42, D-93). It keeps a choice made for it in a clash.

### D-98. Poor sound rather than a lost booking (24 Dec 2026; Mark)

- **Context:** a recording took the copy with good sound (D-91) even where a later booking could record only there. That one was then missed,
  and no list said so.
- **Choice:** Mark: record both. The copy with wrong sound is taken when the good one would cost another booking.
- **Consequence:** amends D-91 and D-93. A recording that finds the fault at its start begins again only on a copy no other booking needs.

### D-99. Advert breaks are found by the channel's own marks first, by Comskip second (24 Dec 2026; Claude, aim and limits Mark's)

- **Context:** skipping adverts is one of Mark's most important features. Comskip marked 10 of 34 breaks in six recordings: it ran out of
  time on 4K, and found nothing on a channel that keeps its logo up in adverts. Mark: finding them may change; the players and how
  skipping works stay as they are.
- **Choice:** our own look at key frames and sound (`adBreaks.mts`); Comskip when that finds none or cannot judge. Auto-skip acts on every
  mark, so a doubtful break is left unmarked. A capture stops a detection, which begins again later.
- **Consequence:** 29 of the 34 found; two (4 and 7 minute recordings) are left to Comskip, and three with adverts in a shrunk picture are missed on purpose. The limits were set on those same
  recordings; new ones, ordinary television above all, still have to be checked by eye.

### D-100. App alerts have no quiet hours unless switched on (24 Dec 2026; Mark)

- **Context:** D-95 started quiet hours on, 10 pm to 7 am, without Mark's word.
- **Choice:** off at first; every alert goes when it is due, and the phone's own Focus silences it. The setting stays, with
  those hours ready, for whoever switches it on.
- **Consequence:** replaces D-95's "start on".

### D-101. A game's home broadcast first, if it is HD or better (25 Dec 2026; Mark)

- **Context:** a rule recorded Arsenal v Man Utd from NBC: it took the listing starting nearest kick-off, and Sky Sports' began with its
  build-up, though Sky had it in 4K. Quality only settled a tie.
- **Choice:** Mark: the broadcast of the country the competition is played in comes first if it is HD or better, over a better picture from
  elsewhere, for rules and in the order channels are offered: "the same for both recording and live play", so one test says what is a home
  showing (`homeBroadcast.showsGame`). The country is read from a channel's name, its guide id, then its groups
  (`homeBroadcast.mts`), and is none for a channel said to be in another language than that country's (FOX Deportes); not from broadcasters' names, which placed few and some wrongly. Claude: a British club's European games are at home
  in the UK; competitions with no one home, or one not broadcast in English, stay as they were.
- **Consequence:** an unknown country is no preference, never a refusal. Every game is booked as before first; its booking then moves to the home
  broadcast if that shows the game live and costs no booking (one losing a clash where it is goes when it would record there), and back if a later one needs the room. One a viewer chose stays. Such recordings are longer, with the build-up.

### D-102. The web stays signed in until 7 days unused (25 Dec 2026; Mark)

- **Context:** a web sign-in ended 24 hours after it was made, mid-programme too (#654), and signing out did not end it on the server.
- **Choice:** Mark: 7 days unused (over 30, and over 24 hours as it was). Claude: the server keeps each sign-in (`webSignIn.mts`,
  a digest only), so the browser's token never has to be renewed and signing out ends it at once
  (with a database that cannot be written to, only until the server restarts).
- **Consequence:** a step back to an older server signs the web out once. Paired devices keep their year.
