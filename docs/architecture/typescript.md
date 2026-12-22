# Server TypeScript: conventions

What the phase 0 pilot (restructure plan 3.3, R1-M3; #468) settled before the server is converted domain by domain. The
pilot module is `server/services/textFold.mts` (pure, ten requirers, loaded in the sport worker thread too).

## Conventions

- **No build step.** Node runs TypeScript itself (type stripping). Node **≥ 24.12** (`package.json` `engines`; 24.0–24.11
  print an ExperimentalWarning on every start). The image takes the newest 24.x from NodeSource; CI takes `node-version: 24`.
- **`.mts` files, ES modules.** Never `.ts`: `package.json` has no `"type"`, so Node would decide a `.ts` file's format by
  trying CommonJS first and reparsing (a `MODULE_TYPELESS_PACKAGE_JSON` warning on every `.ts`-to-`.ts` import), while
  `tsc` would call it CommonJS and refuse `import.meta`. `.mts` is ESM to both. Not `.cts`: CommonJS TypeScript can only
  `require` untyped (`import x = require()` is not erasable).
- **Erasable syntax only** (`erasableSyntaxOnly`): no `enum`, `namespace`, parameter properties or `import =`. Use
  `as const` objects and unions. `import type` for types (`verbatimModuleSyntax`).
- **Explicit extensions everywhere.** CommonJS callers write `require('./textFold.mts')`; TypeScript writes
  `import { x } from './y.mts'`. An extensionless `require('./textFold')` no longer resolves.
- **Importing a not-yet-converted `.js` module:** the default import, `import dep from './dep.js'` (= its
  `module.exports`; it sees a test's later stub of `dep.fn`). Named imports from CommonJS work only where Node's lexer can
  see the name (`module.exports = { a, b }`), not `{ a: () => … }`, and fail at load otherwise. Types come from the
  JavaScript, inferred and unchecked (`allowJs`, `checkJs: false`).
- **Areas convert side by side.** A converted module that another area still requires by its old name leaves exactly one line
  there, `module.exports = require('./x.mts'); // until its last caller is converted` (a route: `require('./x.mts').default`),
  so no area edits another's files; `module-boundaries` accepts that line and nothing more. The area's own callers and tests
  name the `.mts`; the last caller's area deletes the line.
- **A route module** ends with `export default router`; `index.js` and tests mount `require('./routes/x.mts').default`.
- **A `require` inside a function becomes a static import**, unless the imported module reaches back to this one through
  top-level `require`s (Node then throws `ERR_REQUIRE_CYCLE_MODULE`): then keep it late with `createRequire`,
  exactly `const lazyRequire = createRequire(import.meta.url);` (the one `import.meta.url` `test/app-root.test.js` allows).
- **Shared types:** `server/db/types.mts` (`Db`, for `const db: Db = getDb()`, whose statements are typed
  `db.prepare<[params], Row>(sql)`), `server/routes/types.mts` (`req.user`). Types a module's callers need are exported beside it.
- **Types only, never behaviour:** a conversion adds annotations, `!` where the code already relied on it, and casts at
  the edges (`req.body as …`, unchecked). Anything better goes in a later commit with its own test.
- **No top-level `await`** in a server module: CommonJS callers `require()` it, which cannot wait.
- **Paths:** never `__dirname` or `import.meta.dirname`: roots come from `server/appRoot.js`, a worker or child file from
  `require.resolve('./x.js')` or `import.meta.resolve` (`test/app-root.test.js`). `new Worker()` and `fork()` take a
  `.mts` entry as they are.
- **Strict type check, no emit:** `npm run typecheck` (`tsc -p tsconfig.json`): `strict`, `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`, `module: nodenext`. TypeScript and `@types/node` are pinned exactly (dev dependencies;
  the image installs none). The checker is TypeScript 7, installed as `typescript-7` (an npm alias): the
  name `typescript` holds 5.x, only for `openapi-typescript`, which needs its compiler API. `test/typescript.test.js` runs it, checks every server TypeScript module is `.mts`, that each
  library module loads from CommonJS with nothing on stderr, and the pins. **A worker or child entry point is named
  `<name>Worker` or `<name>Child`** (every one today is; the test checks each `require.resolve`d target): it may need
  `workerData` at load, so it is only parsed with `node --check`. The image's
  test run skips `tsc` (`--omit=dev`), so `docker-publish.yml` runs `npm run typecheck` before it builds the image.
- **Tooling that walks `server/`** counts `.mts` (`module-boundaries`, `ci-test-plan`, `guide-index`, `verify-build.sh`'s
  must-not-return greps) and follows `import … from` as well as `require`. `module-boundaries` names modules by id
  (path without extension) and fails if a module a rule names is missing, so a rule keeps guarding a converted module.

## What breaks when a module converts (check each one)

- **Its exports become a module namespace:** a test that replaces an export (`mod.fn = fake`) is silently ignored in
  sloppy code and throws in strict code. Stub through an exported mutable object (`tuning`, `deps`, `_set…`), as the
  newer modules already do. A `.js` caller can hold the module behind a method of its own that a test replaces
  (`syncService._links()`); or fake a `.js` dependency instead (`db.settings.get`). Else `test/helpers/replaceExport.js`:
  `replaceExport(mod, 'fn', fake)`, required before the module loads; it also changes the module's own calls of `fn`.
- **It cannot be forgotten:** deleting a `.mts` from `require.cache` does not make Node load it again. A test that needs a
  second copy (another start of the server) uses a second sandbox folder or a child process, unless the module keeps no state.
- **Tests that run its source in `vm`** (5 files) get TypeScript they cannot parse: strip it first
  (`module.stripTypeScriptTypes`) or test through the module.
- **Hard-coded paths:** tests that read a server file's source (27 files), `verify-build.sh` (45 server paths) and
  `require.cache[...]` doubles (7 files) name `.js`; each move updates them in the same commit. `check_absent` fails when its file is gone, so a moved file's guards cannot go quiet.
- **Comments and docs** that name the file (`grep -rn "name\.js"`), except `docs/DECISIONS.md` and the archive.

## Pilot record (21 Dec 2026, WSL, ~50 min)

Proven: `node server/index.js` starts; the textFold tests and every requirer's pass (sport, library search, recording
rules, the sport worker); `tsc` fails on an `enum`, a type error and a stray `.ts`. Not provable here (no Docker): the
image copies `server/` whole (`COPY . .`) and starts with `node server/index.js`, so the `.mts` is in it and the
in-image test run on CI is the proof. **Estimate for the whole server** (167 files, ~50k lines): the mechanical part
(rename, ESM syntax, callers, paths, test doubles) about 1 day per 25 files; strict types about 1 day per 3–4k lines;
together roughly **15–20 working days**, domain by domain (plan 3.3 order), each a server release behind the Mac gate.

## Areas converted

| Area | Modules | Proof |
|---|---|---|
| Channels | `stableIds`, `channelNumbers`, `hiddenChannels`, `guideCategories`, `importFilters`, `channelLinks`; routes `channels`, `lineup`, `links`, `favorites`; `channelIds` | its tests, `verify-build.sh`, the workflow replay (docs/TESTING.md) |
| Playback and providers | `adtsProfile`, `channelHealth`, `channelMeasurements`, `channelProfiles`, `channelQuality`, `channelWarming`, `feedLag`, `feedLagLimit`, `feedLoop`, `feedPace`, `feedPlaceholder`, `hlsPlaylist`, `hwDetect`, `ingest`, `mediaToolVersions`, `playbackErrors`, `playbackEvents`, `playbackHandles`, `playbackInterruptions`, `playbackStart`, `playbackStrategy`, `providerRouting`, `sessionAccess`, `stallWatchdog`, `startPhases`, `streamCoordinator`, `streamProbe`, `streamRelay`, `streamUrl`, `transcodeSession`, `tsKeyframes`; routes `playback`, `proxy`, `transcode` | its tests, `verify-build.sh`, the workflow replay |
| Sources, guide and library | routes `epg`, `library`, `logo`, `sources`; `backupChannels`, `epgLogoFallback`, `epgMapping`, `epgParser`, `feedCheck`, `guideIndex`, `libraryRev`, `librarySearch`, `logoCache`, `m3uParser`, `programmeFields`, `programmeSearch`, `providerFetch`, `providerFields`, `providerPromotion`, `rawChannels`, `sourceTest`, `svgRaster`, `syncService`, `textCleanup`, `xtreamApi` | its tests, `verify-build.sh`, the workflow replay |
| Database, sign-in, settings | `db`, `auth`, `authSecret`, `redact`, `providerLabel`, `retiredSettings`; services `deviceAuth`, `providerAccounts`, `accountKey`, `secretMask`, `rateLimit`, `crashLog`, `serverErrors`, `slowRequestLog`, `compressionFilter`, `dbMinimum`, `loopDelay`; routes `auth`, `devices`, `me`, `info`, `providers`, `settings` | the same |
| Schema, backups, status | `db/sqlite`, `services/dbBackup`, `routes/status` (`appRoot`, `version` and `index` go last) | the same |
| Sport | the `sport*` and `sports*` services, `espnState`, `espnRequestPolicy`, `eventChannels` and route `sports` (`gameRuleLife` goes with Recording). Names a test replaces are in each module's exported `stubs`; `sportFetch` loads `sportsDashboard` late | its tests, `verify-build.sh`, the workflow replay |
| Recording | `recordingsDb`; route `recordings`; `recordingEngine`, `recordingRules`, `recordingSegments` and the other `recording*` services, `shareFs`, `shareFsWorker`, `notify`, `adDetect`, `gameRuleLife` | its tests, `verify-build.sh`, the workflow replay |

## The web app

`public/` stays plain JavaScript with no build step; `tsc` only reads it (`tsconfig.web.json`, `npm run typecheck` and
`test/typescript.test.js`). Declarations are in `types/web/`, which the page never loads.

- **Not strict** (`strict: false`): no null checks and no implicit-`any` errors. It catches unknown names, wrong
  argument counts and mismatched types.
- **A part of a class** is `const <Class><Part> = { … }; Object.assign(<Class>.prototype, <Class><Part>);` with
  `/** @satisfies {ThisType<Class>} */` above it, and is listed in `types/web/<area>.d.ts`, else `tsc` does not see its methods.
- **State set outside the class's own file** (`this.x =` in a part) is declared in the same `.d.ts`, untyped.
- **Elements** found by `querySelector`, `getElementById` or `event.target` carry the members listed in
  `types/web/dom.d.ts`, untyped: casting each was not worth the noise.
- **API answers** are typed by the comment above each method of `api.js`: `@returns {Promise<Answer<'getSources'>>}` (the
  operation's name in the spec; `types/web/api.d.ts`). A new named call gets one. Where the spec names no fields the answer is `any`. `skipLibCheck` is off so that a broken
  declaration fails the check instead of quietly turning everything into `any`.
- **What it does not catch:** an unknown member of a plain object literal (`API.nope`, `UI.nope`) passes, because
  `tsc` treats such objects in JavaScript as open.
