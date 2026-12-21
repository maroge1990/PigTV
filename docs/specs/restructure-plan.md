# PigTV platform restructure: plan (draft for review, 21 Dec 2026)

Status: revision 3 after Codex rounds 1 and 2 (handoff/restructure-plan-codex-r1.md, -r2.md). Round 1 fixes are tagged
[R1-Hn]/[R1-Mn], round 2 fixes [R2-Hn]/[R2-Mn] (R2-H1..H5, R2-M1..M4 in the order of round 2's new findings). Revision 4
answers the fix check (handoff/restructure-plan-codex-fixcheck.md), tagged [FC-1]..[FC-3]; an independent Opus reviewer
checked it (no high left) and its mediums are fixed in revision 5, tagged [OP-1]..[OP-5]. Owner decisions are marked DECIDED; open ones are marked OPEN.
Scope: both repos (`maroge1990/PigTV` server + web, `maroge1990/PigTV-Swift` Apple app).

## 1. Goal and ground rules

**Goal (Mark, 21 Dec):** put the platform in the best position to build on from here, not "good given what exists".
The restructure **replicates today's behaviour** in a new shape. It is not a redesign and not a bug hunt.

- **DECIDED: full feature freeze** until the restructure is complete. 1.21.0 (scope already frozen, in progress) ships
  first; after it, only fixes for things broken in daily use go in, and only onto the new structure.
- **DECIDED: new app shell, today's code moved in unchanged, then each area rebuilt** to the target shape. No clean
  rewrite.
- **DECIDED: no Android / Google TV client**, so the app stays Swift (no shared Kotlin core).
- **DECIDED: no Codex review per restructure build by default**, only where section 8 says a review is required. This
  plan itself is reviewed by Codex before work starts.
- **DECIDED: test with real data**: real server responses and real recording clips as fixtures, plus a live smoke run
  per TestFlight candidate (section 6).
- **DECIDED (Mark, 21 Dec 07:24Z): guiding rule for every remaining choice:** invest time now so future work is easier
  and faster; prefer the long-term option.
- **DECIDED (Mark, 21 Dec 07:24Z): decision 2 = one OpenAPI spec, Swift client and web types generated from it.**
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
- Server: a test validates every route's responses (golden fixtures and the synthetic real-shaped fixtures of 6.1)
  against the spec. **[R1-M2] Coverage is not circular:** an independent inventory (`api/client-inventory.json`) lists
  every request a shipped client makes: extracted from the Apple sources of the oldest supported TestFlight build to
  today, **every call site under `public/`** [R2-M1] (`api.js`, direct `fetch` and `API.authFetch` calls such as
  `/api/version` in `app.js` and playback resolve/transcode calls in `VideoPlayer.js`, media URLs set on elements),
  and `APPLE_CLIENT_ROUTES` (kept, not derived), including legacy routes, methods, status branches and media/non-JSON
  responses (HLS playlists, segments, logos, thumbnails). It is cross-checked by a request trace of the web on the
  fake-provider rig and of the app's UI journeys. A test compares inventory and spec in both directions; any unmatched
  method + path pair fails phase 1.
- App: `PigAPI` is generated from the spec (swift-openapi-generator, committed output so Xcode Cloud needs no plugin
  run), wrapped by today's `APIClient` surface so callers move over one call at a time.
- **[R2-H5] Transport equivalence before adoption:** phase 1 only generates `PigAPI`. Callers adopt it later, op by
  op, and only after a pilot routes generated operations through today's transport policy (one `URLSession` setup:
  no redirects on API requests, device identity headers, 401 recovery, recording 202/409/`Retry-After` handling) and a
  fake-server comparison shows old and generated paths send the same requests and produce the same results for
  redirects, 401 recovery, device headers, recording polling and conflicts. Media (playlists, segments, images) stays
  on its existing transport. Adoption is a review trigger (section 8).
- **[R1-M2] Pinned revision:** the app repo records the server commit its spec and goldens come from
  (`Tools/server-contract.rev`); generation, local tests and `ci_scripts/ci_post_clone.sh` (today it clones the server's
  default branch) all fetch that commit, so rebuilding one app commit always tests against the same contract.
