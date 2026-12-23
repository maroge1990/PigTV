# Queued app fixes, ready (23 Dec 2026)

21 commits, one area each, shared code first. Code = PigTV-Swift `claude/project-thread-ozlwcq` at ffa4cd3 (that branch has
fixup commits; use these patches, `git am -3`). Base: the page data split, 13486e49. Tried 23 Dec 06:10Z: they apply with no conflict on
main 2568e884 + the eight flaky-test patches + the page data split. No build number in any; number the app commits when they go in.

| Patches | What | Build |
|---|---|---|
| 0001 | Coming up: official fixtures only (62b6140) | Sport |
| 0002-0005 | #540, games weeks ahead can be recorded: shared, Recordings, shared state, Sport (old 0305, 0306) | Sport |
| 0006 | #521, the press after a hold menu (old 0304) | Sport |
| 0007-0008 | #489, no empty columns on the Sport home: shared, Sport | Sport |
| 0009-0010 | dead layouts go: Sport, shared words (old 0300) | Sport |
| 0011-0016 | the Apple TV and iPad sport pages go: shared names, Search and Settings, Recordings, Sport, Player, shared sizes (old 0302) | Sport |
| 0017-0018 | ask before stopping: shared questions, Sport's Upcoming and Catch up (old 0301) | Sport |
| 0019 | ask before stopping: Recordings (needs 0017) | Recordings |
| 0020 | Record off after rewinding, programme on screen named (old 0303) | Player |
| 0021 | #544, All events shows a chosen competition's whole season | LAST; needs server commit 9c2606b0 live |

## Checked
- GitHub Mac run 51254766267 on 2a132eb: compiles for Apple TV and iPhone, UI tests too. Apple TV: all 2,269 unit tests pass.
  iPhone: 2,221 pass, 27 skipped, 1 failed: `GuideRefreshSwapTests/testAStaleRefreshKeepsEveryRowUntilTheNewGuideIsSwappedInOnce`
  ("Condition did not become true", a wait that ran out). No patch here touches the Guide and it passed in the Apple TV half, so it is
  PROBABLY a slow-machine failure, but that is not proven. None of the flaky-test patches changes this test.
- Contract check and the test tools' own tests: passed in run 51251472498 (e290e19).
- Codex: two full rounds. Highs fixed, one dropped with Codex's agreement. Open mediums: comments on PigTV #489, #469, #544, and issue #556.
- Codex check of the last small fix (a stop reports its own failure, and its test): APPROVED 23 Dec at ffa4cd3, no findings left.

## Not run
- iPad unit tests, every UI test, the Mac gate, test-contracts since e290e19.
- After 0014: re-record `Tools/test-impact-map.json`.

## When they ship
- #540: push `../0306-server-contract-doc.patch` to PigTV.
- 0014: PigTV PRODUCT.md and PARITY.md (list in `../README.md`).
- 0020: tell Mark that a Record button that is waiting is now drawn faint, on the iPad too.

## STATE
- Codex: signed off. No high open.
- GitHub Mac run 51272078876 (units/app-fixes-2: these patches on main 2568e884 + the flaky-test patches + the page data split), done 07:50Z:
  compiles for both; Apple TV 2,274 unit tests pass, iPhone 2,227 pass, 27 skipped, none failed, so the Guide test above did not fail again. It ran the stop
  test's version before last; the final one ran on Linux only (passes, and fails with each of three planted faults).
