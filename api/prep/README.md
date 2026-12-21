# Restructure phase 0 prep (api/prep)

Tooling for testing with real data without publishing it (RESTRUCTURE-PLAN section 6.1). Both repos are public.

- `web-inventory.js` writes `client-inventory-web.json`: every request `public/` can make (method, path, queries, call sites).
  A heuristic scan; phase 1 cross-checks it with a request trace on the fake-provider rig.
- `gen-fixtures.js` turns PRIVATE captures (`<name>.json` + `<name>.meta.json`, GET only, kept outside every git
  checkout) into public fixtures. Only keys found in `test/golden/` (or `allowed-extra-keys.json`) survive; free text is
  synthetic with the same shape (length, trailing space, accents, emoji); ids are remapped consistently; times move onto
  1 Nov 2026; arrays are capped but keep every distinct shape.
- `check-fixtures.js <dir> [--captures <private dir>]` refuses a set that is not in `MANIFEST.json` with a matching hash,
  carries a URL, LAN IP, email, JWT, credential key or filesystem path, or (with `--captures`, local only) repeats any
  real capture string.
- Workflow: capture, `gen-fixtures.js --strict`, `check-fixtures.js --captures`, READ every file (Claude plus an
  independent reviewer), then commit. Never commit captures.
- Tests: `test/prep-fixtures.test.js`.

# api/prep: restructure Phase 0 inputs

Inputs for the PigTV restructure's contract work (RESTRUCTURE-PLAN rev 5.1, sections 3.1 and 6). Nothing here is used
by the server or the apps.

| File | What it is |
|---|---|
| `client-inventory-apple.json` | Every HTTP request the Apple app (PigTV-Swift) makes: method, path template, query, body, response type, auth, status branches, call sites |
| `capture.sh` | Read-only capture of real server responses, for contract fixtures. Its output is private and never committed |

## client-inventory-apple.json

One object per method + path template, sorted by path. Fields: `method`, `path`, `query`, `requestBody`,
`responseType`, `decoder`, `auth`, `timeoutSec`, `statusHandling`, `callSites` (`file:line function`), `feature`,
`legacy`, `notes`.

Extracted from PigTV-Swift at commit `e43964e` by reading the sources (no traffic was recorded):

1. Every client entry point, in `PigTV`, `Shared` and `PigTVTopShelf` (`*.swift`, test targets excluded):
   `grep -rnE '\b(request|response|decodedOffMain|send|requestURL)\(|URLRequest\(|URLSession|"/api/|api/'`
2. The named `APIClient` helpers (`guidePage`, `recordingPlayback`, `recordingThumbnails`, `warm`, `release`,
   `artworkData`, `recordingDownloadRequest`, `answersDirectly`, `playbackURL`, `moveSchedule`, ...) and their callers.
3. Media and downloads: `grep -rnE 'AVPlayerItem\(url|AVURLAsset|\.data\(for|\.bytes\(for|downloadTask\('`.
4. Multi-line calls and calls whose path is a variable, followed to their callers.
5. A script checked that every hit's `file:line` is in some entry's `callSites`; request and response fields come from
   the Swift type declarations. Routes found only in tests (`/api/remux`, `/api/library/channels`, `/api/proxy/image`,
   bare `/api/sports`) are left out.

Notes: paths are built as `<server>/api/<path>` by `APIClient.requestURL`. API calls send a Bearer header and
`X-PigTV-Client`, and never follow redirects; AVPlayer URLs carry the token as a query parameter. `generic` in
`statusHandling` is the shared handling in `APIClient.response` (401 re-checks `auth/me`, a second 401 signs out; 403;
429 waits on the body, `Retry-After` or 60 s; a 409 body becomes a viewer or recording conflict). The Top Shelf
extension makes no requests of its own: tvOS loads the logo URLs the app writes (`GET /api/logo/{key}`, no auth).
No legacy routes are still called; fallbacks for older servers are in `notes`. A few helpers have no live caller
(`detect-ads`, `DELETE recordings/{id}` via `mutate`, `saveRecordingPosition`) and say so in `notes`.

Line numbers drift as the Swift code changes; re-extract from the commit above when they matter.

## capture.sh

```sh
api/prep/capture.sh            # -> ~/private/pigtv-captures/<YYYY-MM-DD>/  (chmod 700, refuses a git checkout)
PIGTV_URL=http://host:3000 api/prep/capture.sh
```

- Signs in as the status account from `~/.config/pigtv/status.env` (`PIGTV_STATUS_USER`, `PIGTV_STATUS_PASS`); the
  password goes on stdin and the token stays in a mode-600 temp file. Neither is printed.
- After the sign-in it makes **GET requests only**, and saves each raw body with a `.meta.json` (method, path, status,
  content type, bytes, timestamp) plus `_summary.tsv`.
- It never calls `/api/recordings/:id/playback` or `/thumbnails` (both start ffmpeg work on the server), media or
  stream routes (`media.mp4`, `live/*`, `stream`, `download`, proxy, transcode), playback resolve or warm, sync, or
  any write.
- The status account follows nothing, so the Sport answers are mostly the empty shapes.

Captures stay on the machine that made them. Do not commit them: they hold the server's real channel and guide data.
