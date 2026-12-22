# Testing

The protocol for both repos: which tier proves what, who runs it, and the tools. Commands are in
[`../AGENTS.md`](../AGENTS.md); the Apple client's suites and fixtures are in its own `TESTING.md`.

## Tiers and who runs them

| Tier | What | Who | Required for |
|---|---|---|---|
| T1 Automated | `npm test`, `verify-build.sh`; Apple `Tools/test.sh fast` per commit, `push` before every push, iOS build | Claude | Every functional commit |
| T2 Real media, offline | ffmpeg fixture tests, relay rig, stream doctor and avsync harness on saved captures, AVPlayer over loopback | Claude | Any change to playback, recording or ingest |
| T3 End to end | Server against the fake provider; web app driven in the browser pane; the real Apple app in tvOS and iOS simulators against that server; before/after screenshots of every changed screen as evidence | Claude | Any change a user can see or touch, **once the test rig is live** |
| T4 Deployed, read-only | `/api/version`, health, logs, Status (sign-in from `~/.config/pigtv/status.env`, GET only); no provider connection | Claude | Diagnosing a live report |
| T5 Device and real feed | Physical Apple TV / iPad / iPhone; real provider over time; A/V sync, picture, how the remote feels; deploy | Mark | Anything labelled `needs-device-test` |

- **T3 is active once the Unraid test rig is live.** It needs the fake provider (built: [`FAKE-PROVIDER.md`](FAKE-PROVIDER.md))
  and the Unraid test containers. Until both exist, UI acceptance stays with Mark, and handoffs say which T3 checks could
  not run.
- **Machines:** Claude runs in WSL2 on Windows; the MacBook (below) is the test gate before every push. Heavy work (fake provider, staging server, full
  test runs, real-media tests) runs in CPU-capped containers on the Unraid server (≤ 3 cores, low priority, ≤ 6 GB,
  ≤ 20 GB under `appdata/pigtv-test`). Claude may create, rebuild and remove those test containers and read production
  status; anything that changes the production container or opens a real provider connection still needs Mark's yes.
- **Status words:** *Implemented* (code done) → *Locally verified* (T1–T3 pass, evidence linked) → *Verified* (Mark's T5
  report). Claude never writes *Verified*. An issue closes when its build reaches production or TestFlight (D-78).
- **Claude's default is to test, not to ask.** T1–T3 touch no real provider, so Claude runs them without asking,
  including driving the simulators (attach, screenshots, input).
- **Mark's checklist** in each handoff lists only T5 items: numbered steps, each with the expected result and what to
  report (app build, server build, device, channel, approximate time). Since D-78 the steps are a guide to what
  changed, not a gate: the issue is already closed, and Mark reopens it if he sees the fault in daily use.
- Every functional change has a test that **fails on the old code**; show it. An acceptance line in an issue names the
  tier that proves the fix.

## Where each job runs (D-77)

| Job | Where | When |
|---|---|---|
| Server tests the change needs (test impact map, D-82), speed budgets on, and `verify-build.sh` | MacBook | Before each push |
| Every server test file, which also rebuilds the map | MacBook | When `--changed` can't judge, at least every 40 commits, and before a `:release` tag |
| Server image build and its tests | GitHub | Every functional push; watched, a red run is fixed or reverted at once |
| Apple unit tests (tvOS, iPad, iPhone), interface tests and speed tests | MacBook | Before each push |
| Apple tests on GitHub | GitHub | After the push; a backstop, not blocking, not watched |
| TestFlight build | Xcode Cloud | One run per finished set (D-75) |
| Screenshots and device-like checks | Unraid rig | Unchanged (T3) |

**The test impact map** (D-82, `scripts/test-impact.js`): a full gate run records, for each test file, every repo file it
loaded or read (itself, the server it started, its children and workers; sandbox copies map back to `server/`), and
copies the map back as `.test-impact.json` (not in git); only a passing full gate of an exported commit makes a map
the selector trusts (a local `record` is for looking at). `bash scripts/mac-gate.sh --changed` diffs from the commit that
map was built at and runs the test files that read a changed file, plus any changed test file; docs and a
build-number-only `server/version.mts` need none. It fails open to every file: no map, a map over 40 commits old or off
this branch, package files, the workflows, the selector itself, or any changed file no test read (a new module too, until
the next full run maps it). `node scripts/test-impact.js select --files <paths>` shows a plan dry. What it can't see: what
a non-node tool reads beyond its arguments, and which lines of a file a test uses; GitHub's gate stays the full suite.

