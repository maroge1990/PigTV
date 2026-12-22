# One full run per TestFlight (Mark said yes, 23 Dec 2026)

Written as `later/0412-one-release-run.patch` on the split. Starts after 1.23.0, once Codex has reviewed it. Its test, `Tools/test_release_gate_test.sh`, tries each case below with stand-ins and must be refused. It replaces the old marker altogether.
Left to do on DESKTOP after the review: the wrapper and the push hook accept `release`.

## What happens now, for one commit
| Run | Devices | Minutes | Needed by |
|---|---|---|---|
| `mac-gate changed`, every suite | Apple TV, iPhone, iPad | 100 (measured) | our own rule; the push hook takes it |
| `mac-gate push` | Apple TV | about 50 (from the measured parts) | the upload wrapper, which takes only push or all |
| `test.sh all` in the Mac's clone | Apple TV, with the screenshot suites | about 70 (estimate) | testflight.sh's marker |
The second and third repeat Apple TV tests the first already ran. New in them: only the screenshot suites, about 18 minutes.

## What the safeguard protects against
1. Uploading a version nobody tested in full (a quick or partial run counting as a full one).
2. Uploading something other than what was tested: uncommitted edits, another commit, another copy of the code.
3. Uploading a commit that is not on main.
4. A pass written by hand. (Partly: a file can be edited; the rules on DESKTOP forbid it.)
It does not need two runs for any of these. It has two because the two scripts keep their records in different places.

## The change
- A new level, `release`: all of `changed` on all three devices, with no choosing and no reuse of earlier results, then the screenshot suites.
  About 120 minutes instead of 220: about 1 h 40 saved per TestFlight. (An earlier note said 2.5 h; that counted the push run as 100 minutes.)
- One record that both scripts read, written on the Mac only after a pass: the commit, and git's fingerprint of the files (the tree).
- Before testing, the Mac computes that fingerprint from the files it received and compares it with the commit's. Different: no run.
- Before uploading, testflight.sh compares the clone: clean, same commit, same fingerprint, same record. Different: refused. The same fingerprint means every file,
  byte for byte, is the tested one. This is stricter than now, where the export is trusted without a check.
- Unchanged: the commit must be on main, the build number new, no bypass, Codex's rules.

## What gets weaker, honestly
- A test that fails now and then has one chance to show itself instead of three on the Apple TV. Tonight's push run failed on one the first run had passed.
- The upload no longer rests on a run made in the clone itself; the fingerprint replaces that.

## Files that change once Mark says yes
Tools/test.sh, Tools/mac-gate.sh, Tools/testflight.sh; on DESKTOP the wrapper `pigtv-testflight` and the push hook (accept `release`). Codex
reviews it. Proof: with a stand-in build tool, each of 1-3 above is tried and must be refused.
