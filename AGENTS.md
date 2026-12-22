# PigTV server and web app: agent guide

A self-hosted IPTV server (Node 24, Express 5, SQLite, ffmpeg) with a web app (`public/`, no build step). The Apple client
is `../PigTV-Swift`. Work is tracked in [GitHub Issues](https://github.com/maroge1990/PigTV/issues) for both repos;
`docs/archive/` is frozen history, not instructions.

## Map of the docs

Repos (public): `github.com/maroge1990/PigTV` and `…/PigTV-Swift` (its own `AGENTS.md`); checkouts in WSL `~/code/PigTV{,-Swift}`, on the Mac `/Users/markrogers/Documents/GitHub/PigTV{,-Swift}` (never run git there; D-77).

| File | Holds |
|---|---|
| [`docs/areas/`](docs/areas/README.md) | **Read first: one page per area** (playback, recordings, guide and channels, providers, sport, web, platform): files, tests, what to read |
| [`ROADMAP.md`](ROADMAP.md) + [`docs/PARITY.md`](docs/PARITY.md) | **Source of truth for what's next:** state, order of work, parity plan, backlog; per-element parity (builds update it) |
| [`docs/PRODUCT.md`](docs/PRODUCT.md) | What PigTV does per feature, where, status; non-goals; known limitations |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) + [`docs/architecture/`](docs/architecture/) | How it works and what to know before touching each area (playback, recording, ingest, sports) |
| [`docs/CLIENT-CONTRACT.md`](docs/CLIENT-CONTRACT.md) | The API the Apple client relies on: read it before changing anything the client can see |
| [`docs/DESIGN.md`](docs/DESIGN.md) | UX principles, platform patterns, brand (PigBrand is the source) |
| [`docs/DECISIONS.md`](docs/DECISIONS.md) | Numbered decisions; added to, never rewritten |
| [`docs/TESTING.md`](docs/TESTING.md) | Test tiers T1–T5, who runs what, the tools, evidence rules |
| [`docs/OPERATIONS.md`](docs/OPERATIONS.md) | Deploy, rollback, PUID/PGID, health, backup, restore |
| `docs/evidence/`, `.env.example` | Small public-safe evidence (`YYYY-MM-DD-slug/`); every environment variable |

## Commands

```bash
export PATH="/opt/homebrew/opt/node@24/bin:$PATH"   # Node 24: the default node 26 can't build better-sqlite3 12
npm ci
npm test                          # every test file, in parallel (~70 s); the push gate runs on the MacBook (D-77)
node --test test/<name>.test.js   # one file; `node scripts/test-impact.js run --worktree`: the files your change needs (D-82)
bash scripts/verify-build.sh .    # what tests can't check: placement, things that must not come back, image, CI, doc sizes (web strings: test/web-static-strings.test.js)
npm run typecheck                 # tsc over server/**/*.mts (conventions: docs/architecture/typescript.md)
npm start                         # http://localhost:3000
```

