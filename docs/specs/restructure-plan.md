# PigTV platform restructure: plan (draft for review, 21 Dec 2026)

Status: draft for a Codex review of the plan itself. Owner decisions are marked DECIDED; open ones are marked OPEN.
Scope: both repos (`maroge1990/PigTV` server + web, `maroge1990/PigTV-Swift` Apple app).

## 1. Goal and ground rules

**Goal (Mark, 21 Dec):** put the platform in the best position to build on from here, not "good given what exists".
The restructure **replicates today's behaviour** in a new shape. It is not a redesign and not a bug hunt.

- **DECIDED: full feature freeze** until the restructure is complete. 1.21.0 (scope already frozen, in progress) ships
  first; after it, only fixes for things broken in daily use go in, and only onto the new structure.
- **DECIDED: new app shell, today's code moved in unchanged, then each area rebuilt** to the target shape. No clean
  rewrite.
- **DECIDED: no Android / Google TV client**, so the app stays Swift (no shared Kotlin core).
- **DECIDED: no Codex review per restructure build by default** (section 8 says when a build is flagged for one). This
  plan itself is reviewed once by Codex before work starts.
- **DECIDED: test with real data**: real server responses and real recording clips as fixtures, plus a live smoke run
  per TestFlight candidate (section 6).
- Unchanged rules: one Mac lane (coordinator orders it); Mac gate before every push to main; `Refs #n`, never `Fixes`;
  build numbers in commit subjects; capture-before-changing on the playback path; never log or return a provider URL,
  password or token; questions to Mark one at a time, three options, one recommended.

## 2. Where it stands (measured 21 Dec)

