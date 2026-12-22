# Making each Mac run shorter (draft, 22 Dec 2026; nothing here is merged)

Measured, the 784 changed gate with every suite, 5,985 s:
| Part | Minutes |
|---|---|
| Export, Apple TV build, contract checks | 1.8 |
| Unit tests (about 2,280) | 6.1 |
| iOS build and simulator starts | 1.7 |
| Screen tests: Apple TV | 40.5 |
| Screen tests: iPad | 39.1 |
| Screen tests: iPhone | 10.3 |
So the fixed part is about 10 minutes, not the 25 assumed before. Full build 86-93 s, incremental 83 s: keeping build folders gains nothing.

## What to do, best first
1. **One full run per TestFlight, not three**: ONE-RUN.md. Saves about 1 h 40 (corrected: the push run is about 50 minutes, not 100). Needs Mark's yes.
2. **The quicker tests** (test thread): 43 journeys for about 218 screen tests. Screen tests 90 -> roughly 30 min (estimate). Full run about 40.
3. **Apple TV and iPad at the same time**: later/0411, off by default, tested with a stand-in build tool. 100 -> about 60 min at best. DOUBTFUL: the
   Mac has 8 GB of memory and uses swap with one simulator. Trial after 1.23.0: one run; if any test fails that passes alone, drop the idea.
4. **Lighter level for 0.0.1 builds**: later/0410 (`--areas --light`), off by default. Replay of 160 changes with the 43 journeys:
   | Rule | Typical journeys | Average |
   |---|---|---|
   | everything a change could reach (today's safe picker) | 43 of 43 | 37 |
   | changed area + direct users + smoke (the suggestion of 22 Dec) | 43 of 43 | 37 |
   | changed area only + smoke; shared files: the areas that name them | 18 of 43 | 28 |
   So only the third is really lighter. It still chooses the intended test for all 10 planted faults. It would miss a fault that only shows on another area's screen;
   the full run before a 0.1.0 catches those.
5. **Shared files.** Nothing to gain safely: following every use, 96 of 97 shared files still reach all screens or cannot be traced. In the lighter level a
   shared file counts for the areas that name it: changes that run everything fall from 43 % to 2 %. Moving code out of PigBase or
   SportCore for test time is not worth it.
6. The fixed 10 minutes: unit tests by area would save up to 4. Last.

## Decided by Mark, 23 Dec 2026 (card): "Same, plus a nightly full run"
Applies only once the quicker tests are proven and in use. Until then nothing changes.
- 0.0.1 TestFlight: every unit test, the changed area's screen tests, and the smoke set (/mnt/project-files/test-map/SMOKE.md: open, tabs, sign in, play, record; single tests).
- Every night: `mac-gate.sh release` on main, on the MacBook. A failure is reported in the morning and gets its own test.
- 0.1.0 and up, and any change to shared code (PigShared, PigBase, SportCore, PigState, project or gate files): `release` before the upload.
- To write: a `light` level that leaves its own record, and testflight.sh taking that record only when the version is x.y.z with z > 0 and the picker found no shared file changed since the last full pass.
- Not covered by either run: signing in to a server and booking a recording for real. All fixtures are offline.

**Changed by Mark, 22 Dec 20:32Z** (he agreed the coordinator's plan, step 1): in a 0.0.1 build a shared file runs the areas that use it plus the smoke set, not everything. Uses are followed
through other shared code (core-split/RESULT.md). Everything still runs when no user is found, or the project or a gate file changes. 0.1.0 and up, and the nightly run, stay full.
Being written now as the `light` level (later/0413); it needs its own Codex review, a real pass and a planted fault, and is not used before the quicker tests are in and the nightly run works.