Tests that need ffmpeg skip without one. `PIGTV_SKIP_PERF=1` skips speed budgets (GitHub's gate; the MacBook gate keeps them on).

## Session checklist

**Start:** `git status`; `git pull --rebase origin main`; read `ROADMAP.md`'s current state; `gh issue list --label P0`
and `--label P1` before picking work. Tools that cannot read issues (Codex, offline agents) get the issue text pasted in.

**End** (reported in every handover): docs touched (which); `ROADMAP.md` current state overwritten (yes/no); no new
handover or status files (yes/no); issues updated (which, with a comment each); commits waiting (`git log
origin/main..main`); and any issue Mark asked to keep open for a device check (T5): ask whether it is done. A change's story
goes in its commit message, not the docs.

## Keeping AI work cheap (the goal is Mark's, 23 Dec 2026; the numbers are Claude's, from 30 days measured)

Re-sending a long conversation is the main cost, not reading files. None of this shortens a gate, a review or a test.
- **Never sit through a wait.** The lead session starts any run over 5 minutes (gate, full tests, CI, Codex) in the background, with a log
  file and a "finished" marker file, then does the next piece that doesn't need the result, or ends its turn. It looks again
  when told, or within 45 minutes (the desktop app closes an idle session at about an hour): the marker, then only the failures.
- **A sub-agent never waits:** it ends with its diff and the command to run, and the lead runs it. A failure goes to a new
  sub-agent with the failing lines, not to one that has sat idle.
- **One job, one session.** Start fresh rather than wake a session idle for over an hour. At about 200k tokens, finish the step, write
  a hand-over in the thread or issue (goal, branch and commit, what is proven, what is left, traps) and carry on in a new session.
- **Routine work on Sonnet;** design, reviews and tricky debugging on Opus; no other Claude model, sub-agents included (Mark, 22 Dec). Codex reviews stay.
- **Read parts, not files:** the area page, `grep -n`, then those lines. Send long output to a file and read its failures.

## How changes ship

**Claude commits to `main` and pushes it once the batch has passed its reviews** (D-34). No feature branches.
1. Make each fix with its test and run the targeted tests. `bash scripts/mac-gate.sh --changed` (the test files the change
   needs, budgets on, `verify-build.sh`; every file when it can't judge, D-82) runs on the MacBook before the review round
   and every push (D-77); if it can't be reached, ask Mark, never push ungated.
2. A functional commit bumps `build` in `server/version.mts` (next: one more, `grep "const BUILD" server/version.mts`), its subject starting with the number (`0208: what changed`); docs-only and test-only commits have none.
   Each server release (a push that reaches production) bumps `package.json` `version` by semver: patch fixes, minor features, major a client break (CLIENT-CONTRACT; `verify-build.sh` warns).
3. Commits write `Refs #n`, **never** `Fixes`/`Closes` (that would close the issue on push, before it is in production).
4. **Push** once the MacBook gates and review rounds pass with no high finding left (D-34, D-35, D-77). GitHub CI runs
   the tests (Node 24 only, D-52; web-only pushes skip 11 ffmpeg test files, D-50)
   and builds `ghcr.io/maroge1990/pigtv` **only if the tests pass**: the only publish route, so watch it; if red, fix or `git revert` at once (`gh run view <id> --log-failed`). Docs-only pushes skip CI (D-38).
5. Tell Mark what is committed, the build number, and numbered device steps ([`docs/TESTING.md`](docs/TESTING.md)):
   a guide to what changed, not a gate (D-78). Production runs `:latest` by Mark's choice
   (D-58), so a green push reaches it at his next Force Update (during the restructure he installs an exact image instead: its plan, decision 9); `release.yml` still tags `:release` on his go-ahead (D-45, [`docs/OPERATIONS.md`](docs/OPERATIONS.md) › Deployment).

## Work in batches (D-35)

Open issues touching the same code and risk (one subsystem, one platform) go in one batch, which pays once for its
Codex round, push and CI build; a release bundles a few batches. Each fix stays its own commit with its own failing-before
test. Never batch unrelated areas to save time; a fix whose live effect must be proven alone ships where it can be told apart.

## Work tracking

- Issues in `maroge1990/PigTV` for both repos. Labels: `bug` · `feature` · `finding`; `P0` (broken for real use) · `P1`
  (next) · `P2` (soon) · `P3` (someday); `server` · `apple` · `web`; `needs-device-test`. Body (`.github/ISSUE_TEMPLATE/`):
  symptom · how to reproduce · evidence · cause (once known) · acceptance with its test tier; where it came from.
- **Claude closes an issue once its build is in production (Mark's Force Update) or on TestFlight, with T1–T3
  evidence**, in a comment naming the build and the numbered device steps (D-78). Mark reopens it if he sees the fault.
  Not fully built, or settled by a read-only check of Claude's: stays open. `needs-device-test` only if Mark asks.
- Anything that would help someone attack an exposed server (auth or redaction bypass) is a **private security
  advisory**, never a public issue, commit text or doc.
- Docs never list open work; they may link an issue. Size budgets warn, never fail (`verify-build.sh`, D-22, D-47).

## Rules

- **Capture before changing anything on the playback path** (`scripts/stream-doctor.js`,
  [`docs/architecture/playback.md`](docs/architecture/playback.md)). No ffmpeg-flag or timestamp patch ships on a
  hypothesis: 0085 did, and broke every even feed.
- Every functional change has a test that **fails on the old code** (prove it). Add a `verify-build.sh` check only for
  what a test can't say, and prove it by reintroducing the bug.
- **Test, don't ask:** T1–T3 touch no real provider, so run them. T3 (the Unraid rig's fake provider, browser pane,
  simulators, before/after screenshots) is required for user-visible changes; say which T3 checks could not run.
- A change a client can see goes into `api/openapi.yaml` (shapes) and `docs/CLIENT-CONTRACT.md` (meaning) in the same
  commit; a new Apple endpoint also goes into `test/helpers/apple-client-routes.js` (`test/openapi-contract.test.js`).
- Never return or log a provider URL, password or token (`redact()`, opaque handles, C-B error texts).
- Ask Mark before changing the production container or opening a real provider connection (a capture, a probe, a play);
  read-only production status (T4) is fine.
- **Questions to Mark: one at a time**, with options and a marked recommendation. The lead session may delegate to
  sub-agents and reviews every diff before committing.

## Reviews (Codex adversarial review)

Required before a batch is pushed (D-34) if it changes recording/DVR or its rules, the playback path, provider routing or admission,
caches or shared ownership/accounting, auth/redaction, or anything in `docs/CLIENT-CONTRACT.md`; fixes a review finding; or changes
over ~150 non-test lines (D-17). Docs- and test-only commits are exempt. **Claude launches it** in each repo touched (Bash in the
background, output to the scratchpad): `node ~/.claude/plugins/marketplaces/openai-codex/plugins/codex/scripts/codex-companion.mjs adversarial-review --wait --base <commit before the batch> "<focus: the batch, its issues>"`; it needs `codex login`, else give Mark the command. **One round per batch; a second
only if round one leaves a high** (D-38, D-19). Every fix made for a finding goes back to Codex for sign-off before the push (one
narrow check; Claude never signs off its own fix); a new high from that check goes to an independent Opus reviewer (never
the fixer) until it is resolved, and to Mark only if Opus can't resolve it (D-90). In a sport or web batch only
highs are fixed, mediums and lows go in the batch's issue; recording, playback, providers, sign-in and the client contract keep the
full rule. Fixed findings go in the batch's evidence README; a high or anything unfixed becomes a `finding` issue; each fix has a
failing-before test.

## Gotchas

- GitHub CI runs every test file at once on 2 vCPUs: keep timing margins ≥ 1 s, or poll.
- Query `epg_live`, never `epg_programs`; a row that has a `stable_id` must never fall back to its stored `pos_N`
  ([`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) › Channel identity, Guide and EPG).
- Ingest-time changes show after a sync (Settings → ⟳, "Sync now"); a redeploy skips sources synced in the last 24 h.
- `settings.get()` returns a deep-frozen object: copy before changing. Express 5: wildcards are `/{*splat}`;
  `res.sendFile` needs `dotfiles: 'allow'` under a dot-folder.
- Some tests copy only `server/` into a sandbox, without `package.json`: anything `getDb()` requires at open must be
  fail-safe (`version.mts` needs `package.json`).
- No local Docker: CI builds the image. The tree is LF. `verify-build.sh` uses the system `python3`. Never commit real
  values or secrets; environment variables are documented in `.env.example`.
