# PigTV architecture

How the server, the web app and the Apple client fit together, and what to know before touching each area. Areas with
more than about a hundred lines of detail have their own page:

| Area | Page |
|---|---|
| Playback: HLS sessions, the media toolchain, the web player, diagnosing playback, in-stream recovery | [`architecture/playback.md`](architecture/playback.md) |
| Recordings: states, segmented recordings, rules, artwork, ownership and cleanup | [`architecture/recording.md`](architecture/recording.md) |
| The shared ingest: one provider connection per stream | [`architecture/ingest.md`](architecture/ingest.md) |
| Sport: recognition, ESPN fixtures, the Live now dashboard | [`architecture/sports.md`](architecture/sports.md) |
| The API the Apple client relies on | [`CLIENT-CONTRACT.md`](CLIENT-CONTRACT.md) |
| The Apple client's own structure | [`PigTV-Swift/docs/ARCHITECTURE.md`](https://github.com/maroge1990/PigTV-Swift/blob/main/docs/ARCHITECTURE.md) |

Decisions behind the shape are numbered in [`DECISIONS.md`](DECISIONS.md); what the product does is in
[`PRODUCT.md`](PRODUCT.md).

## Components

- **Server** (Node 24, Express 5, SQLite via `better-sqlite3`, ffmpeg): M3U/Xtream + XMLTV sources, a primary provider and
  ordered backups with failover, the guide and library APIs, one playback path (resolve → HLS session), recordings (DVR
  with Comskip ad detection), channel numbers, channel health, EPG matching, sport events, a logo cache, device pairing.
- **Web app** (`public/`, no build step): Sport, Guide, Recordings, the player, and Settings (Status, Providers,
  Channels, Playback, Recording, Sports, System). It talks to the same API as the Apple client. A big page, component or
  stylesheet is a main file plus parts the page loads straight after it: `components/VideoPlayer.js` + `components/player/`,
  `ChannelList.js` + `components/channels/`, `EpgGuide.js` + `components/guide/`, `pages/RecordingsPage.js` +
  `pages/recordings/`, `SportView.js` and `SportsPage.js` + `pages/sport/`, `Settings.js` + `pages/settings/`, `main.css` +
  the sheets after it. Each Settings panel is a class of its own, made by `Settings.js`; every request is a named call in
  `api.js`. A new part is linked in `index.html` with its own `?v=`, and listed in `App.FILES` (`app.js`: if one did
  not arrive, the app names it and offers Reload) and in `test/helpers/webSource.js`,
  which the tests read whole pages through (`test/web-parts.test.js` holds the two together).