| | Today |
|---|---|
| App | One Xcode target, 214 Swift files (~92k lines) for tvOS, iPadOS, iOS; 771 `#if os(...)` branches; 29 `ObservableObject` + 19 `@Observable`; Swift 5 and 6 language modes mixed; iOS 17.0 / tvOS 26.5 minimum; Top Shelf extension + `Shared/`. |
| App tests | 2,286 unit tests, 252 UI tests in ~100 suites (the Mac's time); no snapshot tests; lean gate selects UI suites from a file-level coverage map, which still picks 97-101 of 101 suites for a release because launch runs most files. |
| Server | Node 24, Express 5, better-sqlite3, ffmpeg child processes; ~50k lines of untyped JS (137 services, 20 route files); 382 test files; GitHub CI + MacBook gate; test impact map (D-82). |
| Web | No-build vanilla JS (~18.5k lines) in `public/`. |
| Contract | `docs/CLIENT-CONTRACT.md` (~1,900 lines) by hand + golden fixtures (`test/fixtures/golden`, `contract-golden.test.js`), kept in step by hand on both sides. |
| CI / release | 8 GB MacBook = the only Apple test lane; Xcode Cloud (monthly quota) or the Mac's gate-checked `pigtv-testflight` for uploads. |

Performance is not the reason: the 4 Dec audit measured Node at ~0.2% of a core per stream; ffmpeg does the work.
The reasons are change cost, test time and drift between server, app and web.

## 3. Target architecture

### 3.1 Contract (both repos)
- **OpenAPI 3.1 spec in the server repo** (`api/openapi.yaml`) describing every endpoint the Apple client and web use,
  written from `docs/CLIENT-CONTRACT.md` and the golden fixtures. Wire format does not change.
- Server: a test validates every route's responses (golden fixtures and recorded real responses) against the spec;
  `APPLE_CLIENT_ROUTES` is derived from it.
- App: `PigAPI` is generated from the spec (swift-openapi-generator, committed output so Xcode Cloud needs no plugin
  run), wrapped by today's `APIClient` surface so callers move over one call at a time.
- Web: TypeScript declaration file generated from the spec, used by `tsc --checkJs`.
- `CLIENT-CONTRACT.md` keeps the prose (meaning, rules, error texts); shapes live in the spec.

### 3.2 Apple app
One local Swift package `PigKit` (so `package` access works across its targets and nothing needs `public`) plus thin
app targets:

| Target | Holds (today's files, by name) | Depends on |
|---|---|---|
| `PigAPI` | generated client + `APIClient`, `KeychainStore`, `LinkGate` | - |
| `PigCore` | models, rules and stores with no SwiftUI: `Models`, `DVRModels`, `*Rules`, `*Models`, `BrowseStores`, `PrivateCaches`, `PlayerTimeMath`, `GuideGridMath`, `RecordingResume`, `TopShelfExport`/`Shared` snapshot | PigAPI |
| `PigUI` | brand, layout, motion, focus, pop-up host, buttons, cards, states: `Pig*`, `Brand*`, `PageBackdrop`, `PageState*`, `CardStyles`, `TVActionStyle`, `TabBarStyle`, `TabPush`, `WhileVisible`, `NextFrame` | PigCore |
| `FeatureSport` | `Sport*`, `Cricket*`, `F1*`, `NFL*`, `League*`, `SettingsSport*` | PigUI |
| `FeatureGuide` | `Guide*`, `OnNowList`, `ProgrammeMenu*`, `ProgrammeTags` | PigUI |
| `FeatureRecordings` | `Record*`, `Recording*`, `Scheduled*`, `DetailScreens`/`DetailComponents` | PigUI |
| `FeaturePlayer` | `Player*`, `Playback*`, `PadPlayer*`, `CustomPlayer`, `StreamInfo`, `ChannelWarmer`, `DisplayMode*` | PigUI |
| `FeatureSettings`, `FeatureSearch` | `Settings*` (not Sport), `SignInView`; `SearchTab*`, `LibrarySearch*` | PigUI |
| App (tvOS, iOS) | `PigTVApp`, `ContentView`, `LibraryView`, `AppModel`, `AppPresenter`, routing, fixtures wiring | all features |
| `PigTVTopShelf` | unchanged extension | PigCore |

Rules for the end state (reached in phase 4, not in the move):
- **Per-device views:** each feature has shared view models and a thin view layer per device (`TV/`, `Pad/`, `Phone/`),
  selected by whole-file `#if os` plus `PadIdiom`; no `#if os` inside a shared view body.
- **State:** `@Observable` only, `@MainActor` view models, Swift 6 language mode with complete concurrency checking per
  target.
- **Dependencies by protocol** (API, clock, storage, player), so previews, snapshot tests and UI fixtures share fakes.
- **One router:** every screen reachable by a deep link (`pigtv://...`), used by Top Shelf, UI tests and smoke runs.
- Dependency direction enforced by the package graph (features never import each other; shared needs go down to
  PigUI/PigCore).

### 3.3 Server
- **TypeScript run directly by Node 24 type stripping** (no build step; `.ts` files, erasable syntax only, `tsc --noEmit`
  in CI as the type check). Converted file by file; JS and TS live side by side until done.
- Domains as folders with an `index.ts` interface: `ingest` (sources, M3U, EPG, sync), `channels`, `playback`
  (stream coordinator, relay, transcode, probes), `recording` (engine, capture, rules, media), `sport`, `auth` (accounts,
  devices, sessions, redaction), `admin`. Routes stay thin. `test/module-boundaries.test.js` enforces the domain edges.
- Order: types for shared shapes first (from the OpenAPI spec), then playback and recording (strictest, where bugs
  cost most), then sport, then the rest.
- SQLite + better-sqlite3 stay; typed row shapes per table; no schema change in the restructure.

### 3.4 Web
- Stays no-build vanilla JS (device priority is lowest), checked by `tsc --checkJs` against the generated types,
  split into one component module per page. Brand tokens keep coming from PigBrand. No framework.

## 4. Phases

Each phase has entry and exit criteria. Each app build ends in a checkpoint TestFlight unless marked otherwise.

### Phase 0: ready (1-2 days)
- 1.21.0 ships (its own thread). Its later findings are parked unless broken for daily use.
- **Test-reliability build** (test-only): #444, #419, #455, #456, #395, #411, #466. Exit: three consecutive `changed`
  full runs on the Mac with no flaky failure.
- **Baselines from 1.21.0**: screenshots of every screen and state on Apple TV, iPad 13, iPad 11, iPhone (light and
  dark where supported) from the fixtures, stored as the reference the rebuilt app must match. Record real-data
  fixtures (section 6.1).
- **GitHub Actions macOS trial** (OPEN decision 3): a workflow on PigTV-Swift that builds and runs unit tests and one
  UI suite per simulator. Measures time and checks the runner has the tvOS 26.5 SDK.

### Phase 1: contract (2-3 days, server release, no TestFlight)
- Write `api/openapi.yaml`; server test validates goldens and recorded real responses against it.
- Generate `PigAPI` and the web `.d.ts`. No behaviour change. Exit: server CI green, spec covers every route in
  `APPLE_CLIENT_ROUTES` and every web call.

### Phase 2: the move (1-2 days, checkpoint TestFlight 1)
- New `PigKit` package with the targets above; app targets become thin. Files move with `git mv`; edits limited to
  imports, `package` access, and splitting a file only where one file holds code for two targets.
- Tests move with their code; no test changes their assertions.
- A script checks the move commits: renames, `import` lines, access modifiers only (anything else fails the check).
- Exit: every unit and UI test passes as before; snapshot/screenshot comparison against the 1.21.0 baselines shows
  no difference; Xcode Cloud plan passes; TestFlight 1 behaves exactly like 1.21.0 on Mark's devices.

### Phase 3: test pyramid (2-3 days, overlaps phase 4's first area)
- Snapshot harness (swift-snapshot-testing or equivalent) in each feature's test target; baselines seeded from the
  1.21.0 references.
- Layout and screenshot UI suites (the `*Shots*`, placement and parity suites) become snapshot tests; keep ~25-30 UI
  journeys (tvOS focus, navigation, playback start, sign-in, pop-up flows).
- Gate selection becomes the package graph: a change in a feature runs that feature's tests; a change in
  PigCore/PigUI/PigAPI runs everything above it. The coverage map is retired.

### Phase 4: rebuild per area (10-13 days, one checkpoint TestFlight per area)
Order: PigUI (pop-up host, buttons, cards, focus) -> Sport -> Guide -> Recordings -> Players -> Settings + Search.
Per area: per-device view layers, `@Observable`, Swift 6 checking, protocol dependencies, deep links, snapshot tests.
Exit per area: unit tests and journeys pass, snapshots match the 1.21.0 baselines (any intended difference listed and
approved by Mark), live smoke passes, Mark's device check finds no regression.

### Phase 5: server and web types (parallel with phase 4, no Mac)
- Server to TypeScript by domain (section 3.3), each a server release that Mark Force Updates.
- Equivalence: the same tests unchanged, plus a replay check: real responses recorded from the current server, the
  same requests replayed against the converted server, responses diffed (ignoring time-varying fields).
- Web: `checkJs` on, components per page, generated types.

### Phase 6: close (1 day)
- Remove the old target, `#if os` leftovers, the coverage-map tools; update `AGENTS.md`, `ARCHITECTURE.md`,
  `TESTING.md`, `CLIENT-CONTRACT.md`, `DECISIONS.md` (new D-numbers for each decision here), `ROADMAP.md`.
- App version: 2.0.0 for the first TestFlight after the move (OPEN: or keep minor bumps; wire format unchanged).
- Feature freeze lifts; parked findings and iPhone parity resume on the new structure.

## 5. Timeline

| Phase | Days | TestFlights |
|---|---|---|
| 0 ready | 1-2 | 1.21.0 |
| 1 contract | 2-3 | - (server release) |
| 2 move | 1-2 | checkpoint 1 |
| 3 test pyramid | 2-3 | - |
| 4 areas | 10-13 | ~6 |
| 5 server/web | parallel | server releases |
| 6 close | 1 | - |

About 3-4 weeks of calendar time (mid-January with the holidays), ~20-25 builds. Risks to dates: Mac gate failures,
Xcode Cloud quota, DESKTOP Remote Control drop-outs.

## 6. Testing with real data

### 6.1 Gate fixtures (every push)
- Real server responses (Guide, Sport front and pages, recordings, scheduled, rules, settings) recorded once from the
  live server with Claude's account, then **redacted by a script** (provider URLs, tokens, hostnames, people's names
  removed; channel names kept only if Mark agrees, OPEN) and committed. A test refuses a fixture that still matches
  the redaction patterns (same rules as `redact()`).
- **Recording clips** (a few seconds each, chosen for known quirks: odd timestamps, audio-only start, ad breaks) stay
  **on the Mac only, outside the repo** (both repos are public). GitHub runners and Xcode Cloud use synthetic ffmpeg
  clips with the same codecs and timestamp patterns, generated by a committed script.
- Fixtures are refreshed deliberately (a recorded command), never during a gate.

### 6.2 Live smoke (each TestFlight candidate, Mac only)
- The app on the Mac's simulators signs in to the live server with Claude's account (`claude-status`) and checks:
  one recording plays, one live channel starts, Guide loads, Sport loads. Assertions are "starts / loads", not content.
- **Needs Mark's standing OK** for one live play per candidate (AGENTS: a real provider connection needs his OK).
  Recordings open no provider connection.
- Checks the server's active stream count first and skips the live play (reported as skipped) if the provider is at
  its limit, so it never takes the household's last stream.
- Needs: Claude's credentials copied to the Mac (Keychain), a few follows on Claude's account for Sport.
- The Mac reaches the server on the LAN; GitHub runners cannot, so the smoke stays on the Mac.

## 7. CI, gates and releases
- **App gate:** Mac `changed` gate until phase 3, then package-graph selection. If the Actions trial passes (OPEN
  decision 3), PR-style checks move to GitHub's free macOS runners (public repo) running the three simulators in
  parallel, and the MacBook keeps the push gate, the live smoke and uploads. A Mac mini (16-24 GB) only if the trial
  fails.
- **Server gate:** unchanged (MacBook gate + GitHub CI), plus `tsc --noEmit` and the spec validation.
- **TestFlight route:** OPEN (offered to Mark): Mac upload (`pigtv-testflight`) by default, Xcode Cloud as fallback,
  to stop spending the monthly quota on ~8 checkpoint builds.
- Push hook and `.gate-log` rules stay as they are.

## 8. Reviews during the restructure (DECIDED, Mark 21 Dec)
No Codex review per build by default: the goal is to replicate the existing setup, and the move checks, unchanged
tests, snapshot baselines and live smoke are the proof. **A build is flagged for a Codex review** (round rules as
today) when it:
1. changes behaviour on purpose (anything a baseline or test had to change for), or
2. touches auth, sessions or redaction, the recording engine's logic (not just moves), ffmpeg arguments or the
   playback path's timing, provider routing/admission, a DB schema or migration, or the wire format, or
3. cannot show the equivalence proof (tests changed alongside code, snapshots re-baselined, replay diffs).
The thread says so in its brief, and the coordinator tells Mark before the review runs.

## 9. Risks and mitigations
| Risk | Mitigation |
|---|---|
| The move breaks something tests don't cover (focus, Top Shelf, deep links, background return) | 1.21.0 screenshot baselines, UI journeys unchanged, checkpoint TestFlight 1 on all devices before any rebuild |
| Swift 6 strict checking turns into a rewrite | Per target, in phase 4 only; Swift 5 mode allowed in the move |
| Package/access-control churn | One package with `package` access; no `public` |
| Xcode Cloud can't run the package plugin or tests that read sources | Generated client committed; source-reading tests already banned; `cloud` tier before each tf |
| Snapshot tests flaky across simulator/OS versions | Pin simulator model and OS per baseline; tolerance per image; baselines re-recorded only by a named command |
| 8 GB Mac disk and memory | Clean scratch per run (#466), one simulator at a time on the Mac, Actions for parallel runs |
| Real-data fixtures leak provider details in public repos | Redaction script + refusing test; clips never committed |
| Freeze pressure (Mark finds bugs during the freeze) | Logged and parked; only broken-for-daily-use fixes, on the new structure |
| Server TS conversion changes behaviour | Same tests unchanged + replay diff; playback/recording conversions flagged for Codex if logic changes |
| Remote Control drop-outs stall overnight runs | Watchdog check-ins (existing), nohup jobs with done markers |

## 10. Open decisions for Mark (one at a time)
2. OpenAPI spec as the contract source, generated Swift client and web types (recommended yes).
3. GitHub Actions macOS runners for parallel checks, MacBook keeps the push gate (recommended: trial in phase 0, then
   decide; Mac mini only if it fails).
4. Server to TypeScript by domain via Node type stripping (recommended yes, after the contract).
5. Minimum OS: keep iOS 17 / tvOS 26.5, or raise iOS to 18 (simpler Observation and navigation; depends on his
   devices). Recommended: raise only if every household iPhone/iPad runs 18+.
6. TestFlight route during the restructure (Mac first, Cloud fallback; offered).
7. Live smoke standing OK for one live play per candidate; channel names in committed fixtures.
8. App version for the post-move build (2.0.0 recommended).
