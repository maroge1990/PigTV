# PigTV roadmap

The one source of truth for what comes next, for both repos. Open work lives in
[GitHub Issues](https://github.com/maroge1990/PigTV/issues); this file says where things stand and in what order to
pick them up. Per-element parity status is in [`docs/PARITY.md`](docs/PARITY.md). `docs/archive/` is history.

## Current state

*Overwritten whenever the plan changes. 14 Dec 2026, early morning Sydney.*

- **Server:** main is **1074** (version 3.8.1), its image published; production takes it at Mark's next Force Update
  (3.8.0's own CI run failed on a timing flake, fixed in 1074, so 3.8.1 is the first image with 3.8.0's changes).
  Every server release bumps `package.json` by semver (Mark, 13 Dec).
- **App (TestFlight):** **1.5.0** (app 573), **1.6.0** (app 587) and **1.6.1** (app 596, tech debt) are uploaded from the
  Mac; 1.4.2 is the newest Mark has tested. Xcode Cloud's monthly limit is used up until 18 Dec, so uploads go from the
  Mac (gate-checked `pigtv-testflight`) until then.
- **Apple TV redesign:** 1.1.0 (Sport, no header, Search tab), 1.2.0 (Guide categories), 1.3.0 (players), 1.4.0 (Sport
  home tiles), 1.5.0 (recording actions) and their patches. iPhone, iPad and web have not had a design pass since
  1.0; [`docs/PARITY.md`](docs/PARITY.md) lists every element they must match.
- **The Mac is one lane:** one build on it at a time, in the order below.

## Release train

Every TestFlight bumps the app version (patch = fixes only, minor = features or design, major = a rework that needs a
new server). Each build gets its own thread with its scope frozen when it starts; new findings go to the next patch.

| Build | What | State |
|---|---|---|
| **1.6.0** (server 3.8.0) | 1.4.3 fixes (NFL ladder order, switcher close speed, record far-off banner games, Coming up follows the filter, no "All 0" rows, house dates, no-ladder banners), the Sport open game tile, Choose a channel as a pop-up, server semver (#382) | on TestFlight (587) |
| **1.6.1** (server 3.8.1) | Tech debt, scope below | on TestFlight (596); server pushed |
| **1.6.2** = app **1.7.0** (server 3.9.0) | Fixes-log items 26-31 (pop-up backdrop, Unwatched to 0, Watched/Unwatched moves nothing, Record moves to another channel, recording card row and centred bar, one Recordings hero height), the Live games switcher rows (L1-L5, short names, the playing game leaves the list) and the splash fix. **App minor (1.7.0), not a patch, because the live switcher is a design change; server minor (3.9.0) for the new `shortName` field** (#386) | building |
| **1.8.0 onwards** | Parity: iPad, then web and iPhone in parallel (below; the iPad gap list is PR #385) | planned |

### 1.6.1: tech debt (Mark, 13 Dec)

- **Deferred review fixes:** Follow from Search or the Guide says nothing when the save fails; a whole-list follows save
  can undo a Hide-scores change made on another device (send patches alone); an order-only follows save rebuilds sport
  events; the Guide category line traps Up and Right on Apple TV; the player switcher's Select follows the row number,
  not the game (#373); a game rule can still schedule a postponed game, and a re-enabled rule waits for the next pass;
  sport matching leftovers (a one-club recording offered as the game's, squads on exact-name joins, title-parsing lows).
  Sources: the deferral comments on #377 and #373.
- **Test and gate reliability:** clock-dependent and flaky Apple tests (GuideGridNavigation, TouchPlayerButtons on
  iPad, GuideRefreshSwap, the iPad/iPhone tier, #362); the Guide fixture's sideways mask that outlives its screen;
  `--changed` always selects the contract golden and stylesheet tests when a client shape or stylesheet changes.
- **Clean-up before parity:** remove Sport generations 1 and 2 and other unused Apple code (#277); server dead code
  (#291); close or re-scope the issues that are built but still open (#21, #197, #229, #233, #234, #262, #282, #301,
  #330, #332, #345, #354, #359, #361, #362, #372 and others; D-78).
- **Shipped (14 Dec):** all of the above. The Guide category line had already gone in 1.2.0 (the Category button
  replaced it), so A4 became a regression test. Closed with evidence: #21, #229, #233, #234, #262, #277, #301, #332,
  #345 (two mediums split to #384), #354; re-scoped: #197, #282, #330, #372. Left on #377: a shared club-name fragment
  counting as both sides of a recording (medium), and unsure schedule pairing records rather than drops (by policy).

## Parity: Apple TV's design on iPad, iPhone and web

**Approach (Mark, 13 Dec, D-86): iPad first, then web and iPhone in parallel.** Each device goes through the same
four steps. The iPad finishes first and becomes the baseline, with the Apple TV, for the other two.

1. **Audit (no code).** Screenshot every screen on that device (simulator or browser pane, against the fake provider)
   and fill the device's column in `docs/PARITY.md`: shipped, partly, not started, N/A, or not mocked. Note where the
   TV design doesn't translate (focus and the remote become touch, hover and drag). Output: the column and a gap list.
2. **Design rounds, only for the gaps that need them.** Rows that are a straight translation go to the build as they
   are. The rest get a Fable review and boards, every option mocked and labelled (closest to the brand, Fable's pick,
   Claude's pick), questions one at a time with three answers. Each round ends in a spec.
3. **Builds by area, scope frozen:** (a) app-wide standards with Sport home and the sport pages, (b) the Guide with
   categories, (c) the players, (d) Recordings with recording actions, Search and Settings. Mark tests each one; his
   findings go to the next patch, built before the next area.
4. **Close.** The device's column is complete, its tracking issue closes with the build numbers, and the deviations
   are logged in `docs/PARITY.md`.

**Order:**

- **iPad first (app 1.8.0 onwards; 1.6.2 took 1.7.0).** In landscape it already reuses the Apple TV Sport page and it is the closest
  screen to the TV. Its touch patterns (tap, swipe, drag to reorder, sheets and popovers) are settled here once.
- **Then two lanes at once,** because the Mac is the bottleneck and only the Apple lane needs it:
  - **Web lane (no Mac):** the wide web layout follows the iPad and the Apple TV (D-85 already has the web Sport page
    follow iPad landscape and the web Guide copy the TV). Built on DESKTOP, tested with the browser pane, shipped with
    server releases (server minor bump), GitHub CI as its gate. Its Codex rule is the web one (highs fixed).
  - **iPhone lane (the Mac):** design rounds first (compact layouts: one column, sheets, bottom tabs), then builds by
    area on TestFlight. Until its phase, iPhone keeps today's layouts where they differ from iPad.
  - **Where the lanes meet:** the web's narrow layout (under 768 px) is the iPhone layout, so it is built after the
    iPhone's design for each area; a server change either lane needs goes in one server release, one push to main at a
    time; Mark's design questions stay one at a time, so the two lanes' design rounds take turns.
- **Priority when anything clashes (Mark, 13 Dec):** Apple TV, then iPad, then iPhone, then web. A P0 or a TV fix goes
  before parity work; iPhone design questions and Mac time go before web's. Minor web gaps are acceptable: log them on
  the web tracking issue rather than holding a build.

**Before the first device:** 1.6.1's flaky-test work (the iPad/iPhone tier must be usable as a gate), #277's removal,
the iOS 17 deployment target with its glass fallback checked on an iOS 17 simulator (#262), and Xcode Cloud back on
18 Dec (it runs the whole iOS UI test target).

**Fold in while each device is open** (same files, same platform): iPad and iPhone: player overlay leftovers (#58,
#308 medium, #369 Auto skip), launch speed (#55), presentation and focus retries (#49), stale Change recording (#363),
splash on rotation (#354), Guide stale count (#367), downloads leftover (#376), Apple review lows (#301, #313). Web:
#320 (player), #326 (Sport), #292 and #295 (leftovers, light-theme contrast), #63 (first run), #330 (test a provider).

## After parity, or when something forces it sooner

A P0 always comes first. Otherwise these wait for parity, unless a bug in daily use moves one up.

- **Playback reliability (capture first, AGENTS.md › Rules):** A/V out of step on iPhone/iPad (#3), a renewal that fails to make a
  playlist (#4), blank or placeholder channels (#348, #332), the frozen player after a long play (#25), the +5 s step
  in a recording (#27). #25 and #27 move only when the fault shows again.
- **Channel change speed:** #36 (read `zapMs` from real viewing first), #240 (warm start analysis), #38 (tmpfs budget in
  bytes, measured on the saved 4K sample). No speed fix ships without before and after figures.
- **Sport data:** a replay feature (replays still treated as live, parked in the #377 comment of 13 Dec), more sports
  and individuals (#197), F1 live check at the next race (#259), finished games finding their recording (#347),
  scores-off fixture cards (#282), Peacock's generic "Sport" listings.
- **Recording:** a game overrunning while it records (#356, parked: design first), the record race leftovers (#357).
- **Operations:** a crash leaves PigTV down unannounced (#44), backups (#43, #364 second copy, #366), diagnose without
  SSH (#45), admin log view (#365), share-stall leftovers (#290), channel audit (#331), A/V sync tools (#267, #268).
- **Structure (only with a batch that touches the same code):** playback state machine (#41), one owner each for
  address, admission, window and share (#274), the Apple observation model (#50, #51), sign-in tests and the 401 that
  deletes the token (#54), the TV's display-mode resync on channel change (#35).

## Waiting on Mark

- **Device checks** (`needs-device-test`): #28 (hardware encodes on PassyFlix), #101 (audio and subtitle tracks).
- **Small choices:** #294 (brand kit icons), #372 (section labels in the iPhone's On now list; "N of M channels" with
  dividers), the Guide hang on Apple TV (#360): close it if it no longer shows on 1.x.
- **At a real event:** #259 (the next F1 race: is it marked live?).

**Parked:** #356 and the someday list in #188 (`gh issue list --label parked`). Set aside: #30.

## How to pick work

1. `gh issue list --label P0`, then `--label P1`. A P0 always comes first.
2. Otherwise take the next build in the release train. Fold in items that touch the same files and platform.
3. Read the issue, its evidence folder and the area page in `docs/architecture/` before touching code; capture first on
   the playback path. On speed work, take the before figure first.
4. An issue closes when its build is in production or on TestFlight with T1 to T3 evidence, in a comment naming the
   build and the numbered device steps as a guide (D-78). Not fully built, or waiting on a read-only check: it stays open.
5. Keep a batch inside one theme so its Codex round has one focus (AGENTS.md › Reviews).
6. New problems become issues with the template; security matters become private advisories; someday items get the
   `parked` label and a line in #188.
7. When the plan changes, overwrite **Current state** and the release train here in the same commit; a design change
   also updates `docs/PARITY.md`.