- Web: TypeScript declaration file generated from the spec, used by `tsc --checkJs`.
- `CLIENT-CONTRACT.md` keeps the prose (meaning, rules, error texts); shapes live in the spec.

### 3.2 Apple app
**This table is the end state, reached target by target in phase 4. It is not the first cut.** [R1-H1] Today's code
is coupled across these lines (e.g. `APIClient.swift:167` calls `Recording.localResumeKey`; `GuideView.swift:106` needs
`AppModel`), and Xcode app/extension targets are outside a package's identity, so `package` access does not reach them
(SE-0386). The move (phase 2) therefore uses the cut proven by the phase 0 spike: one `PigKit` library target holding
every file of `PigTV/` except the entry points, a `PigShared` target for `Shared/` (app + Top Shelf), and a narrow
`public` surface (the root scene, the Top Shelf snapshot API). Each later extraction into the targets below happens
only after its dependency edges are cut, as its own reviewed step (section 8).

End-state targets (one local package `PigKit`):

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
  target. [R1-H2] Every package target keeps today's effective settings: Swift 6 mode and default actor isolation
  `MainActor` (`SWIFT_DEFAULT_ACTOR_ISOLATION` in today's project), via the manifest's swiftSettings.
- **Dependencies by protocol** (API, clock, storage, player), so previews, snapshot tests and UI fixtures share fakes.
- **One router:** every screen reachable by a deep link (`pigtv://...`), used by Top Shelf, UI tests and smoke runs.
- Dependency direction enforced by the package graph (features never import each other; shared needs go down to
  PigUI/PigCore).

### 3.3 Server
- **TypeScript run directly by Node 24 type stripping** (no build step; `.ts` files, erasable syntax only, `tsc --noEmit`
  in CI as the type check). Converted file by file; JS and TS live side by side until done.
- **[R1-M3] Loader conventions are proven by a pilot first** (phase 0): today's code is CommonJS with extensionless
  `require`s; type stripping needs explicit `.ts` paths, ignores tsconfig aliases and converts no module format. The
  pilot (one low-risk leaf, e.g. `textFold.js`) fixes the conventions (module format, explicit extensions,
  `import type`, `erasableSyntaxOnly`), pins Node and TypeScript versions, and updates in the same commit every
  hard-coded `.js` path: `verify-build.sh`, require-cache test doubles, worker entry points (`sportsEvents.js` and
  others). Proof: direct `node server/index.js`, the Docker image built by CI starting, and the affected tests.
- **[R2-H2] Stable data roots before any file moves:** some modules derive data paths from their own location
  (`recordingSegments.js` computes the recordings work root from `__dirname` and parent steps, and the engine stores
  that path in the database; `__dirname` is also used in `db.js`, `db/sqlite.js`, `authSecret.js`, `crashLog.js`,
  `shareFs.js`, `recordingReader.js`, `recordingThumbs.js`, `sportsEvents.js`, `sportsDashboardResponse.js`,
  `routes/logo.js`, `index.js`). The first server commit of phase 5 anchors every data, work, cache and secret root to
  one application-root constant independent of module depth, with a test per root, and it is reviewed. No server file
  moves folder before it lands. Each domain move is then proven on the packaged image with production-shaped mounts:
  old-to-candidate and candidate-to-old container replacement **during an active segmented recording**, checking the
  work files stay on the mounted volume and the recording completes.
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

### Phase 0: ready and prove feasibility (4-6 days)
- 1.21.0 ships (its own thread). Its later findings are parked unless broken for daily use.
- **Test-reliability build** (test-only): #444, #419, #455, #456, #395, #411, #466. Exit: three consecutive `changed`
  full runs on the Mac with no flaky failure.
- **Reference revisions pinned:** app 1.21.0 commit + TestFlight build, server commit/image. Everything is compared
  against these.
- **[R1-M1] Snapshot harness first, on the old app:** the same capture harness that later gates the rebuild runs
  against pinned 1.21.0 for every screen and state (Apple TV, iPad 13, iPad 11, iPhone; light and dark where
  supported), and must catch a deliberately seeded visual change. Its output is the baseline.
- **[R1-H1][R2-H1] Dependency spike (exit gate):** a throwaway branch that builds the phase 2 cut (PigKit + PigShared +
  thin tvOS/iOS app targets + Top Shelf) for both platforms, archives both, launches through the thin entry point with
  the existing launch fixtures (offline fixtures, UI-test launch arguments, deep links), and **passes the complete Mac
  `changed` gate** (contract checks, every unit test, the UI suites) with the gate inputs updated as in phase 2. It
  lists every edge that forced code to stay together.
- **[R1-M5] Xcode Cloud packaging pilot (exit gate):** one package test target with bundled fixtures (goldens) runs via
  `test-without-building` from built products alone (Mac `cloud` tier, then one real Cloud run), with discovered test
  counts and expected skips checked against `XcodeCloud.xctestplan`.
- **[R1-M3] Server TypeScript pilot (exit gate):** section 3.3.
- **[R1-M4] Measure one full checkpoint** on the Mac lane: clean full runs, archive, upload, processing, device check;
  re-estimate section 5 from it.
- Private captures and synthetic fixtures (section 6.1).
- **GitHub Actions macOS trial** (OPEN decision 3): a workflow on PigTV-Swift that builds and runs unit tests and one
  UI suite per simulator. Measures time and checks the runner has the tvOS 26.5 SDK.

### Phase 0b: dead-weight sweep, before the move (2-3 days, mostly parallel; Mark asked 21 Dec 08:01Z)
Nothing dead is carried into the new structure. Each kind is its own commit, each keeps the gate green, and the
named-check list may only lose tests that covered the removed code (listed in the commit).
1. **Apple:** unused declarations found by Periphery (or similar) on both platforms' schemes, confirmed by hand
   (SwiftUI previews, `@objc`, Top Shelf, UI-test hooks and launch arguments are false positives); `#if` branches for
   OS versions below the deployment targets; settings keys and feature flags nothing reads (`Labs.swift` and others).
   Needs one Mac gate slot.
2. **Server routes:** the route table compared with the request inventories (PR #467: 117 web + 70 Apple requests).
   A route no client calls is removed only if no TestFlight build still installed or supported calls it (routes kept
   for older builds in `APPLE_CLIENT_ROUTES` stay until that build is retired). Removing a route changes the wire
   format, so that commit is a review trigger (section 8).
3. **Server code:** unused files and exports (knip or similar), dead branches already tracked (#291), `retiredSettings`
   entries past their window. Mac-free (GitHub CI + the 4-min server gate).
4. **Database:** unused tables, columns and old migrations, and stale rows in production (read-only count), are
   **listed for Mark's decision, never dropped silently**; any drop is a schema change (review trigger, rollback
   rehearsal) and waits for phase 5.
5. **Tests** that only covered removed code go with it, named in the commit.
Timeline: +2-3 days, mostly overlapping phase 0's pilots and phase 1; net about +1-2 days on the critical path (one
extra Mac slot for the Apple sweep). It also makes the move smaller.

### Phase 1: contract (2-3 days, server release, no TestFlight)
- Write `api/openapi.yaml`; server test validates goldens and recorded real responses against it.
- Generate `PigAPI` and the web `.d.ts`. No behaviour change. Exit: server CI green, spec covers every route in
  `APPLE_CLIENT_ROUTES` and every web call.

### Phase 2: the move (1-2 days, checkpoint TestFlight 1)
- The cut proven by the spike: `PigKit` + `PigShared` + thin app targets. Files move with `git mv`; source edits limited
  to imports and the narrow `public` entry surface.
- Tests move with their code; no test changes an assertion.
- **[R2-H1][FC-1] Gate-inputs commit, separate and reviewed, layout-neutral:** the paths the gate and tests read change
  in their own commit before the source move, resolving each input from **both** layouts (old `PigTV/` and
  `PigTVTests/`, and the new package folders) so the commit passes the full Mac gate on the old layout by itself and
  needs no further edit when the files move. [OP-1] Inputs are found by a search, not a fixed list: every use of
  `SourceFiles.folder`, `#filePath` and literal `PigTV/` / `PigTVTests/` paths in tests and tools (about 85 files today, e.g.
  `BrandRulesTests` allowlist and file-count checks, `SportSpoilersTests`) is routed through one dual-layout resolver
  in this commit. [OP-2] The resolver requires exactly one match per file: a name found in both layouts, or in
  neither, fails, and `swiftFiles()` merges both roots; failing-before tests cover both cases. Inputs include: `Tools/test-contracts.sh` compiler inputs (today explicit `PigTV/*.swift` and
  `PigTVTests/*.swift` lists), `PigTVTests/Support/SourceFiles.swift` scan roots, test plans, fixture entry points.
  It is a verification-surface change, so it gets a Codex review (section 8). Its own gate run on the old layout must
  give the same named-check list as the commit before it, plus only the resolver's own new tests [OP-5]. The old-layout paths are removed only in phase 6.
  **Named-check comparison:** the list of
  every test and contract check with its outcome (pass/skip/fail) per tier and platform before the move must equal
  the list after it.
- **Source check:** a script fails the move commits on anything but renames, `import` lines and the listed entry
  declarations.
- **[R1-H2] Build check, separate allowlist:** project, manifest, Info.plist, entitlement and resource edits are listed
  and reviewed on their own. A script diffs before/after: effective build settings per target
  (`xcodebuild -showBuildSettings`, normalised), bundle IDs, entitlements, app group and Keychain access groups,
  deployment targets, and the file list of each built `.app`/`.appex` (resources, goldens excluded from the app).
- **[R1-H2] Upgrade test:** install pinned 1.21.0 on each simulator, sign in to the fake-provider server, set
  preferences, follows and Top Shelf data; install the candidate over it; check every item survived (no sign-in
  prompt, same settings, Top Shelf shows the same snapshot). **[R2-M2] Resume is checked in two separate cases:** a
  local-only position (the fake server's position endpoint made unavailable, so the candidate must read the installed
  account-scoped local key from `RecordingResume`) and a server-backed position with a different value; each must
  come back exactly.
- Exit: every unit and UI test passes as before; snapshots match the 1.21.0 baselines; Cloud plan passes with the
  same test counts; upgrade test passes; TestFlight 1 behaves exactly like 1.21.0 on Mark's devices.

### Phase 3: test pyramid (2-3 days, overlaps phase 4's first area)
- The phase 0 harness moves into each feature's test target with the 1.21.0 baselines.
- **[R1-M1] Assertion map before any suite retires:** a table maps every assertion of a retiring UI suite to the test
  that keeps it (snapshot, unit, or a journey). Input behaviour (remote holds, cancel, focus moves, pop-up navigation,
  e.g. `SportReorderShotsUITests`) stays in UI journeys, never a snapshot. Expect ~30-40 journeys, not a fixed number.
- Journeys declare the features they cross (a list in the test plan), so selection can map a journey to every package
  it traverses.
- **[R2-H4] Coverage map first:** today's collector (`Tools/test-impact.py`) only knows `PigTV/`, `Shared/` and
  `PigTVTopShelf/` paths and drops package sources. It learns the package paths and a full per-platform map is
  re-recorded after the move, before any shadowing; until then unknown paths keep the full gate.
- **Shadow selection:** the package-graph selector runs beside the re-recorded coverage-map selector for at least 10
  pushes that touch app sources. [FC-2] Eligible pushes are counted as they happen (logged per push); nothing assumes
  phase 4 supplies ten. Until the cutover is accepted, the coverage-map selector stays the gate. It replaces it only if, for every one, it selects every suite the map selects. A
  suite the new selector would drop is allowed only when its assertions are in the retained-assertion map and a seeded
  regression in that suite's area is caught by what the new selector runs. No "explained" differences otherwise.

### Phase 4: rebuild per area (10-13 days, one checkpoint TestFlight per area)
Order: PigUI (pop-up host, buttons, cards, focus) -> Sport -> Guide -> Recordings -> Players -> Settings + Search.
Per area: per-device view layers, `@Observable`, Swift 6 checking, protocol dependencies, deep links, snapshot tests.
Exit per area: unit tests and journeys pass, snapshots match the 1.21.0 baselines (any intended difference listed and
approved by Mark), upgrade test passes, live smoke passes, Mark's device check finds no regression. Each extraction
into its end-state target is its own commit with the source and build checks.

### Phase 5: server and web types (parallel with phase 4, no Mac)
- Server to TypeScript by domain (section 3.3), each a server release that Mark Force Updates. Not Mac-free: each
  release still needs the server Mac gate (budgeted in section 5).
- **[R1-H5] Workflow replay, not response replay:** ordered workflows (sign in, browse, play, schedule and record,
  rules firing, sport refresh, restart mid-recording, two viewers contending) run against **isolated copies of the
  same sanitized database and media folder, a fixed clock and the fake provider**, once on the reference server and
  once on the candidate. Compared: status codes, headers, bodies, database rows after each step, files written, ffmpeg
  arguments, lease and recording lifecycle (start, stop times, expiry, teardown). Normalisation is per field from an
  allowlist; nothing is ignored wholesale.
- **[R1-H5][R2-H3][FC-3] Rollback rehearsal on exact images, deploy by digest:** production follows the mutable
  `:latest` tag today (D-58), which can move to an unrehearsed image. During the restructure each release records the
  **running production digest** (read-only check) and the **exact candidate digest** CI built; both are rehearsed on an
  isolated copy of production-shaped persistent state (candidate passes the workflow suite, then the previous digest
  starts on the candidate-written state and passes too). **Production then starts the candidate only by that
  digest** (`ghcr.io/maroge1990/pigtv@sha256:...`, or an immutable SHA tag verified to resolve to it), set in the
  Unraid template instead of `:latest`; the running digest is checked before the release is accepted. No `:latest`
  deploys during the restructure: [OP-3] this overrides Mark's D-58 choice, so it was decision 9 for him: DECIDED 21 Dec 08:05Z, by digest. If he keeps `:latest`, a
  release is accepted only once the running digest after his Force Update is verified equal to the rehearsed candidate
  digest (residual risk: a newer image could start first; then roll back to the retained digest). [OP-4] Phase 0 rehearses
  on the Unraid rig: pasting a digest into the template, starting it, and rolling back to the previous digest. The previous digest is kept for rollback until the next release is accepted.
- **[R1-M6] Web equivalence:** baseline (reference) vs candidate browser journeys on the fake-provider rig (launch,
  sign-in, Guide, playback, recording actions) comparing screenshots and console errors, plus a reload with the
  previous release's assets already cached. Then `checkJs` on, components per page, generated types.

### Phase 6: close (1 day)
**Freeze exit checklist [R2-M4]:** every phase 4 area accepted; every phase 5 server release accepted on its
rehearsed digest (deployed by digest, or under `:latest` verified equal after the update, per decision 9); web equivalence passed; selector cutover accepted, or the coverage-map gate kept in service with its tools (never removed without an
accepted cutover); generated-client
adoption complete or explicitly left on the old transport; docs and decisions recorded; **Unraid switched back from the pinned digest to `:latest`** (Mark's condition for
decision 9; D-58 applies again), with the running image checked. The freeze lifts only when all are ticked.
- Remove the old target, `#if os` leftovers and the old-layout gate paths. [FC-2] **Only if the selector cutover was
  accepted:** activate the package-graph selector and remove the coverage-map tools. Otherwise keep the coverage-map
  gate and its tools in service (map re-recorded for the package paths), and shadowing continues after the freeze
  until the criteria pass. Update `AGENTS.md`, `ARCHITECTURE.md`,
  `TESTING.md`, `CLIENT-CONTRACT.md`, `DECISIONS.md` (new D-numbers for each decision here), `ROADMAP.md`.
- App version: 2.0.0 for the first TestFlight after the move (OPEN: or keep minor bumps; wire format unchanged).
- Feature freeze lifts; parked findings and iPhone parity resume on the new structure.

### Phase 7: switch the repos to private (after the heavy testing; Mark, 21 Dec 07:57Z)
DECIDED: both repos stay public through the restructure's testing (keeps GitHub's free macOS runners), then go
private. A late, separate step with its own checklist:
- Every anonymous reader gets a token first, then the switch: Xcode Cloud's `ci_post_clone.sh` (clones the server
  repo for the goldens: a read-only fine-grained token as a Cloud secret), the Mac and WSL clones and fetches, any
  workflow that checks out the other repo, scripts that read `raw.githubusercontent.com`.