The MacBook (M1 Air, 8 cores, 8 GB, Xcode 27.2, Node 24, ffmpeg 9.0.2) is reached with `ssh mac`; if that fails, try
192.168.1.35, then 192.168.1.146, then ask Mark: never push ungated. The tree is rsynced to `mac:~/pigtv-build/`; git is
never run in the Mac's own checkouts. One simulator job at a time (8 GB), and build folders are cleaned after each run
(disk is tight). A one-command runner per repo and the iPad/iPhone tier come with the speed programme's batch 1 (D-79);
until then the same gates are run by hand. The WSL machine fails 4 ffmpeg tests for tool reasons, so it is not the gate.

## T5: device checks

For a device run, note the app build (Settings → Version), the server build (`/api/version`), the device and OS, and for
a fault the channel and roughly when; keep provider URLs and tokens out of anything shared. On-device diagnostics:
Settings → Diagnostics (tvOS, the Top Shelf), and Console on the Mac filtered to subsystem `au.markrogers.PigTV.TopShelf`.
Checks no simulator can settle carry the `needs-device-test` label only when Mark asks to keep them open (D-78); the
numbered steps are a guide to what changed, not a gate. Apple builds reach Mark's devices through TestFlight
(the Apple repo's `AGENTS.md` › How changes ship).

## Evidence

Small text evidence only, in `docs/evidence/YYYY-MM-DD-slug/`: before/after outputs, summaries, screenshots. Written once,
linked from an issue or commit. The repos are public: raw captures, media, full logs and anything naming provider
internals stay out of Git (local disk or the Unraid test share), referenced by path and SHA-256 in the folder's README.

## Tools

- **Stream doctor** (`scripts/stream-doctor.js`): capture, classify and bench a real channel. Reach for it first on any
  playback fault; how to use it is in [`architecture/playback.md`](architecture/playback.md) › Diagnosing playback.
  `capture` and `probecost` take the provider connection (Mark's yes).
- **Relay rig** (`scripts/relay-rig.js`): in-stream recovery, the standby and reconnects against real ffmpeg in a sandbox
  copy of the server (stall, flap and reconnect scenarios); paces a sample through `pace-pcr.js` from the A/V harness
  folder below.
- **Fake provider** (`scripts/fake-provider.js`): an Xtream look-alike with test-pattern streams, failure channels and a
  backup profile; **fake scores** (`scripts/fake-scores.js`, the rig's `PIGTV_RIG_SCORES=fake`) script one ESPN game
  for sport T3s such as a recording overrun. See [`FAKE-PROVIDER.md`](FAKE-PROVIDER.md).
- **Guide perf test** (`test/guide-perf.test.js`, a speed budget): pages the guide as the Apple client does on a production-shaped
  database (19,000 rows, 1,250 visible, 600,000 guide rows) and prints one `GUIDE-PERF {json}` line (ms and bytes per page, raw
  and gzip); the before/after instrument for #361.
- **Playback report** (`scripts/playback-report.js <saved log>`): first-picture time, client wait, stalls per hour and
  failures from a server log.
- **Fixtures:** `test/fixtures/` (the HE-AAC fixture's note is
  [`../test/fixtures/synthetic-heaac.README.md`](../test/fixtures/synthetic-heaac.README.md); the sport guide export is
  `sports-export.json`, Mark's 25 Sept titles plus later real rows).

### A/V sync harness

From [`evidence/2026-10-28-avsync-start-repro/`](evidence/2026-10-28-avsync-start-repro/README.md), where the scripts live:

A synthetic live feed through the production session's exact ffmpeg command, into a local AVPlayer set up like the
Apple app (`configuredTimeOffsetFromLive` 30 s). No server, provider or device is involved.

1. Make a feed: `ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=60000/1001 -f lavfi -i sine=... -c:v libx264
   -profile:v high -level 4.2 -g 120 -bf 3 -c:a aac -f mpegts -muxrate 7000000 src.ts` (240 s; keyframes every 2.002 s).
2. Build the harness: `swiftc -O -swift-version 5 avsync.swift -o avsync`. Serve `www/` on 127.0.0.1:8899 with
   `python3 -m http.server`.
3. Run: `BURST=<head start s> ./run.sh <name> <start byte> [encode]`. `pace.js` sends the feed from that byte at its mux
   rate after the head start; `session.sh` is the 0300 session command from the 28 Oct log; the player starts when
   segment 0 exists, as the server answers.

**The workflow replay**: `node scripts/workflow-replay.js --ref origin/main` runs 178 ordered steps on two versions of the
server at once (sign-in, sync, browsing, channels, backup links, plays, a recording watched and carried across a restart,
rules, the sport pages, and an upgrade: the new version opening the old one's data, made one migration older, with the copy it takes first read back) and compares every answer, table, file, video
stream, log line, ffmpeg command line and provider connection. Nothing leaves the machine: providers and sport feeds are
fakes, any other address is refused. Required for each area converted to TypeScript: 0 differences (about 9 minutes; `upgrade` needs all the jobs before it;
`--only channels,...` needs `signin,sync,browse` before it). A change meant to differ says where with `--ignore <regex>`,
quoted in its evidence with the count the run prints. Its rules are tested in `test/workflow-replay.test.js`; faults planted
one by one (an order, a stored status, a resume point one second off, a booking 5 s longer, a video or playlist that fails,
a write 150 ms after the answer, a shorter sign-in, no copy before a migration) were each caught (22 Dec 2026). A booking that
one side starts at one pass of the recorder and the other at the next (15 s later) shows as a different start: run `record` again.

**The web comparison**: `node scripts/web-compare.js --ref <commit>` opens two versions of `public/` in Chromium, on one real
server with fake providers, and does the same things in both: a way through each page at three window sizes, every kind of
control of every place pressed once, a channel and a recording really played, and a browser holding the old files
reloaded onto the new ones (and back). After each step it compares the markup, computed styles, picture, console, failed
files and requests (every one, with its whole body and how often it was sent). A step that fails counts as a difference, also when it
fails on both sides. Use it for a web change that must change nothing a person sees: 0 differences (about 30 minutes; `--only
"journey guide,press guide"` for one page, `--list` names them all). Its rules are tested in `test/web-compare.test.js`. The sync
interval in Settings can differ by the moment (#488): run that place again. It needs Playwright, which is not a dependency (`NODE_PATH`).

**The A/V sync meter** (#267): `node scripts/avsync-meter.js <file> [--corner x,y,w,h] [--events <file>] [--quiet]` reads
a file of the fake provider's `TEST A/V SYNC` channel (a flash and a 1760 Hz beep at each second of one clock, both long
every 10th second) and prints the sound-minus-picture offset of every flash-and-beep pair, a summary (median, min, max,
worst, drift, the first time it leaves ±80 ms for 5 s) and one `AVSYNC {json}` line; positive is sound late. The long
marks catch a whole-second slip; between two long marks a missing or extra mark makes that stretch `ambiguous`
(listed in `ambiguousIntervals`), and the `verdict` is `in step` only with none. `--events` takes `<seconds into the file> [label]` lines (switch times) and marks them.
It reads files only: it refuses a URL and never prints one. A file without sound (a `simctl io recordVideo`) gets
the flash times only. Measured (`test/avsync-meter.test.js`, ffmpeg 8.0 on WSL, 22 Nov): the generator's own file -1.3 ms;
through the session's own arguments -1.0 ms (fMP4 copy) and -1.3 ms (MPEG-TS, audio encoded); a file with the sound
moved 250 ms or 1.3 s reads back within 20 ms. On the relay rig, `RIG_OUTPUT=<folder outside the repo> node
scripts/relay-rig.js standby long sync` (both providers send the channel, A closes at 40 s, the standby on B is joined)
keeps the consumer's file as `consumer.ts`: -1 ms before the join, 10.7 ms on the first pair after the
`EXT-X-DISCONTINUITY`, then 0.7 ms (110 pairs, none unpaired but the first beep).

**Mark's device recording (T5),** on the test rig only, never a real channel:
1. Ask Claude to start the rig (`scripts/unraid-rig.sh up`: both fake providers and the staging server).
2. On the iPad, use the staging server (`http://<box>:3100`), never production.
3. Connect the iPad to the Mac by cable. QuickTime Player → File → New Movie Recording; beside the record button choose
   the iPad as camera and microphone. Start recording and note the clock time.
4. On the iPad play `UK| TEST A/V SYNC HD` (group TEST| DIAGNOSTICS) and leave it alone for 20 minutes.
5. Tell Claude when 20 minutes have passed: Claude breaks the channel on provider A (close, with the standby on), then
   stalls it, and notes each time.
6. Stop the recording at 25 minutes and save it. Copy the `.mov` to the Unraid test share
   (`appdata/pigtv-test/avsync/`), never into Git or a chat, and tell Claude its name. Claude runs the meter with the
   noted times as `--events` and posts the table of offset over time on #3.

### Sports replay

`replay.js` in [`evidence/2026-10-28-sports-replay/`](evidence/2026-10-28-sports-replay/RESULTS.md) runs the Sports build
offline on a read-only export of production guide rows:

**What this is:** the Sports build (`sportsEvents.buildEvents`) run offline, in throwaway copies of the server, on rows
exported read-only from production at 01:03 UTC on 28 Oct (`export.js`). The export covers 1,248 visible channels
(sibling backups excluded), 1 EPG mapping, 74,456 guide rows (26–30 Oct), the follow list, 128 stored ESPN fixtures and
10 stored rosters. No stream URL, credential or `provider_accounts` row was read or exported. No provider was contacted.
The export itself (1.1 MB) was kept out of the repo.

**How:** `git archive <ref> server package.json` into a scratch folder, then `node replay.js <copy> <from ISO>...`, run
in the copy's own `data/` (it fills a fresh SQLite there). The copies used were 0289 (`ed40bd1`), 0300 (`origin/main`,
deployed) and 0301 (local).

**What it shows and doesn't:** this is the server's output, before the Apple app or the web page draws it. Channel health,
logos and per-request time filtering are left out, and the ESPN fixtures are the ones stored at 00:44 UTC. This is not
device acceptance.

### Dual-provider capture

`dualcap.js` in [`evidence/2026-10-27-p0-batch/`](evidence/2026-10-27-p0-batch/) reads one channel from two providers at
once (no playback) and logs their pauses; run in the container as `node /tmp/dualcap.js 8 pos_90 660 60`. It takes two
provider connections: Mark's yes.

## Client contract checks

What the Apple client relies on, and how a change to it is tested, is in
[`CLIENT-CONTRACT.md`](CLIENT-CONTRACT.md) › 4. Testing client-visible changes. A new endpoint the client calls goes into
`test/helpers/apple-client-routes.js` and `api/openapi.yaml` (`test/openapi-contract.test.js`, [`api/README.md`](../api/README.md)).

## CI and the media toolchain

1. A push runs the build verifier, then the suite once on Node 24 (D-52) inside the candidate image, which holds the pinned
   ffmpeg pair; the image is published only if both pass. Performance reporting remains separate/non-blocking. A web-only
   push (the paths listed in `scripts/ci-test-plan.js`) skips 11 ffmpeg test files when the commit before it already has an
   image (D-50); anything else, and every release before it promotes, runs the full suite. Pull requests run the full suite
   in `test.yml`. The release tests run on Ubuntu 24.04 rather than moving `ubuntu-latest`.
2. The publish job builds **without pushing**, loads `pigtv:candidate`, verifies its actual binaries/capabilities and runs
   `npm test` inside that final runtime image as UID 99/GID 100. Only its data, transcode-cache and recordings paths are
   writable tmpfs mounts; `HOME=/tmp`, and the checked-out `.github` directory is read-only because it is excluded from
   the image. This validates test-user filesystem permissions as well as the final image. It does not start the server's
   main process as a separate smoke test; the container smoke checks binaries and capabilities.
3. Only after the candidate tests pass does the job tag and push **that same image**, with the existing metadata tags and
   build identity. It does not rebuild after validation. Container smoke also checks exact versions/capabilities.
4. Source archive hashes are checked by `build-media-tools.sh` whenever the source archive is consumed. A cache hit for
   the compiled tools skips compilation and does not independently validate source contents. The documented PGP
   signature was not verified. A compiler, dependency, loader or codec regression fails closed before publication.

For local acceptance, keep the system tools at the pinned release, then run:

```bash
node scripts/check-media-tools.js
npm test
bash scripts/verify-build.sh .
```

The software check works on any OS with the pinned tools; `--hardware` is for the Linux production recipe. `npm test` alone still permits
machines without ffmpeg to run non-media tests and skip media checks, so it is not sufficient to establish parity.
The npm fallback packages contain older ffmpeg and ffprobe builds; they are not the acceptance tools. The server's existing preference for the system pair remains unchanged; the image always supplies it.

On an isolated Ubuntu 24.04 amd64 test machine, without touching deployed PigTV:

```bash
sudo bash docker/install-media-deps.sh build
bash docker/build-media-tools.sh /tmp/pigtv-media
export PATH="/tmp/pigtv-media/bin:$PATH"
node scripts/check-media-tools.js --hardware
npm test
```

`MEDIA_BUILD_JOBS` limits compile concurrency; `MEDIA_DOWNLOAD_DIR` retains verified source archives. These are exported
shell build knobs, not server settings; the scripts do not load `.env`. Use a new or empty absolute install prefix; existing directories are rejected before compilation/cleanup. Release bumps require updating the pins, repeating
media/device acceptance and reviewing the image change. Do not replace them with a moving PPA or download URL.

## Running tests on a busy machine

- The suite's timing tests and speed budgets fail when the machine is busy with other work: rerun the failures alone.
  The MacBook gate runs with the budgets on; `PIGTV_SKIP_PERF=1` (GitHub's gate) is for a busy machine only.
- CI runs every test file at once on 2 vCPUs: keep timing margins ≥ 1 s, or poll.
- Wait for the condition, not for a length of time: `until`, `closedGate` (hold a fake's answer until the test lets go) in
  `test/helpers/wait.js`; `t.mock.timers` or an injected clock for our own timeouts. A test that needs its own copy of the
  server gets it from `test/helpers/sandbox.js`.
