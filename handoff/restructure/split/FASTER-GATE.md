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
1. **One full run per TestFlight, not three.** Tonight the same commit runs `changed` (every suite, three devices), then `push`, then `all`,
   because the upload wrapper wants a push/all line and testflight.sh wants its own marker. Accept a `changed` PASS of that exact commit when every suite
   ran on all three devices, with the screenshot suites checked separately. Saves about 2.5 h per TestFlight (estimate from tonight's
   schedule). It changes an upload safeguard, so it needs Mark's yes.
2. **The quicker tests** (test thread): 43 journeys for about 218 screen tests. Screen tests 90 -> roughly 30 min (estimate, 40 s a
   journey; today's average is 21 s a test). Full run about 40 min.
3. **Apple TV and iPad screen tests at the same time.** They are 80 of the 100 minutes and wait for each other. If the Mac holds both without
   timing failures: 100 -> about 60 min (upper bound). Needs its own build folder per device and a shutdown per simulator instead of
   `shutdown all`. Trial: three full runs, same verdicts as one after the other; speed tests never run this way.
4. **Lighter level for 0.0.1 builds** (Mark, 22 Dec 10:02Z; details not agreed): changed area, direct users, a short smoke check.
5. **Shared files.** Little to gain by moving code. Replay of 160 changes, choosing by the exact declaration changed instead of the
   file: median 69 of 104 suite runs, 5 of the 6 areas (file level: 68 when narrow, and 45 % run everything). The areas really do use each other's rules, so a safe choice stays
   wide. Worth taking: a shared file counts only for the areas that reach it (everything runs 45 % -> about 7 % together with BrowseModel), a change
   in the picker, not in the app. Not worth it now: splitting PigBase or SportCore for test time.
6. The fixed 10 minutes: unit tests by area would save up to 4. Last.
