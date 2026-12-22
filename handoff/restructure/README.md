# App restructure hand-off (PigTV-Swift, base 8687124; 92711c1 also takes them)

Apply 0200 to 0215 in order with `git am -3` on PigTV-Swift main 8687124.

- 0200 to 0205: snapshot harness, dead-code sweep, iOS 26.5 minimum, two test fixes, failed result bundles kept. One full
  `changed` gate on 0205 is reliability run 2.
- 0211a: corrects a test that counted a button row 0202 removed (run 2's only failure). It goes between 0211 and 0212; run 3 is on it.
- 0206 to 0211: the gate reads either source layout, and the move's checks. One full gate on 0211 is reliability run 3.
- 0212 and 0213: the move itself, then its follow-ups. After 0211's gate passes, on 0213:
  - `python3 Tools/move-check.py <0211> <0212>` says mechanical (12 allowlisted).
  - One full `changed` gate, then `cloud`.
  - `sh Tools/build-check.sh <0211> <0213>`: expect only PigKit.framework added. Its bundle id stays `pigkit.PigKit`
    (a package cannot set one); the TestFlight upload validates it.
  - `sh Tools/snapshots.sh capture move`, then `compare base-1210 move base-1210b`: any difference is explained or fixed.
  - `python3 Tools/upgrade-check.py 5d1489e <0213>` (1.21.0 to the move; Apple TV, iPhone, iPad; four builds,
    one kept app each). Needs the gate lock.

- 0214 and 0215: the snapshot comparison no longer passes a screen its noise mask hides, and an iPad landscape set. The
  1.21.0 landscape baseline is still to be taken: 5d1489e with this SnapshotBaselineUITests.swift and snapshots.sh,
  `PIGTV_SNAPSHOT_DEVICES="ipad13 ipad11" PIGTV_SNAPSHOT_ONLY=SnapshotBaselineUITests/testEveryFixtureScreenInLandscapeOnIPad`,
  twice. The pictures lie on their side but are whole (probed 21 Dec; `app.screenshot()` cuts them off).

0200 to 0216 compile on GitHub for tvOS and iOS on main 92711c1 (22 Dec, compile/move-main-1).

`number.sh <clone> <main> <this folder>` applies the chain and numbers the app commits 780-783, then adds `784: app version 1.22.0`.
The gate runs on that exact commit.