- Container image: if `ghcr.io/maroge1990/pigtv` goes private, Unraid needs a `docker login ghcr.io` with a
  read:packages token before the next update (rehearsed on the rig first); otherwise the image stays public.
- GitHub Actions: private repos use paid minutes (macOS minutes count ×10 against the plan's allowance), so the
  Actions gate is resized or moved back to the Mac / a Mac mini; re-measure before switching.
- After the switch, the public-fixture rules (section 6.1) may relax; decided then, not assumed.

## 5. Timeline

| Phase | Days | TestFlights |
|---|---|---|
| 0 ready + pilots | 4-6 | 1.21.0 (+1 Cloud pilot run) |
| 0b dead-weight sweep | 2-3 (mostly parallel, +1-2 net) | - |
| 1 contract | 2-3 | - (server release) |
| 2 move | 1-2 | checkpoint 1 |
| 3 test pyramid | 2-3 | - |
| 4 areas | 10-13 | ~6 |
| 5 server/web | parallel | server releases |
| 6 close | 1 | - |

**[R1-M4][R2-M4] Revised: about 6-8 weeks** (early February with the holidays), ~30-35 builds. Phase 5 estimate:
replay and rehearsal tooling 3-4 days, then ~8 server releases (roots, shared types, ingest, channels, playback,
recording, sport, auth/admin) at ~1 day each including the server Mac gate (~4 min a run, small next to app slots),
rehearsal and Mark's Force Update, plus 2-3 days for the web. Phase 4 (~6 app checkpoints, each ~1-2 h of Mac time
plus Mark's device turnaround) runs in parallel. The selector cutover needs >=10 eligible app pushes, counted as they
happen; if fewer have happened by phase 6, the coverage-map gate simply stays (it does not delay the freeze exit). Re-estimated at the end of phase 0 from one measured Apple checkpoint **and** the measured roots/pilot server
release. The Mac lane is shared by both
repos: every app checkpoint (changed gate, `cloud` tier, upload route) and every server release (server gate) queue on
it, so phase 5 is not free. The phase 0 measurement replaces this estimate. Toolchain recorded separately: deployment
targets iOS 17.0 / tvOS 26.5, SDK from Xcode 27, simulator runtimes tvOS 27 / iOS 27 (the existing GitHub workflow
already picks the newest hosted tvOS runtime). Risks to dates: Mac gate failures, Xcode Cloud quota, DESKTOP Remote
Control drop-outs.

## 6. Testing with real data

### 6.1 Gate fixtures (every push)
- **[R1-H4] Raw captures stay private.** Real responses (Guide, Sport, recordings, scheduled, rules, settings) and
  real recording clips are captured with Claude's account into a private folder on the Mac/WSL, never into git (both
  repos are public; a redaction filter cannot make household viewing data or provider-specific data safe).
