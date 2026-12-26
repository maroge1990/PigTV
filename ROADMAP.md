# PigTV roadmap

The one source of truth for what comes next, for both repos. Open work lives in
[GitHub Issues](https://github.com/maroge1990/PigTV/issues); this file says where things stand and in what order to
pick them up. Per-element parity status is in [`docs/PARITY.md`](docs/PARITY.md). `docs/archive/` is history (the release
train up to 1.7.0 is in [`ROADMAP-2026-12-14.md`](docs/archive/ROADMAP-2026-12-14.md)).

## Current state

*Overwritten whenever the plan changes. App lines: 25 Dec 2026, midday Sydney; server lines: 23 Dec.*

- **The platform is being restructured, and new features are frozen until it is done** (Mark, 21 Dec). The plan and its decisions:
  [`docs/specs/restructure-plan.md`](docs/specs/restructure-plan.md). A move keeps behaviour the same; a fix or an
  improvement is its own later commit.
- **Server:** main is 4.3.7 (build 1183), converted to TypeScript. It has been live since 23 Dec, installed by its exact
  image ID; `:latest` comes back when the restructure ends (plan, decision 9).
- **App:** main is 1.35.0 (build 972). The move, the split into areas, the quicker tests, the page data split, the look fixes
  for every area, the new iPhone screens, alerts, and the audits' fixes for every area are done.
- **The Mac is one lane:** one job on it at a time, in the order below.

## Order of work

**Server,** each its own release: 4.3.8 web app with an ad blocker · 4.3.9 changing the main provider, with the sync and channel-link
splits · 4.4.0 ESPN fixtures decide what a game is · 4.4.1 recording rules split. Then, as each is ready: ESPN outage
protection, bugs found by the rewrite, web fixes, deleting a provider safely.

**App,** each its own build:

1. **All fixes before 2.0.0 (Mark, 26 Dec), up to three areas per build, each area its own commit:** 1.36.0 the Sport and
   Recordings bugs found on the devices, with the whole season in Coming up · 1.36.1 iPhone pop-ups, team logos, alert switch,
   player · 1.36.2 older TV Guide and iPhone fixes · 1.36.3 to 1.36.5 the internal work left, one small step per build ·
   2.0.0, with the opening film (#690) as its last touch.
2. **Tests (Mark, 26 Dec):** X.0.0 needs one clean full run. 0.X.0 gets a full run, then only what failed is repeated, with the
   areas a fix touched (being built). 0.0.X runs the changed areas plus a smoke check, with a full run that night; when it
   changes code that most areas share, it starts with the full run. Each build is tested on GitHub's Macs one step ahead; the
   MacBook's run decides and uploads (Mark, 25 Dec).

**After the restructure:** the web design Mark picked on 22 Dec.

Every TestFlight bumps the app version and every server release bumps `package.json` (patch = fixes only, minor = features or design,
major = a rework that needs a new server). Each build gets its own thread with its scope frozen when it starts; new
findings go to the next patch.

## Parity: Apple TV's design on iPad, iPhone and web

**Approach (Mark, 13 Dec, D-86): iPad first, then web and iPhone in parallel.** The iPad's builds are out (app 1.8.0 to 1.11.1); it is
the baseline, with the Apple TV, for the other two. Each device goes through the same four steps.

1. **Audit (no code).** Screenshot every screen on that device (simulator or browser pane, against the fake provider)
   and fill the device's column in `docs/PARITY.md`: shipped, partly, not started, N/A, or not mocked. Note where the
   TV design doesn't translate (focus and the remote become touch, hover and drag). Output: the column and a gap list.
2. **Design rounds, only for the gaps that need them.** Rows that are a straight translation go to the build as they
   are. The rest get boards, every option mocked and labelled (closest to the brand, Claude's pick), questions one at a
   time with three answers. Each round ends in a spec. *iPhone and web: done on 22 Dec.*
3. **Builds by area, scope frozen:** (a) app-wide standards with Sport home and the sport pages, (b) the Guide with
   categories, (c) the players, (d) Recordings with recording actions, Search and Settings. Mark tests each one; his
   findings go to the next patch, built before the next area.
4. **Close.** The device's column is complete, its tracking issue closes with the build numbers, and the deviations
   are logged in `docs/PARITY.md`.

- **Web lane (no Mac):** the wide web layout follows the iPad and the Apple TV. Built on DESKTOP, tested with the browser
  pane, shipped with server releases (server minor bump), GitHub CI as its gate. Its Codex rule is the web one (highs fixed).
- **iPhone lane (the Mac):** builds by area on TestFlight. Until its phase, iPhone keeps today's layouts where they
  differ from iPad.
- **Where the lanes meet:** the web's narrow layout (under 768 px) is the iPhone layout, so it is built after the
  iPhone's design for each area; a server change either lane needs goes in one server release, one push to main at a time.
- **Priority when anything clashes (Mark, 13 Dec):** Apple TV, then iPad, then iPhone, then web. A P0 or a TV fix goes
  before parity work; iPhone design questions and Mac time go before web's. Minor web gaps are acceptable: log them on
  the web tracking issue rather than holding a build.

**Fold in while each device is open** (same files, same platform): iPad and iPhone: player overlay leftovers (#58),
presentation and focus retries (#49), stale Change recording (#363), Guide stale count (#367), downloads leftover (#376),
Apple review lows (#313). Web: #326 (Sport), #292 and #295 (leftovers, light-theme contrast).

## After parity, or when something forces it sooner

A P0 always comes first. Otherwise these wait for parity, unless a bug in daily use moves one up.

- **Playback reliability (capture first, AGENTS.md › Rules):** A/V out of step on iPhone/iPad (#3), blank or placeholder
  channels (#348), the frozen player after a long play (#25), the +5 s step in a recording (#27). #25 and #27 move only
  when the fault shows again.
- **Channel change speed:** #36 (read `zapMs` from real viewing first), #240 (warm start analysis), #38 (tmpfs budget in
  bytes, measured on the saved 4K sample). No speed fix ships without before and after figures.
- **Sport data:** a replay feature (replays still treated as live, parked in the #377 comment of 13 Dec), more sports
  and individuals (#197), F1 live check at the next race (#259), scores-off fixture cards (#282), Peacock's generic
  "Sport" listings.
- **Recording:** a game overrunning while it records (#356, parked: design first).
- **Operations:** backups (#43, #364 second copy), diagnose without SSH (#45), admin log view (#365), share-stall
  leftovers (#290), channel audit (#331).
- **Structure (only with a batch that touches the same code):** playback state machine (#41).

## Waiting on Mark

- **Device checks** (`needs-device-test`): #28 (hardware encodes on PassyFlix), #101 (audio and subtitle tracks).
- **Small choices:** #294 (brand kit icons), #372 (section labels in the iPhone's On now list; "N of M channels" with
  dividers).
- **At a real event:** #259 (the next F1 race: is it marked live?).

**Parked:** #356 and the someday list in #188 (`gh issue list --label parked`). Set aside: #30.

## How to pick work

1. `gh issue list --label P0`, then `--label P1`. A P0 always comes first.
2. Otherwise take the next build in the order of work. Fold in items that touch the same files and platform.
3. Read the issue, its evidence folder and the area page in [`docs/areas/`](docs/areas/README.md) before touching code; capture first on
   the playback path. On speed work, take the before figure first.
4. An issue closes when its build is in production or on TestFlight with T1 to T3 evidence, in a comment naming the
   build and the numbered device steps as a guide (D-78). Not fully built, or waiting on a read-only check: it stays open.
5. Keep a batch inside one theme so its Codex round has one focus (AGENTS.md › Reviews).
6. New problems become issues with the template; security matters become private advisories; someday items get the
   `parked` label and a line in #188.
7. When the plan changes, overwrite **Current state** and the order of work here in the same commit; a design change
   also updates `docs/PARITY.md`.
