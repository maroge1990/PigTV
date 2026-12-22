**Verdict: needs-attention (one low finding, in a tool; no run-time behaviour change found in the app).** I found nothing that would stop this going forward to the UI-test and Release runs listed below.

Reviewed `1c4b8bd6..a141bb49`. The clone's checkout is four commits later (48117b0e); those commits touch only docs, tests and tools, so `PigKit/` is identical to a141bb49.

## High
None.

## Medium
None.

## Low

### 1. `Tools/sync-brand.sh:78` no longer compiles: `BrandLayout.swift` now needs a package name
- **Scenario:** the next brand sync runs `swiftc -O "$layout" "$tmp/main.swift"`. Commit B made `BrandLayout` `package`, and that access level needs `-package-name` on the command line. 933c80e9 updated the path in this script but not the flags (`Tools/test-contracts.sh:60` did get `-package-name pigkit`).
- **Evidence:** I type-checked `PigBase/BrandLayout.swift` with Swift 6.3.3, with only its CoreGraphics import swapped for Foundation. It fails: "BrandLayout.swift:9:13: error: the package access level used on 'BrandLayout' requires a package name; set it with the compiler flag -package-name". The 1c4b8bd6 version passes, and the new one passes with `-package-name x`.
- **Impact:** the script stops after it has copied the icon layers but before it makes the launch images, so the brand assets are left half synced. It fails visibly. The shipped app is not affected.
- **Fix:** add `-package-name pigkit` at line 78 (and to the command in the comment at `Tools/render-launch.swift:7`), then run the script once on the Mac.

## What I tried to break, and what held
These are results from my own scripts, or from reading where it says so.

- **Code lost, duplicated or put under another `#if` (commit A):** all 1,405 top-level items are the same text before and after. Every code line keeps its `#if` conditions and enclosing type. The only added lines are imports and their `#if`/`#endif`.
- **Edits in B and D:** no code line is missing. Beyond access, imports and initialisers, the only changes are `Category` to `PigBase.Category`, two `nonisolated` stored properties on `ServerInfo`, and two one-line structs opened up to hold an initialiser.
- **Written initialisers:** 238 are new and no existing one changed. A script matched 220 against the stored properties for order, label, type, default, `@ViewBuilder`, `@Binding` and `@ObservedObject`. I read the other 18 by hand; all match what Swift would have synthesised, including the separate tvOS and iOS defaults of `GuideGridMetrics`.
- **Shadowing, overloads and witnesses:** no two modules hold overloads of the same member of a type. No overload set mixes internal and `package` members, apart from `RecordingRuleOwner`'s two requirements and their defaults. `BrowseModel`'s own versions of those sit in the module that declares the conformance, so they are still used. No `==`, `hash`, `encode` or `init(from:)` ended up in a different module from its type. The one conformance declared away from its type is `RecordingRule: SportTeamRuleFields`, which has no defaults.
- **The pop-up hook:** `appPopUpsOver` and `AppPopUpPages` exist only on tvOS, and `PigTVApp.init` sets the hook before any view. The Top Shelf extension does not use it. The content is now wrapped in `AnyView`; its underlying type never changes, so I expect state to be kept, but that is reasoning, not a run.
- **Names, bundles and paths:** I found no type name, module name or `#fileID` used as a stored key. Colours still use `bundle: .main`. The one `#filePath` in the app is a debug fixture fallback, and its file did not move.
- **Release-only branches:** there are eight `#else` branches of `#if DEBUG`; their conditions and text are unchanged. There are no simulator-only branches.
- **Package list:** the imports in each area match its declared dependencies exactly, with no cycle.
- **Tools:** `test_impact_test.py` (39 tests, at 48117b0e) and `test_contracts_test.sh` pass. The contract-check sources, type-checked on Linux with stub Apple modules, give the same four Linux-only errors before and after.

## Not checked
- Nothing was built or run with Xcode: no app, unit test, UI test, Release build or archive.
- **Speed.** The guide grid now calls `GuideCore`, `PigBase` and `PigState` across module boundaries, where Release may inline and specialise less. I have no measurement either way, so this is an open question, not a finding.
- The real contents of the framework and the Top Shelf extension (linking, symbols, size).
- `Tools/sync-brand.sh` itself on a Mac; I only type-checked the file it compiles.

## Checks I would insist on
1. **Apple TV simulator, the hook:** open All live games, then Coming up; from each, open Record, Change recording and the Watch card. Each must draw over the list, take focus, and Menu must return to the row that opened it. Repeat once with an Undo toast showing.
2. **The full UI suites** on Apple TV, iPhone and iPad, plus before/after screenshots of every page.
3. **Release builds for both platforms**, ideally a device archive, launched once: the unit tests do not exercise the Release-only branches.
4. **Guide speed in Release**, before and after, on the same Apple TV: scrolling, focus moves and first page.
5. **Top Shelf:** write a snapshot from the app, read it in the extension, and open a card.
6. **Upgrade over the current build:** sign-in, settings and saved positions are kept.