- **Public fixtures are generated, not scrubbed:** a generator reads the private captures and writes fixtures from an
  allowlisted schema: synthetic titles, channel names, IDs and dates, keeping the real data's shape, relationships and
  edge cases (long names, odd timestamps, overruns, empty days, divider channels). Only allowlisted fields are copied
  structurally; free text is always synthetic. Each generated set is read in full by Claude and by an independent
  reviewer subagent before commit.
- Public CI (GitHub, Xcode Cloud) uses the existing fake-provider goldens plus these generated fixtures. Private-capture
  tests run only on the Mac/WSL.
- Clips: real ones private (Mac only); public tests use synthetic ffmpeg clips with the same codecs and timestamp
  patterns, from a committed script.
- Fixtures are refreshed deliberately (a recorded command), never during a gate.

### 6.2 Live smoke (each TestFlight candidate, Mac only)
- The app on the Mac's simulators signs in to the live server with Claude's account (`claude-status`) and checks:
  one recording plays, Guide loads, Sport loads, sign-in and Top Shelf work. Assertions are "starts / loads", not
  content. **None of these opens a provider connection.**
- **[R1-H3] No live channel play by default.** A preflight count cannot guarantee a free provider slot (leases held by
  the stream coordinator are not all visible in status; new viewers race; the app can warm channels). Live channel
  start stays a step in Mark's device check.