- **Apple client** (tvOS first, iPad, iPhone; [PigTV-Swift](https://github.com/maroge1990/PigTV-Swift)): SwiftUI with a
  UIKit guide grid, AVFoundation playback and a Top Shelf extension. Everything it may rely on is in
  [`CLIENT-CONTRACT.md`](CLIENT-CONTRACT.md); `/api/info` flags gate each contract.

How they talk: clients sign in (web login or paired device, bearer tokens), read the library and guide
(`/api/library/*`, paged, with `library_rev`), and play by asking the server to resolve a channel; media is served only
through the server (opaque handles, never a provider URL). The server alone talks to providers, ESPN and the recordings
share.

Module boundaries (`test/module-boundaries.test.js`): the playback core (streamCoordinator, ingest, providerRouting,
transcodeSession, playbackStrategy, feedLag) loads no Sport module, recording rule or router, and services
never require a router. Sport may reach the core through the recording engine, never in a cycle with it.

## Storage and background jobs

- **SQLite** (`data/`): sources, settings and users (since 0135), the playlist and guide (`playlist_items`, `epg_programs`
  behind the `epg_live` view), identities, favourites, numbers, channel health, channel profiles, recordings and rules,
  sport follows and fixtures, feed lag, the cleanup journal. The data folder is the bind mount
  (`/app/data`); back it up before a risky deploy ([`OPERATIONS.md`](OPERATIONS.md)).
- **Transcode tmpfs** (2 GB, `/app/transcode-cache`): live HLS sessions. **Recordings**: the share mounted at
  `/app/recordings`, plus `data/recordings-work/` for segmented recordings in progress.
- **Where each root comes from:** every data, work, cache and secret folder under `data/` (and `public/`) is a constant in
  `server/appRoot.mts`, never a module's own `__dirname` steps, so a module can move folder without moving its data
  (`test/app-root.test.js`). The transcode cache is still `transcode-cache/` under the working directory (`/app` in the image).
- **Background jobs**: source sync (playlist and guide at 04:30 local and every `epgRefreshInterval` hours from it, a failed
  or held feed retried after 15 min, 1 h and 3 h, and on "Sync now"; #11), a guide-reach check (hourly), provider account checks (startup,
  every 6 h, after a sync), recording scheduler and rules (every 15 min and after each EPG sync), recordings folder health
  (startup and every 15 min), sport events rebuild (worker thread, every 5-minute bucket and after sync/follow changes),
  ESPN fixtures (every 30 min and after a sync), nightly database backup, the idle and stall sweeps of live sessions.
- **Database backups** (`services/dbBackup.mts`, #43): `data/backups/content-<stamp>-<reason>.db.gz` (pre-migration copies
  stay plain `.db`; a snapshot is written once, fsynced with its folder before pruning, never rewritten); the newest 3 pre-migration + 7 daily + 4 weekly kept (regular files only); the
  nightly copy waits while a viewer's play or a recording is active, at most 6 h after it fell due (newest backup + 1 day,
  so a restart keeps the deadline). `status()` (memory only) feeds Status's `backupState`.

## The playback path

**Every client, every live channel: `POST /api/playback/resolve` → an HLS session** (0102–0103). The server probes
the channel once (ffprobe, cached 5 min in memory per URL + caps; since 0114 also kept in SQLite as a **channel profile** for 7 days, so a
repeat play skips ffprobe - see below), then returns either `direct` (a source that is already browser-ready,
through `/api/proxy/stream?h=<opaque handle>` since 0119, never the provider URL) or `transcode`: an HLS session that **copies** whatever the client can decode and re-encodes only what
it cannot. There is no remux, no legacy pipe and no browser-side strategy any more; `/api/remux` answers the JSON 404.

The full detail, and the lessons from each fault, are in [`architecture/playback.md`](architecture/playback.md).

## Ownership, admission and accounting

**Provider slot** (`streamCoordinator.mts`)
- The provider allows **one stream** (`maxProviderStreams`, 1; a recording holds its own slot). To admit a viewer, streams are freed
  in this order: anything idle ≥60 s (`viewerIdleTimeoutSec`), silently → the caller's own earlier stream, silently → another
  owner's live stream, only after a **409** `{conflict:{type:"viewer-in-progress",…}}` that `force:true` overrides (same shape as
  `recording-in-progress`). Owners are `device:<id>` or `user:<id>`. A device watches one thing: its new play ends its earlier
  session on that provider even when a connection is free or the play joins the ingest that session reads (FR-11, 0286); a
  `user:` owner (a browser login, maybe in several tabs) keeps it while there is room. (The `soft` mode for the movie/series page's
  `POST /api/transcode/session` went with that route in 0122.)
