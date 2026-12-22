# Splitting PigKit into areas (after 1.22.0)

Mark, 22 Dec 02:36Z: "we should get to the point where we will have a true code split as soon as possible"; 02:37Z, to the new
order: "ok great, lets continue with that". Rule kept: never move and improve in the same step.

## What was measured (move branch, build 783's sources; graph.py and tgraph.py here, by name matching, so approximate)
- 215 files, about 88,000 lines: Sport 76 files, Player 22, Guide 28, Recordings 23, Search 4, Settings 3, UI 30, Core 18, API 3, App 5.
- It is not a pure file move. The areas refer to each other: Guide -> Recordings 13 files, Sport -> Recordings 11, Player -> Sport 9,
  Recordings -> Sport 9, Player -> Recordings 7, others 1-6. 22 Sport files, 4 Guide, 4 Player and 2 Search use `AppModel`.
- Most of the shared names are small pieces that can sink to PigUI/PigCore (ChannelLogoTile, DetailText, DetailPage, SportBadge,
  SportQuality, SportEvent, GuideDayStrip, ProgrammeTags). The rest are one area opening another's screen, which needs a seam.
- Tests: 101 UI suite/device pairs. A changed file is now run by, median: Sport 20, Guide 25, Recordings 15, Player 9, Settings 75,
  App 90, UI 49 suites (many higher: max 80-94). By name, own-area pairs: Sport 28, Player 14, Guide 9, Settings 4, Recordings 3, Search 1;
  42 are shared or cross-area, to be declared per journey.

## Order (each step its own commits)
1. **Sink**: types used by two or more areas go to PigUI/PigCore files. Moves only, checked by move-check.py. Still one module.
2. **Seams**: where an area opens another's screen or uses AppModel/AppPresenter, it calls through a narrow protocol or closure the app
   fills in. Real edits, no behaviour change. Reviewed (plan section 8: ownership of playback/recording is touched).
3. **Targets**: PigCore, PigUI, then Search, Settings, Recordings, Guide, Player, Sport, App. Imports and `package` access only.
4. **Tests**: unit tests move to their area's test target; each UI journey declares the areas it crosses; the area selector.