- DECIDED (decision 7): a server **smoke
  admission mode** for Claude's account only, decided atomically inside the stream coordinator: admit only with at
  least one slot left free after admission, never preempt, no failover to another copy; the app's smoke launch
  disables channel warming and retries; the smoke verifies the lease is released (teardown) and reports "skipped" with
  the reason when not admitted.
- Needs: Claude's credentials copied to the Mac (Keychain), a few follows on Claude's account for Sport.
- The Mac reaches the server on the LAN; GitHub runners cannot, so the smoke stays on the Mac.

## 7. CI, gates and releases
- **App gate:** Mac `changed` gate (coverage map) until the selector cutover is accepted (phase 3/6), then
  package-graph selection. If the Actions trial passes (OPEN
  decision 3), PR-style checks move to GitHub's free macOS runners (public repo) running the three simulators in
  parallel, and the MacBook keeps the push gate, the live smoke and uploads. A Mac mini (16-24 GB) only if the trial
  fails.
- **Server gate:** unchanged (MacBook gate + GitHub CI), plus `tsc --noEmit` and the spec validation.
- **TestFlight route:** OPEN (offered to Mark): Mac upload (`pigtv-testflight`) by default, Xcode Cloud as fallback,
  to save the monthly quota. [R1-M4] Today's policy is Cloud first, and a Mac upload needs the ~45-min `all` tier on
  the exact commit; whichever route is chosen is validated in the phase 0 checkpoint measurement and written into
  PigTV-Swift `AGENTS.md`.
