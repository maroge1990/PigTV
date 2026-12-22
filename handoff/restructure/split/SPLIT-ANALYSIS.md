# Would splitting app code cut gate time? (21 Dec 2026, analysis only)

Data: Tools/test-impact-map.json at 62f13bd (PigTV-Swift main e43964e). 101 runnable UI suites (tvOS 46, iPhone 22, iPad 33).
Replayed with the current map: 91 functional commits tf/664..e43964e, and the release ranges.

## Findings
- Release batches select nearly everything: tf/664..706 97/101, 706..729 101/101, 729..757 101/101. Every batch touches
  the core (AppPresenter, BrowseModel, PigTVApp, PigPopUpHost). Even an ideal split (every screen file reached only by
  its own area's suites) leaves these at 90, 101, 101. So a batch's first run gains ~nothing from splitting.
- Single fix commits (what resume reruns on later pushes): mean 55/101 suites. Ideal area split: 46 (-16%).
- Comment-only file changes: 5 of 215, not worth handling.
- Why fan-out is high: the map is file-level ("any line ran"). TabView builds every tab at launch, and the app opens on
  Sport, so tab roots, models and the pop-up host run in almost every suite.

## Top files (fan-out = suites across 3 platforms; churn = functional commits since tf/664)
| file | fan | churn | lines |
|---|---|---|---|
| SportHomePage.swift | 41 | 24 | - |
| SportFollowSettingsModel.swift | 69 | 9 | 1321 |
| SportHomeRules.swift | 46 | 11 | 437 |
| SportHomeCards.swift | 38 | 10 | - |
| PigPopUpHost.swift | 82 | 4 | 1105 |
| SettingsView.swift | 75 | 4 | 1284 |
| BrowseModel.swift | 84 | 3 | 2527 |
| AppPresenter.swift | 90 | 2 | 619 |
| PigTVApp.swift | 94 | 2 | 679 |

## Options
A. Function-level map (recommended): xccov's report JSON (already saved per suite by `record`) lists each function's
   line and execution count. Map changed hunks (old-side lines, diffed from the map commit) to functions; a hunk outside
   any function (stored properties, type declarations) falls back to file-level. No app code moves. Validate first by
   replaying the 91 commits offline from the recorded JSONs.
B. Test-only: suites that don't test Sport home launch on their own tab (fixture initialTab), taking Sport home off
   ~8-10 TV suites (Settings, Search, Recordings, Tab suites). Biggest churn file.
C. Physical splits (PigPopUpHost install vs presentation, AppPresenter, BrowseModel by domain): same effect as A for
   the host files, but large diffs in code under Codex rules and tab-bar/pop-up regressions history. Not recommended.
D. Lazy tabs (build a tab only when first shown): would cut cross-tab coverage most, but changes first-switch behaviour
   on tvOS (TabFlash history). Not recommended for test speed alone.

Estimate: A+B save ~2-4 min per fix push, ~0 on a batch's first run. Bigger levers remain flakes/reruns and running
the iPhone and iPad simulators in parallel.