No Mac: writing 1-4, all compiles (GitHub, tvOS and iOS, compile/** branches), move-check, the selector's own tests, a replay of past commits.
Mac: full gate after 2 (about 1 h 40), full gate + screenshots + upgrade check after 3 (about 4 h), map re-record (about 3 h 40, needed after
the move anyway), seeded faults (about 2 h). About 11-12 h in all.

## The safety check that holds it up
Plan phase 3: the new selector runs beside the coverage map for 10 app pushes and must select every suite the map does. Ten pushes is
most of phase 4, and by design the area selector drops suites that only pass through an area's code, so it would rely on the exception anyway.
Recommended replacement: (a) replay the recorded history of past commits through both selectors and explain every dropped suite in the assertion map,
(b) one deliberate fault per area, on the Mac, which the area's own tests must catch, (c) Codex on the selector (section 8, trigger 3),
(d) a full run before every TestFlight, so a miss is found before Mark gets the build. The coverage map stays the gate until a-c pass.

## Findings while preparing (22 Dec, working notes)
- `BrowseModel` (Core) holds every area's model and `AppModel` holds the player and pop-ups, and every area uses both. So the first cut is
  layered: PigAPI, PigUI, one core per area (models and rules, no views), an AppState target (BrowseModel, AppModel), then the view targets
  and the app. Splitting BrowseModel itself is per-area work in phase 4. A change in an area's core is selected by area, and the planted
  faults must include one in each area's core, because the target graph alone would say "everything depends on it".
- RecordingPlayer/Playback/Thumbnails/Resume belong with the player: a file assignment, no edit.
- About 150 of the 202 types shared between areas have a small closure (under 650 lines) and can sink as plain moves.
- Crossing a target needs `package` on what is used, and 660 of 793 structs rely on the implicit initialiser, which is never `package`. A tool
  adds both FIRST, while it is still one module, so that commit compiles and is proven alone (GitHub), before any target exists.
- Watch: cross-module calls lose whole-module optimisation; run the speed suite (GuidePerf) before and after.

## Target layout (from cores.py: files without a SwiftUI import are nearly layered already, about 50 upward references to clear)
PigShared -> PigBase (API, Core models, UI) -> SportCore, PlayerCore, RecordingsCore, GuideCore, SearchCore -> PigState (BrowseModel, AppModel,
AppPresenter, search host) -> Sport, Player, Recordings, Guide, Search, Settings (views) -> PigKit (root scene). Core order is a DAG, the
SportHomeRules/RecordedRules cycle is cut by sinking the small shared types.

## Work list (up.txt: every reference that points the wrong way between targets; about 90 into the cores and state, about 100 between areas)
- Sink as plain moves: closure under about 650 lines in up.txt (metrics, texts, quality, recording actions, day strip, resume, thumbnails...).
- Seams, about 25: SportFrontText/FixtureText/SportCardTint in PageWords, RecordingSides and PigLogoContrast; RecordedRules <-> SportHomeRules;
  AppPresenter used by SportFollowSettingsModel and RecordingDownloads; GuidePerf counters; GuideFixtures; AppPresenter's pages (RecordPage,
  RecordingView, ChannelPageView, RecordingPlayerScreen, SportGamePress, Guide card hosts), which belong in the app target; PlaybackModel in AppModel.
- Step 1 (package access and 186 written initialisers, by access.py) = patch 0400, on GitHub branch compile/split-1.

## Simulation (try.py, 22 Dec, after the plan went to Codex)
If areas may import each other one way only (Recordings, Sport -> Player; Guide -> Recordings, Player; Search -> Sport, Guide, Recordings;
Settings -> all), the split closes with about 16 seams instead of about 25, 235 types (about 18,000 lines) moving as whole pieces and nothing
left pointing the wrong way. Cost: a change in the players also reaches the areas above them, so those edges stay narrow and are named in the
selector (which screens cross), not treated as "run everything above".
Seams: PageWords, RecordingSides, PigLogoContrast, LinkGate, ChannelArtwork->GuidePerf, SportFollowSettingsModel and RecordingDownloads ->
AppPresenter, RecordingRuleOwner, SportHomeRules <-> RecordedRules, SportCardRules->SportHoldMenu, AppModel->LibraryView, AppPopUp->SportGamePress,
AppModel/BrowseModel -> GuideFixtures, BrowseModel->GuidePerf. The pop-up hosts and page presenting move to the app target.

## Result of layout.py and the replay (22 Dec, 04:00Z)
- 14 areas, no reference points upward, 5 small seams (0400). The move (0401) loses no line: the multiset of source lines
  before and after differs only by added imports, #if and blank lines. Source scans read a split file as one: over every
  test that reads a split file, no literal is missing or miscounted, and 4 differ only in order (to confirm in the unit run).
- replay.py, the last 160 app commits up to 62f13bd (area found from the changed lines' enclosing type, so approximate):
  85 (53 %) stay inside areas and would run a median 25 of 65 screen suites (own area + 4 crossing journeys); 75 touch the
  shared parts (PigState 38 alone, PigBase 22 alone, both 10) and run everything. A push of many commits runs the union.
- So: a build scoped to one area gains most; mixed fix builds gain little until PigState (BrowseModel) is split by area.
  That is the first follow-up after the split, before the rebuilds.
- The coverage map can't do this narrowing: every suite covers files of nearly every area, because the app starts whole.

## After Codex's review (22 Dec 06:23Z: proceed, keep the coverage gate until the area selector is proven)
- Taken: 1 fixture labels fixed (0404), lits.py proves no string literal in the app changed. 2 the selector reads raw paths, both sides of a move
  (0405, `select --areas`, Tools/test-areas.json: which areas' behaviour each suite asserts; it fails wide). 4 order_check.py, separate from
  move.py: 5,066 declarations over four builds (tvOS/iOS, debug/release), each whole, under the same conditions and in its file's order. 5
  init_check.py: 397 written initialisers against the memberwise ones (names, order, defaults, assignments); 10 shapes read by hand. 6 the
  RecordingRuleOwner defaults sit beside their protocol in SportCore.
- Faults: 35 in the hosted tests (/mnt/project-files/test-map/FAULTS.tsv) and 9 in split-faults.py (PlayerCore, PlayerUI, SearchCore, SearchUI,
  and crossings Sport to player, Guide to Settings, Sport list to Record on TV and iPad, Guide to player). `choose` proves, with no Mac, that the
  selector picks the test meant to catch each; the Mac then proves that test fails with the fault in. One fault goes through the real gate whole.
- Numbers, suites per change on Apple TV of 45: player 11, Guide 16, Recordings about 13, Search 5. Sport is the wide one (55 of 104 suite runs over the
  three devices), and over half of past changes are Sport, so its gain waits for the shorter journey suites. replay2.py: of 160 past commits 88 are
  narrow; PigBase (38) and PigState (28) are why the rest are not.
- Kept against Codex's advice: four-device screenshots for 1.23.0 (promised to Mark).
- To add before 1.23.0: one Apple TV journey over the pop-up seam (edit a Record draft over Upcoming, Undo over the list).

## After the independent Opus review (22 Dec 08:30Z, stands in for Codex; OPUS-REVIEW-*.md)
- The split itself: nothing found that changes how the app behaves. One tool fix (sync-brand.sh), taken in 0409.
- The area picker: two highs, both taken in 0409. A file now also counts for each area that uses it (`area_users`), and
  ReturnFromBackgroundUITests names Settings. While it is proven, use `--areas --with-map` (the union). Codex looks at it second.
- What it costs: replay of 160 past commits, safe picker: 88 narrow, median 68 of 104 suite runs (members used through BrowseModel included), against 61 with the map. So choosing by area
  saves no time by itself. The time comes from (1) the test thread's quick tests replacing suites, (2) fewer changes in PigBase and PigState
  (66 of the 160: BrowseModel split, then PigBase by user), (3) no more recording of the map (about 3.7 h each time).
- Not caught by the table's tests: 210 of 244 single entries can be removed without a test failing (it checks identifiers only).
- iPad: no release tier runs its whole UI set; the full run before a TestFlight must include it (`mac-gate.sh changed` with every suite did for 784).