- Push hook and `.gate-log` rules stay as they are.

## 8. Reviews during the restructure (DECIDED, Mark 21 Dec)
Mark's rule: no Codex review per build unless Claude says one is needed. **[R1-H6] Claude says one is needed
(automatic, per risk batch, today's round rules) whenever a build:**
1. changes behaviour on purpose (anything a baseline or test had to change for);
2. touches auth, sessions or redaction; recording engine logic; ffmpeg arguments or playback timing; provider
   routing or admission; playback/recording ownership boundaries; shared caches or shared ownership/accounting; a DB
   schema or migration; the wire format;
3. changes the verification surface: client-contract coverage (spec, inventory, `APPLE_CLIENT_ROUTES`), gate
   selection, the equivalence tooling (move/build checks, snapshot harness, workflow replay, upgrade test), test plans;
4. converts a server domain to TypeScript in playback, recording or auth (even with identical tests);
5. cannot show the equivalence proof (tests changed with code, snapshots re-baselined, replay diffs).
Also a trigger: adopting generated API operations (transport, section 3.1) and the data-root anchoring commit.
**Exempt only:** a relocation the source and build checks prove mechanical, with an unchanged verification surface.
**[R2-M3] Precedence:** triggers 1-5 always win over the exemption. Mark's decision replaces only D-17's size rule
(~150 changed non-test lines) and only for exempt relocations; every other D-17 trigger stays. D-51 stays in full:
every fix made for a finding goes back to Codex for a narrow sign-off, and a relocation proposed as a finding fix is
not exempt. Recorded as a new decision in `docs/DECISIONS.md` and in both repos' `AGENTS.md` before the first exempt
batch. The brief names which applies; the coordinator tells Mark before a review runs.

## 9. Risks and mitigations
| Risk | Mitigation |
|---|---|
| The move breaks something tests don't cover (focus, Top Shelf, deep links, background return, installed state) | 1.21.0 snapshot baselines, UI journeys unchanged, build-settings and bundle diff, upgrade test, checkpoint TestFlight 1 on all devices before any rebuild |
| The target graph doesn't compile as drawn | Phase 0 spike; coarse first cut; extractions one at a time |
| Swift 6 strict checking turns into a rewrite | Per target, in phase 4 only; Swift 5 mode allowed in the move |
| Package/access-control churn | Coarse first cut; `package` access inside PigKit; narrow `public` entry surface only |
| Xcode Cloud can't run package tests or finds no fixtures | Phase 0 Cloud packaging pilot; generated client committed; source-scanning tests stay skipped in the Cloud plan; test counts checked; `cloud` tier before each tf |
| Snapshot tests flaky across simulator/OS versions | Pin simulator model and OS per baseline; tolerance per image; baselines re-recorded only by a named command |
| 8 GB Mac disk and memory | Clean scratch per run (#466), one simulator at a time on the Mac, Actions for parallel runs |
| Real data leaks into public repos | Raw captures private; public fixtures generated from an allowlisted schema with synthetic text; two reviewers per set |
| Live smoke takes the household's last provider slot | No live play in the smoke; optional admission mode only with Mark's OK and review |
| Freeze pressure (Mark finds bugs during the freeze) | Logged and parked; only broken-for-daily-use fixes, on the new structure |
| Server TS conversion changes behaviour or breaks loading | Pilot first; workflow replay with DB/file/lease checks; rollback rehearsal; playback/recording/auth conversions always reviewed |
| Web page split breaks script order or cached upgrades | Browser journeys baseline vs candidate, console errors, cached-asset reload |
| Remote Control drop-outs stall overnight runs | Watchdog check-ins (existing), nohup jobs with done markers |

## 10. Open decisions for Mark (one at a time)
2. DECIDED 21 Dec: OpenAPI spec as the contract source, generated Swift client and web types.
3. DECIDED 21 Dec 08:04Z (Mark): the MacBook stays the only app gate; no Mac mini now (maybe later). GitHub's runners
   were tried before and their slowness failed many builds, so: no UI tests and no snapshot tests on GitHub
   (snapshots depend on the exact simulator runtime, pinned on the Mac). After phase 3, an optional **non-blocking**
   GitHub lane runs only the package tests that need no simulator (`swift test` for PigAPI/PigCore on the macOS
   host, Linux where Foundation-only); it is promoted to blocking only after 20 consecutive runs with no failure the
   Mac didn't also see. Phase 0's Actions trial is dropped; the timeline assumes one lane.
4. DECIDED 21 Dec 08:03Z (Mark): full TypeScript, by domain, via Node type stripping (pilot first).
5. DECIDED 21 Dec 08:06Z (Mark): minimum iOS/iPadOS raised to 26.5, same as tvOS. Applied at the move (phase 2);
   `#available`/`#if` branches for older iOS go in the phase 0b sweep or with the move's build-settings check.
6. DECIDED 21 Dec 08:07Z (Mark): TestFlight uploads from the Mac first (gate-checked `pigtv-testflight`, needs the
   `all` tier on the exact commit, ~65 min of Mac lane per upload), Xcode Cloud as the backup. Section 5 counts ~8
   uploads against the Mac lane.
7. DECIDED 21 Dec 08:08Z (Mark): the smoke run will start a live channel, **after** the server smoke admission mode
   (section 6.2) is built, Codex-reviewed (playback/admission trigger) and released by digest. Built in the server lane
   as its own release (target: before phase 4's first checkpoint). Until it lands the smoke is recordings + page loads.
   Mark's standing OK for one live play per candidate is confirmed in one line when the mode ships.
8. App version for the post-move build (2.0.0 recommended).
9. DECIDED 21 Dec 08:05Z (Mark): server deploys during the restructure by the exact rehearsed image ID (digest) only,
   no `:latest` (overrides D-58 for the restructure; Claude gives the exact string per release, Mark pastes it in the
   Unraid template). Mark's condition (08:05Z): Unraid goes back to `:latest` when the restructure is complete (phase 6 exit item).