- What it counts: transcode sessions, its own leases, the shared ingests (through `ingest.mts`'s functions) and the running
  recordings. Those come from **one source**, `recordingEngine.listActive`, registered with `setRecordingsSource` when the engine
  loads; no caller hands them in (C-2). If that read throws (a database error) the decision throws too, never counting none: the
  play route fails the request, a relay leg or standby start is not made on that attempt, and the recording tick retries.
- Idle sweep: live sessions after **5 min** (`PIGTV_LIVE_IDLE_TIMEOUT_SEC`), seekable ones after 30 min. That's deliberately not
  ~2 min: the 60 s rule already reclaims on demand.
- **Takeover vs failure** (0094): a displaced client sees only a 404. `admitViewer` leaves an owner-only record (~15 min, in memory),
  read with `GET /api/playback/:id/terminal-status` → `taken-over` | `none`. **Only `admitViewer` writes one**; a DELETE, the idle
  sweep, the stall watchdog and a recording reclaiming a stale stream write nothing, so ordinary recovery keeps working.

Since the shared ingest, the coordinator counts **one connection per ingest**: see
[`architecture/ingest.md`](architecture/ingest.md) › Admission. Starts that wait re-check ownership:

- Starts that await (ingest, settings, feeds, failover) re-check ownership after each await and release late feeds
  (0231, 0232, 0244); cancel, delete (0252) and shutdown all retire an immediate failover's owner. A forced takeover stops
  every reader of a shared connection (0233).

The connection rule (one provider connection carries exactly one stream; a recording's connection is not used for anything
else, except watching what is being recorded) is decision D-28 in [`DECISIONS.md`](DECISIONS.md).

## Channel identity

**Channel identity** (0096–0098). `item_id` is `pos_N`, the M3U line, and **the provider moves it**. `stable_id`
(`stableIds.mts`) is the provider stream id from the URL (`s441360`), otherwise a hash of the credential-stripped URL. Favourites,
scheduled recordings and history key on it; 845 channels are listed twice, sharing one identity. **The trap:** a row that *has*
an identity must never fall back to its stored `pos_N`. Joins use
`(x.stable_id IS NOT NULL AND p.stable_id = x.stable_id) OR (x.stable_id IS NULL AND p.item_id = x.item_id)` plus a `GROUP BY` on
the identity. Only *pending* schedules were backfilled. The provider's stream id and URL live in the row's `data` JSON, not
`stream_url`. Playback and recording share one id strip (`channelIds.bareChannelId`) and one channel → address resolve
(`providerRouting.streamUrlFor`; recording passes the schedule's identity and may build an Xtream id the list no longer holds).

**Hidden channels** (0347, #10). Every reader filters on `playlist_items.is_hidden`, which sits on the row and so on the
position. `hiddenChannels.mts` keeps the truth in `hidden_channels` (source, group, identity; a second copy of a channel in
the same group is told apart by its order), refreshed by every hide/show route (`capture`) and re-applied to wherever the
channels sit after each playlist sync (`after`, about 0.1 s on production's 19,000 rows). A source synced for the first time
on 0347 is captured before its rows move. A group added by the provider after a source's first sync arrives hidden and is
listed in `new_channel_groups` (`GET /api/channels/new-groups`, `POST …/new-groups/dismiss`; showing the group also takes it
off), unless one of its channels was shown before (a renamed group).
A settings page can be older than the list, so it names a channel by what lasts (#656): Manage content by group, `key` (the
record's own, from the catalogue) and name (headings that share an address have keys only their order tells apart), Channel numbers and EPG matching by `stableId` (`listedChannel.mts`). One no longer listed is
a 409 `channel-list-changed`, nothing is written, and the page reads the list again and keeps the other edits.

## Channel numbers

**Channel numbers** (0117, `channelNumbers.mts`, contract C-A). Table `channel_numbers`, keyed on the favourites' identity
(`source_id` + `COALESCE(stable_id, item_id)`), `number` unique server-wide. Assigned after a playlist sync, after every
hide/show, and lazily by the first `/api/library` request when the table is empty; a channel no longer visible keeps its
number 30 days. **Numbers are labels only (0139, Mark's test 1.4):** `/library/guide` and `/channels` keep the provider's
order, which groups channels under the provider's placeholder channels; dead code for number ordering was removed in 0164.
Admin: `GET /api/lineup`, `PUT /api/lineup/numbers` (a reserved number yields to the admin; a visible holder is a 400).
The `channelNumbers` flag is always sent (its off switch went in 0204).

## Guide and EPG

**Guide and library.**
- Query **`epg_live`**, never `epg_programs`. A sync loads generation active+1, flips it in one statement, then deletes the old
  one in slices; a failed feed leaves the guide untouched.
- **Search** (#57, C-Y, `programmeSearch.mts`, `librarySearch.mts`): an FTS5 table `epg_search` (rowid = programme id) over the
  active generations' programmes not yet ended, rebuilt whole in the background at each guide swap (written as
  `epg_search_next` in slices, then renamed in), and on the first search when meta `epg_search_sig` (each source's active
  generation and newest id) no longer matches. Hits are joined back to `epg_live`, so a stale row never shows.
- **What the search index holds** (#634): the programmes of the guide channels that shown channels have (meta `epg_search_ids`),
  folded by `textFold.mts`. A channel shown later has its programmes added by the next search, without a rebuild.
- **An unchanged feed is not rewritten** (#237, `feedCheck.mts`): the playlist (M3U) and guide are downloaded to a temp file
  and fingerprinted first (the host's ETag / Last-Modified, asked back as a conditional request, and a SHA-256), stored in
  `meta` `feed:<id>:<kind>` after a good write. The scheduled and start-up syncs skip a feed that matches, with one log line;
  **Sync now** and **Sync all** always write. A global sync relinks backups once, after the last source.
- **A backup or an Xtream primary is fingerprinted by its result** (#273): the rows about to be written, hashed after the
  download (an unchanged playlist must not hide channels the provider's own list adds), kinds `backup` and `playlist`; bump
  `RESULT_FINGERPRINT_VERSION` when the way rows are derived changes. **A relink is a debt:** `meta` `relink_owed` is set
  around every channel write and cleared only by a relink that ran to the end, so a failed or interrupted one is retried by
  the next sync even when nothing changed. Its sequence never resets: do not delete the row.
- **A provider's channel list is saved by what changed** (#635, `channelRows.mts`): `backup_channels` and `provider_raw_channels` are
  compared and written 2,000 rows at a time, so between slices a reader can find old and new rows side by side.
- **A sync asked for while the source is syncing** runs once more after it when that one misses something of it (#633, `missedBy`):
  settings edited since it read them, a smaller list accepted, a full read during a scheduled one. Otherwise it adds nothing.
- **A shrunken answer is held** (0348, #42): a playlist with fewer than 70% of the last good sync's lines (kept in `meta`
  `playlist_lines:<id>`; the whole M3U is parsed before any row is written), or a guide with under half the programmes or
  reaching under half as far ahead, is not applied. The sync row says `held` with the counts (Status, Providers); the next
  sync at the usual size applies, or **Accept the smaller list…** (`POST /api/sources/:id/sync {acceptSmaller: true}`).
- Queries bound `start_time > from − 24 h`.
- **The guide's order is kept in memory** (0888, #361, `guideIndex.mts`): id, sort key, name and category of every visible
  channel in guide order, built on the first page of a guide version (`currentGuideVersion()`) and database handle; `total`
  and each page's ids come from it, then only the page's rows are read. `/channels` pages from it too, except a search
  (#481: the web asks for every page of that list at once). Keyed also by the **lineup revision** (0894,
  `libraryRev.bumpLineupRev`, in memory): every committed write to playlist rows, categories' visibility or sibling links
  moves it (each sync batch, purge, hidden-channel pass, promotion, link write; every `library_rev` bump), so a sync that
  yields between batches, or fails after some, never leaves the index behind. Backstop: a page row no longer there,
  visible, in the category or at the index's sort key drops the index and that page answers by SQL. A rebuild costs
  ~18 ms on the 19,000-row perf fixture.
- **Measured quality is kept in memory** (0889, `channelMeasurements.all()`): read again only after a write through the module
  (`record`, `forgetPlay`), any write on the server's connection (`total_changes()`) or another process's commit
  (`data_version`: the audit import script), or on a new database handle.
- `/api/library/*` fill a missing logo from the EPG (by tvg-id, then by name).
- **A guide running out** (0350, #11): a live guide reaching less than 36 h ahead (the furthest twentieth of
  its channels aside, so a few listing months ahead hide nothing, #629: `guideReach.mts`) is on Status's Needs
  attention and sends the `guide-stale` webhook once per episode. At start-up a source is synced when any of its feeds
  failed, was held or was cut off, or its oldest success is older than the admin's interval.
- **A new guide with much less to come is held** (#42, #629, `guideReach.muchLess`): under 70% of the hours still ahead on all
  channels together (three days each at most), or under half as many programmes; not once the one on screen has under 6 h left.
- **What a guide gets wrong stays small** (#630, `guideEntries.mts`): an entry with no channel or a start that cannot be read is
  left out and counted in the log; a programme without an end takes the channel's next start (within 12 h, else it is left out);
  a file without its closing tag is held when the guide on screen had one and came from the same address (`meta` `guide_closed:<id>`),
  unless it has as many channels listing as far ahead, until that guide runs out (`lessThan`). A guide in which no programme can be read is an error, not an empty guide.
- **Ingest-time changes only show after a sync:** a redeploy skips any source synced in the last 24 h (`syncIfStale`), so use
  Settings → Sources → the source's refresh button (⟳, "Refresh Data"), which these docs call **Sync now**.
- Favourites store the bare channel id (`channelIds.js`); `GET /api/favorites` re-presents the composite form (the web no
  longer reads it since 0121).
- Channel numbers are edited in Settings → Channel numbers (0123), which saves only changed rows and shows the server's error.

**EPG categories** (0147): `epg_programs.categories` = the programme's XMLTV `<category>` values as a JSON array (trimmed,
de-duplicated, ≤12; NULL if none), filled by `syncEpgFromUrl` (EPG sources and Xtream `xmltv.php` alike). An older database
gains the column and its `epg_live` view is **dropped and recreated** (a view keeps its column list). Only data synced since
0147 has categories: **Sync now** after deploying. `GET /api/sports/categories` (admin, top 200, cached per EPG generation) =
the Status page's "Guide categories" panel (loaded once per visit, not on the 5 s refresh).

**EPG matching** (0134, `epgMapping.mts`, table `epg_mappings`, Settings → EPG matching): an admin's tvg-id per identity,
applied **at query time** over `playlist_items.tvg_id` (guide programmes, now/next, logo fallback), because every sync
rewrites that column. `GET /api/epg/unmatched` = visible channels with no programmes in the next 24 h + 5 name-scored
candidates that do have programmes. **R10 (0222):** a candidate whose id's country suffix (`.au`, `.uk`, …) matches the
channel's country (name prefix, else its own id, else its category) scores +0.15, another country −0.15. **Auto-map**
(`GET/POST /api/epg/auto-map`, `DELETE /api/epg/auto-map/:batch`) maps every unmapped channel whose best candidate is
≥ 0.90 and 0.05 ahead of the next, as one undoable batch (`epg_mappings.batch`); a hand mapping is never touched, and one
changed by hand later leaves the batch.

**Event-slot names** (R9, 0221, `eventChannels.mts`, pure): a slot whose guide shows nothing real at the time (only
placeholders, or no guide id) gets a guide row from its **name**, in the four forms the providers use (`NEXT | TITLE | Sun 04
Oct 01:50 EDT (US) | …`, `TITLE @ Sep 30 7:30 PM :Sportsnet+ 12`, `CA (TSN+ 019) | TITLE (2026-10-01 21:00:00)`,
`… start:… stop:…`). A named zone is used as given; an unnamed one is North American Eastern (America/Toronto, DST worked
out per date). 3 h unless the name gives an end. Names with a time but no date are left alone. Sport lists them like any
event.

## Logo cache

**Logo cache** (0112, fixed 0141): `/api/logo/<key>`, key = hash of the cache version + URL. Downscaled through `format=rgba`
to an RGBA PNG only when wider than 320 px (a palette PNG with transparency otherwise came out opaque: ABC, 7mate, 7two);
SVG, small and unconvertible logos are kept as fetched. Bumping `LOGO_CACHE_VERSION` (`logoCache.mts`) changes every path and
drops the stored files once (`meta.logo_cache_version`) - needed because the Apple client caches artwork on disk by URL forever.
**Sizes (0154, Top Shelf):** the fetched original is kept beside the resized copy (`data/logos/<key>.orig`; `logo_cache.original_type`,
`original_bytes`); `?size=full` serves it, `?size=640` a ≤640 px copy made once from it (`<key>.640`, same rgba conversion), no size
the ≤320 px copy as before, any other size 400. Same allow-list, max-age and version drop; each size has its own ETag. A logo stored
before 0154 is fetched again on its first `size=full`/`640` request.
**On a light page (#673):** team logos are registered as ESPN's dark-background version (`500-dark`); `?on=light` serves its
`500` twin (`logoCache.lightLogoUrl`), registered under its own key on the first such request. The web asks for it in the light theme for a
badge on the page's own background (`SportView.pageBadge`, `Theme.pageLogo`), never on a card, a pop-up or the player (dark in both themes).

Logo downloads have one deadline to the last byte (0249).

**Key memory** (`logoCache.mts`): URL → key for up to 60,000 committed rows (~16 MB), so a page that registers logos and
programme artwork it has seen runs no statement. A full memory drops its oldest tenth (0890; it was cleared whole); a
dropped URL is looked up on its next page (a read), and only keys the table lacks are written, one transaction per page.
It starts empty for a new database handle; nothing deletes `logo_cache` rows.

**Cold logos** (0891, `routes/logo.mts`): one upstream fetch per key at a time (every request for it waits on that one), at
most 6 at once with up to 96 queued (0894; beyond that 503, nothing remembered); a queued fetch waits at most 8 s for a
slot (then 503) and is dropped if every request for it went away, and a key whose fetch failed answers 502 for
5 minutes without a new fetch (at most 5,000 keys remembered, oldest dropped). Keyed by the logo key; no URL is logged.
A stored file is replaced by writing a temporary file beside it and renaming it over (0895), so an answer streaming the old
one ends whole. Answers (0892) carry `Content-Length` (0894: the open file's fstat, streamed from that descriptor) and `public, max-age=2592000` with the ETag; not `immutable`, as the key names the URL,
not the bytes.

## Log lines and provider addresses

The container log names a provider by its name, never by its address (#307). `redact()` (`server/redact.mts`) masks a login
wherever an address is printed or returned; `stripUrls(text, known)` goes further for a log line: every URL, every bare IPv4
address and the host (with port) of each `known` address are replaced (#315). ffmpeg's command line, its stderr lines and the
tails a stalled or timed-out session prints, the proxy's lines (it knows no provider, so they name no address at all), a failed
sync's log line and stored error, and error texts that can quote an address all go through it.

**Crashes** (#44, `services/crashLog.mts`): `index.mts` installs the `uncaughtException`/`unhandledRejection` handlers first.
Each writes one record to `data/crashes.jsonl` (sync, capped at 50, message and frames through `stripUrls()` and
`secretMask.js` (best effort; message cut at 300), counts of
active plays and recordings only), logs one line and exits 1; the container restarts it. A corrupt or missing file reads
as its valid lines. Status carries `crashes` (`last24h`, `lastAt`, `lastName`, `lastKind`; never the message).

**Server errors** (`services/serverErrors.mts`): the Express error handler logs one line of allow-listed fields (name,
type, status, code, route pattern), never the error itself: a JSON body that did not parse rides on it.

## Status page and channel health

**Status page** (0124): the admin page Settings › Status = `GET /api/status` (admin): live sessions with channel names, active
and next 5 recordings, the last 50 plays (first-picture time, cold/warm/profile, failure text; in memory, `playbackEvents.mts`),
sync per source, free disk (transcode tmpfs, recordings), build. Never a URL: fields are whitelisted and the document is
scrubbed. Look here before `docker logs`. Since 0288 it opens on providers, what is playing and recording, the last 7 days
(problems only when there are some) and a "Needs attention" box (a failed sync, recordings stuck in appdata); everything else
(recent plays, stream internals, interruptions, feed lag, server load, fixtures, sync, catch-up, disk, graphics hardware,
guide categories) is behind "Show details", remembered per browser (`pigtv.statusDetails`); with it closed the page asks for
`?details=0`, which skips building those parts (0370; the catch-up summary is also cached until a sync, 0369). Since 0364
sessions and plays name their device or login (`ownerName`; a device's app build from `X-PigTV-Client`, 0363). Since 0133 it also lists the **least reliable channels** (7 days; since 0142 also
channels that only stall, ranked by failed starts + stalls per hour watched, hours floored at 30 min; stalls and minutes shown).

**Channel health** (0133, C-G, `channelHealth.mts`, table `channel_health`): one row per start attempt per identity, kept 30 days
(pruned daily). A failed resolve is a failed start (a 409 is not an attempt); a client `media-error`/`start-timeout` before
that owner's `play-start` turns its last resolve into a failed start (`player`); `play-start` gives the first-picture time.
Client events carry no session id, so the mapping is owner → last resolve (as 0124). Since 0142 `play-end` stores
`watched_sec`/`stalls` on that attempt (once, within 24 h). `health` on guide/channels rows: flaky = ≥2 failed starts or >30% of
≥3 in 7 days, or ≥3 stalls per hour over ≥20 min watched. `library_rev` moves only when a channel's class changes.

**Limits**
- Stalls per hour depend on clients sending `play-end`; a play whose end is never reported adds nothing, so stalls are
  under-counted rather than over-counted.
- The Status page's last 50 plays and the terminal-status records are in memory: a restart empties them.

## Auth, limits and routes

- Stateless bearer tokens (web login + paired devices); no sessions or cookies. Media routes (`/api/proxy`, `/api/transcode`, recordings' media) always need a token (0196; `requireStreamAuth` is gone).
  Stream URLs carry `?token=`.
- Limits: JSON body 2 MB; failed logins 10 per 15 min per (socket, username); pairing 60 starts / 1 500 polls per 10 min.
- HLS file names are allow-listed (`seg\d{4,}.(ts|m4s)`, `init.mp4`). fMP4 segments are served as `video/MP2T` on purpose
  (revisit with a device).
- Unknown `/api/*` → `404 {"error":"No such API endpoint"}`. **A new endpoint goes into `api/openapi.yaml`; an Apple-client one also
  into `test/helpers/apple-client-routes.js`.**
- Sources, settings and users live in SQLite since 0135 (`app_sources`, `app_users`, `app_settings`, `meta.next_id`; objects
  kept as JSON). A `db.json` is no longer imported: beside a database it was moved into it is ignored and logged, else
  the start is refused. **Oldest database (D-57):** `services/dbMinimum.mts` reads meta `schema_build` (written at every open
  since 0213) first thing in `index.mts` and in `getDb()`, before the pre-migration copy, and refuses one below 0476, data
  with no build, or an unmoved `db.json`, leaving the folder untouched. `settings.get()` returns one deep-frozen object, rebuilt only after a write: copy
  it before adding to it. A failed write is one rolled-back transaction and a plain "could not save its data" error.
- Auth is `jsonwebtoken` + `bcryptjs` directly (0136; passport removed): `requireAuth` (bearer, 401 "Unauthorized"),
  `streamAuth` (bearer or `?token=`), role always from the user store, revoked devices refused;
  a password change refuses every earlier token of that user (`sessionEpoch`, 1137) and revokes their devices.
- Express 5 (0137): wildcards are `/{*splat}`; `req.body` is forced to `{}` when absent; query parser `extended`;
  `res.sendFile` needs `dotfiles: 'allow'` for anything under a dot-folder.

## Providers, backups and failover

**Providers, backup links and failover** (0168–0181, 0198; `providerAccounts.js`, `channelLinks.mts`, `providerRouting.mts`,
`streamCoordinator.mts`; the original design and its decisions D1–D9 are in `docs/archive/MULTI-PROVIDER-BRIEF-2026-09-30.md`)
- A provider is a source with `role` `primary` (exactly one with streams) or `backup` (ordered by `priority`), shown as
  cards in Settings → Providers. Account info (`player_api.php`: expiry, connection limit) is read at startup, every 6 h,
  after a sync and on "Check now"; **a failed read keeps the last good values** and never makes a provider look expired;
  an end date that passes while the account cannot be read is not held against it (#632). A changed address or login drops the old account's. A read or sync under way then
  writes nothing of it: the account is read again.
  Effective limit = the card's override, else the account's `max_connections`, else 1. Providers that are the same account
  (same origin + login, `accountKey.js`) share one pool at the lowest limit (0181).
- **Backups never write `playlist_items` or `categories`**, so the library, guide, numbers, sport and favourites can't see
  them. They sync into `backup_channels` (plus `provider_raw_channels`, 0178), and the linker maps each listed primary
  channel to up to 3 ranked backup streams in `channel_links`: raw-name/raw-epg, exact tvg-id, the Fox 50x number,
  same-region name, and the primary's own "(Backup)" **siblings**; quality pairs with quality and event/PPV slots are never
  linked. A relink keeps `approved`/`rejected`/`manual` rows. **Only `auto`, `approved` and `manual` links are used.** The
  linker reads `LISTED_SQL` (it must see linked siblings); the guide reads `VISIBLE_SQL`, which hides them (0204/0205).
- **Resolve** walks candidates: the primary (unless down, expired or this channel is quarantined there), its sibling, one
  same-provider **copy** (#332), then each backup in order. A copy is another live listing of the channel on the same
  source with a different identity and the same normalised name (`channelCopies.copyName`: small capitals and
  superscripts folded, lower case, "(backup)" and quality words such as FHD, UHD, 4K, HDR, 1080p50 removed, punctuation
  gone); not when both have a guide id (the admin's mapping, else the row's own) and they differ (a regional variant),
  and a shared guide id alone never makes one; hidden ones too (`channelCopies.copiesOf`, rebuilt
  when the library changes); the first in playlist order that is not held back, on a sibling's terms (no profile is keyed
  by channel, so measured quality cannot order them yet). Admission is per provider (free, idle reclaim, own replacement); with none admitted the 409 is the
  first candidate's. A start that fails for a provider reason goes to the next candidate; anything else is returned. The
  0143 refusal retries (1.5 s + 3 s) apply only to the last candidate, earlier ones get one after 1 s; the whole resolve
  stays under 30 s and no candidate starts with less than 8 s left. **Breaker:** provider-reason failures on ≥2 channels in
  5 min → down; half-open after 3 min (doubling to 15). **Quarantine:** 10 min per provider + channel, also set when a
  session ends unrequested, so a player's single re-resolve lands elsewhere. Connections are **leased before the probe**
  (0198), so two starts can't double-book one.
- **Recordings** take the first candidate with a free connection (else the prompt flow on the first). A capture that dies
  or stalls for 30 s continues in the same recording, in a new epoch on the next free provider, or on the same one when it is the only one
  ([`architecture/recording.md`](architecture/recording.md) › Segmented recordings).

- A sibling-link decision that changes what is listed bumps the guide version (0250).
- **Disabling the main provider hides its channels** (D-88): `PROVIDER_ON_SQL` in `VISIBLE_SQL`. Numbers, links, favourites
  and hidden choices ignore the switch, so enabling brings all of it back at once, and what is booked keeps its backups.
- **Making a backup the primary keeps the lineup** (#15, 0372–0378, `providerPromotion.mts`). The lineup is keyed on the
  primary's identities, so the links carry it: per shown channel the best usable link to a channel in the backup's own
  playlist (`backup_channels.listed`: not the extra channels an M3U backup takes from the provider's whole list) gives
  its key as a primary channel (`s<stream id>`, else the hash). `GET /api/sources/:id/promotion-preview` is the dry run
  the web shows before the order changes. **The channels come in first, then the switch:** `PUT /order` only notes the wish
  (`provider_switch`; roles as they were, so an older version finds nothing to act on), and the primary keeps its channels,
  guide, links and recordings. The backup's next sync reads it as a backup (fresh links), then as a primary, its rows on no
  list and unnumbered (`PRIMARY_SQL`), and one transaction (`arrived`) then sets the roles, shows the carried channels, hides every
  other, and moves numbers, favourites, guide matches, series rules and pending recordings. **No other source syncs from the backup read to that
  transaction** (`syncService.turnToSwitch`); those asked for meanwhile run after it, once per source, and its guide is read after it. The old guide leaves in the write that puts the new one on screen (`guideGoesLive`),
  also a guide source's when the new one has no guide, and the guide matches
  with it (`withGuideMatches`, also when a guide is removed; matches that cannot be written keep the guide as it was).
  A failed matching step holds the change. What was matched at an
  earlier read (`promised`) only makes it wait for a channel that is not listed; another address or login drops it.
  A match moves something only onto a channel that still has the name it was matched under (`fits`); a renamed one waits, then stays behind. An edit by an older version drops the wish (`provider_switch.seen`; this version's
  own edits go through `keeping`). A provider disabled or edited while it is read does not take over from that list. A list with none of the matched channels is refused and tried again for 30 days (`takingOver: waiting`,
  then `failed`). A provider that was the primary before (its own `hidden_channels` record, or the `was_primary` mark of one
  that hid nothing) keeps its own choice instead, so
  moving back restores it; for 30 days no group counts as new and the record of channels not listed is kept (`hiddenChannels.restore`). Links cover shown channels only; sport groups are marked again by hand. Matched
  channels not listed at that import, and a star whose place is taken, wait in `lineup_left` (30 days) for a later one, which
  only adds; with a third provider put first they go on to it where matched, and the question counts the rest (`waiting`). So does a series rule whose channel is hidden there, for as long as it is: a rule sees no hidden channel. One booking
  is left of an airing booked on both, when that is certain (`sameAiring`). A recording under way keeps its channel, and goes on with the new one if its
  feed ends (`recording_moves`), or with the old one while the new list lacks it or cannot play it. Guide matches go to `epg_inherited`, the latest first, and the first with a programme on now
  or to come stands in while the channel's own guide id has none (`epgMapping.effectiveTvgId`); one the admin sets or clears
  ends that. The one in use is also written to `epg_mappings` for a version put back (`epgMapping.mirror`; `epg_own` is without them).
  The old primary always stays, as a backup, until the admin deletes it. **Deleting** a provider moves nothing (`providerRemoval.mts`): it says what is on that one and nowhere else, and does
  not delete it without the answer to exactly that (`token`), nor while it records. A carried favourite is still on the old one as well, so what moved, and where to, is noted (`meta` `stars_moved:<id>`, begun anew at each move from it, followed on or dropped when that provider is deleted); without
  the note (a move by 4.3.9 or 4.4.0) it counts only when its owner has none for the matched, or same-named, channel on the primary. Everything goes in one transaction. What its series rules had booked on another
  provider still records; its own bookings are cancelled, a team, sport or game rule's so that the game can be booked again elsewhere. A sync of it still running then removes what it wrote. With the primary gone, the one taking over, else the first backup, is the primary at once.
  Favourites left by a provider deleted before this version stay as they are: never counted, moved or removed.
