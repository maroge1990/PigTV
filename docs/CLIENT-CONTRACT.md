# Server ↔ Apple client contract

The one place that says what the Apple client (`../PigTV-Swift`) may rely on. It replaced `ROADMAP-CONTRACTS.md` and the
live parts of `SWIFT-CLIENT-HANDOFF.md` on 13 October 2026; their history (the C1–C9 requests and the per-build change log
0055–0206) is in `docs/archive/SWIFT-CLIENT-HANDOFF-2026-10-13.md`.

**Rules**
- Ask the server, don't guess. `GET /api/info` (no token) returns `name`, `version`, `build`, `display`, `apiVersion`, `pairing` and `features`. New
  behaviour is announced with a flag; an older server lacks it, so **gate on the flag** and treat a missing flag as off (the web app does).
  `/api/info` still answers if a feature check fails: the same identity fields (`version` too since 0432; null if unreadable) with only the base flags (`library`, `playbackResolve`, `guide`, `devicePairing`: since 0474, #47) and no optional ones. The web app then turns the optional features off; the Apple app from build 196 (below) uses them anyway and tolerates a failure of each.
- **A disabled main provider (since 4.1.0, D-88).** Its channels leave `library/*`, `lineup`, search, `sports/*` and the category
  counts, and the guide version moves; enabling brings them back with the same ids, numbers, favourites and hidden choices. A
  channel missing from the lists is not deleted: keep what is stored for it. Its recordings and its bookings stay in
  `recordings*`, still record, and can be cancelled. `GET /api/sources/:id/disable-preview` (admin) counts the bookings still to
  come plus what is recording now, cancelled ones left out.
- **Deleting a provider (admin).** `GET /api/sources/:id/delete-preview` lists what is on it and nowhere else (favourites, series
  rules, bookings, channels still to come, the guide on screen), what records from it now, and who is the primary `next`. `DELETE
  /api/sources/:id` deletes it when `clear`; else 409 `still_on_it` with that report, until `?losing=` is the `token` of the present
  one. 409 `recording` while it records. Its bookings are then `cancelled`, and its
  series rules and favourites gone; what such a rule had booked on another provider still records, as a viewer's own, and a team, sport or game rule
  may book a cancelled game again on another provider. `unsure`: some favourites may be on the primary too; `takingOver`: the backup about to be the primary.
- **Pairing (since 4.1.0, D-89).** `pairing` (an integer, `1` now; a server that does not send it is `0`) also answers in the fallback.
  It moves only when the app and the server need each other's newer build. An app built for a higher number says to update the
  server, one built for a lower number says to update the app; nothing is inferred from version numbers.
- **`serverId` in `/api/info` (#645).** A random id made once and kept in the database, so the app knows its server at any address
  (its downloads are kept by it). Missing on an older server, in the fallback, and when it can't be read: then the client can't
  tell. It means the same data, not the same machine (a copy of the database has it too), and anyone can read or claim it: a
  client **never sends a saved sign-in to an address because its id matches**. It only keeps and shows what it holds for the
  same account, after a normal sign-in there. At another address that means the same `serverId`, account number **and** username
  (two copies of a database give one number to different people); if one differs or is missing it is another account. A match is
  no proof: a server that claims all three could have the app show downloads already on the device. The id changes when a
  backup from before it is restored: a different or missing id is never by itself a reason to delete anything.
- **Minimum server for the Apple app: 0476 (from Apple 196, D-53).** The app refuses a server whose `build` parses as an integer below 476
  ("This PigTV server is too old for this app. Update the server, then try again."); a build that does not parse is accepted. From 196
  it assumes these flags are on and no longer reads them, so they must stay `true`, and their routes stay, while any Apple build from 196
  on is supported: `guideCursor`, `guideVersion`, `channelNumbers`, `channelHealth`, `scheduleHistory`, `devicePairing`,
  `providerReminders`, `clientEvents`, `livePause`, `playbackTerminalStatus`, `recordingPlaybackPolling`, `recordingPositions`,
  `recordingWatchLive`, `recordingRules`, `recordGameRules`, `warming`, `epgLogoFallback`. It still reads `channelQuality`,
  `sportsEvents`, `sportFollows`, `recordingWatchedFlag` (from 1.5.0: without it, Watched reads the position and sends it back with the flag) and the computed sport flags. It no longer reads `sportFront` or `sportsDashboard` to choose the Sport tab (it is
  always the front page, D-54); from Apple 225 (#278) it reads them only to skip `GET /api/sports/preferences` when both are
  `false` (the route is a 404 then), and asks as before when `/api/info` gives no answer. From Apple 227 (#203) it reads a
  card's and an F1 session's `onAir` (absent or not `true`: not on air). From Apple 193 it never calls `GET /api/sports/dashboard`, `GET /api/library/recent`,
  `GET /api/sources` or `proxy/epg/<id>`; 1161 retired the first two. On servers 0476 to 0502 with scores off its Sport tab shows the front page's error state.
- Every change is **additive** unless both sides change together. Anything in §2 changes only with a matching client change.
- A change the client can see (including anything in `transcodeSession.mts` / `playbackStrategy.mts`) is written into this
  file in the same commit.
- Shapes (paths, parameters, bodies, answers) are in [`api/openapi.yaml`](../api/openapi.yaml), the source the clients are
  generated from; this file keeps the meaning, rules and error texts. A change to either updates both in the same commit.
- A new endpoint the client calls goes into `test/helpers/apple-client-routes.js` and the spec (`test/openapi-contract.test.js`).
- When the client needs something, describe what the screen needs, not the endpoint, and raise it in the server repo.

---

## 1. `/api/info` flags (`server/routes/info.mts`)

| Flag | Since | Means | Apple client |
|---|---|---|---|
| `playbackResolve`, `library` | early | Resolve and `/api/library` exist | **Required** (with `apiVersion` 1), else the server is refused |
| `guide`, `devicePairing`, `recordings` | early | Base features | `devicePairing` gates pairing; the rest are not read |
| `viewerConflict` | 0083 | Resolve may answer 409 `viewer-in-progress` | The 409 is handled by `conflict.type` either way |
| `epgLogoFallback` | 0083 | Library rows fill a missing `logo` from the EPG | Skips its own artwork index |
| `clientEvents` | 0083 | `POST /api/playback/client-event` | Sends `media-error`, `play-start`, `play-end` (`watchedSec`, `stalls`, …); since Apple 64 also `start-timeout` (`waitedSec`, nothing played 20 s after the item was installed) and `media-error` with `codeName` `StallTimeout` (a 35 s wait mid-play). Since 0487 (#36) `play-start` may carry `phases`: `{resolveMs, readyMs, modeMs, frameMs}`, each optional, ms since the press (answer arrived; item ready to play; tvOS display-mode switch done; first picture); the server logs and keeps them for Status and `playback-report.js`, and ignores anything else. Since 0908 (#36) `play-start` may also carry `zapMs`: the press (Watch, a channel change, Try again) to the player's first `.playing`, a whole number of ms; sent exactly once per play, with the play-start that reports its first picture (whichever item delivers it, so a fallback or recovery before any picture carries it), never on a play-start after the play has already played; logged as `zap=` and kept with the play (`zapSec` in Status's events); missing, fractional or outside 0–120000 is ignored, never refused. Since #268 also `av-desync` (the "Sound out of step" mark; the fault limiter, 30 a minute): `currentTime`, `bufferedEnd` (numbers, 0–10⁷ s, logged as `t=` and `buffered=`), `watchedSec`, `stalls`, and optional `rate` (number, 0–4), `behindLive` (number, seconds behind the live edge, 0–86400), `catchingUp` (boolean); anything else is ignored, a value out of range is logged as `?`; answer 204 |
| `scheduledWaiting` | 0083 | `recordings/scheduled` lists cancellable `waiting` rows | Shown and cancellable |
| `recordingPlaybackPolling` | 0083 | `recordings/:id/playback?async=1` may answer 202 `preparing` | Sends `?async=1` and polls |
| `playbackTerminalStatus` | 0094 | `GET /api/playback/:id/terminal-status` → `taken-over` \| `none`. From 0286 a paired device's new play also ends that device's earlier session on the same provider (FR-11), even when a connection is free; that session then answers `taken-over` | Asked before each automatic recovery (Apple 66: up to three in 10 minutes) |
| `guideCursor` | 0111 | Cursor paging, `limit` ≤ 500 on `library/guide` | Pages 500 by cursor |
| `guideVersion` | 0111 | `GET /api/library/guide/version` (includes the build, so a deploy reloads once) | Skips a reload when unchanged |
| `logoCache` | 0112 | `logo` fields are `/api/logo/<key>`; `?size=full` / `?size=640` | Top Shelf asks `size=full` |
| `logoOnLight` | #673 | `/api/logo/<key>?on=light` (alone or with `size`): the logo drawn for a light page, ESPN's light-background version of a team logo; the same logo where there is only one. 502 when the light one cannot be fetched (never the dark one in its place) | Asks for a team badge on a light surface; on any failure draws the plain path |
| `channelNumbers` | 0117 | Rows carry `number` (labels only, C-A) | Muted number after the name; iOS "Go to number" |
| `channelHealth` | 0133 | Rows carry `health` `ok`/`flaky`/null (C-G) | Amber dot on flaky channels |
| `sportCategories` | 0146 | `library/categories` rows carry `sport` (C-H) | Not read any more (decoded) |
| `sportsDashboard` | 0309 | Always `false` since 1161 (server 4.0.0): the opt-in `GET /api/sports/dashboard` (C-O) is retired | Apple 59: gated dashboard; absent/404 retains C-I |
| `sportsEvents` | 0148 | `GET /api/sports/events` (C-I) | Sport tab, Home "Sport now & next", `hours=72` |
| `sportPages` | 0340 | `GET /api/sports/pages/f1` (C-P), on whenever ESPN fixtures are | The Formula 1 page (sport rebuild, #21) |
| `sportPageNfl` | 0379 | `GET /api/sports/pages/nfl` (C-Q), on whenever ESPN fixtures are | The NFL page (#21) |
| `sportFront` | 0381 | Scores are collected for `GET /api/sports/front` (C-R): true whenever ESPN fixtures are on (`PIGTV_SPORT_FIXTURES` not `0`; no switch of its own, D-87). Since 0503 the route answers either way (C-R) | The Sport front page (D-39) |
| `sportFrontBanners` | #21 | `GET /api/sports/front/banners` (C-Z): a banner per follow, spoilers applied by the server; always on | The new Sport front page's banner carousel |
| `sportPageCricket` | 0383 | `GET /api/sports/pages/cricket` (C-S), on whenever ESPN fixtures are | The Cricket page (#21) |
| `sportPageLeagues` | 0388 | **An array**, not a boolean: the leagues `GET /api/sports/pages/league/:league` (C-T) answers, by canonical name; `[]` when ESPN fixtures are off | One page design for any other team league (#21) |
| `sportPageEvents` | 0428 | `GET /api/sports/pages/events?league=` (C-V), on whenever ESPN fixtures are | The tennis, golf, UFC, IndyCar and NASCAR pages (#197, D-43) |
| `scheduleHistory` | 0156 | `recordings/scheduled?include=recent` adds missed/failed of the last 7 days | Asks `include=recent` |
| `providerReminders` | 0168 | `GET /api/providers/reminders` (C-K) | Daily reminder popup |
| `providers` | 0174 | Resolve carries `provider` (C-J) | Shown in Stream info |
| `warming` | R12 (0198) | `POST /api/playback/warm` exists. Nothing is started ahead since D-96: it always answers 204, and `warmingEnabled` beside `features` is always false | Asks only when both are true, so never |
| `recordingPositions` | 0207 | `GET/PUT /api/recordings/:id/position`; recording rows carry `position_sec`, `watched` | Per-login resume |
| `recordingWatchedFlag` | 1046 | `PUT /api/recordings/:id/position` with `{ watched: bool }` alone (no `position_sec`) sets only this login's flag, keeping its stored position (0 when none), and answers the row, whichever boolean (shipped Apple 1.6.1 sends `{ watched: false }` alone and relies on it) | Watched / Unwatched (1.5.0); from Apple 1.6.2 Unwatched sends `{ position_sec: 0, watched: false }`, so Resume starts again from the beginning |
| `recordingMoveStableId` | 1083 | `POST /api/recordings/scheduled/:id/move` takes an optional `stableId` (resolved to the channel's current position inside the move; 409 when it is no longer listed), refuses an airing already over (409), and a move onto where the schedule already is writes nothing (200, the row) | Apple 1.6.2: Record on another channel or quality moves the schedule only when listed; without it the Record pop-up says "Already set to record on X" as before |
| `livePause` | 0468 | `POST /api/playback/:id/pause {paused}` → `{pausedUntil}` (#37) | A paused live play keeps its stream up to 30 min |
| `recordGameRules` | 0466 | C-M rule kind `game` (`gameId`), C-R `recordWhenListed` (#234) | Record on a game the guide does not list yet |
| `recordingWatchLive` | 0218 | `GET /api/recordings/:id/watch`; recording rows carry `watch_live` (C-L) | "Watch from start" on a recording in progress |
| `recordingRules` | 0219 | `/api/recordings/rules` (C-M); `recordings/scheduled` rows carry `rule_id` | "Record every game" / "Record series", rules in Recordings |
| `recordingArtwork` | 0220 | `recordings` and `recordings/scheduled` rows carry `image` (C-N) | Programme artwork on recording tiles |
| `librarySearch` | #57 | `GET /api/library/search` (C-Y) | Search from the top bar's magnifier (D-66) |
| `guideCategories` | 1025 | Per-account Guide categories (C-AB): `library/categories` in the account's order without its hidden ones, `?all=1`, `PUT /api/me/guide-categories` | Category list card in the Guide; Settings › TV Guide › Categories |
| `recordingCancelOnly` | 1.18.0 | `POST /api/recordings/scheduled/:id/cancel`: cancels or stops but never deletes; a failed or missed one answers 409 `ended`, unknown 410 (C-M, Cancel only) | Apple 1.18.0 sends every cancel there; a 404 (no such route) changes nothing |
| `recordingChooseChecked` | 1.18.0 | `POST /api/recordings/scheduled/:id/choose/checked { beatenBy }`: chosen only over the winners named, else 409 `clashChanged` with the current ones; 410 gone (C-M, Checked choice) | Apple 1.18.0 sends every "Record this one instead" there and asks again on 409 |
| `sportUpcoming` | 3.14.0 | `GET /api/sports/upcoming` (C-AC): the account's coming games to the end of each followed season, paged by cursor | Upcoming pop-up: loads more as it scrolls; a 404 keeps the near window from `/front` |
| `recordingThumbnails` | #378 | `GET /api/recordings/:id/thumbnails` and its sheets (§2) | Preview above the knob while scrubbing a finished recording |
| `alerts` | C-AD | `/api/alerts` exists; its `available` says whether this server can send any | Not read yet: Settings › Notifications |

Never sent since 0204 (the tuner model was removed): `timeshift`, `recordingHls`. The client still decodes them as absent.

Sent by the client, not flags: `capabilities.segmentedDelivery = true` and `capabilities.heaac = true` (always, since app
build 27), and `audioEncode: true` on the one fallback after a `'fmt?'` decode failure.

---

## 2. Frozen (change only together with a client change)

- `library/guide` rows: `id, sourceId, name, logo, category, tvgId, programmes[]` with `startTime`/`endTime` in **ms**;
  additive `stableId`, `number`, `health`, and `nextCursor` on the page.
- `library/guide` programmes (#56, additive, no flag: each key is present only when known): `live: true` when the guide
  flags the airing live (XMLTV `<live/>`) or it is a live sport game's airing (a C-I event of kind `event` on that
  channel, from the server's last built event list). Never a replay, nor (#458) a listing in a competition and at a time
  whose official fixtures have been read and have no such game, even when the guide flags it live; `new`: `true` when flagged new or a premiere,
  `false` when flagged previously shown (the flag C-M `newOnly` skips), absent when the guide says neither; `subtitle`
  (the episode's title, `<sub-title>`); `episode`: `"S2 E5"`, or `"E5"` with no season, read from `<episode-num>`
  (on-screen `S02E05` or xmltv_ns `1.4.0/1`; anything else is left out); `image`: the programme's artwork as
  `/api/logo/<key>` (the C-N rule: never the provider's address; `?size=` as for logos). #57's search (C-Y) answers
  the same fields. `title` is never null or empty here, in the search or in a channel's now and next: a programme the
  guide lists without one is "No title in the guide" (#638); a `series` rule for that is refused, unless the channel has a programme really called that.
- `recordings/{id}/markers`: `startMs`/`endMs`.
- `recordings/{id}/thumbnails` (bearer, #378, flag `recordingThumbnails`): a finished recording's scrubbing previews as
  JPEG sprite sheets. 200 `{status: "ready", intervalSec, width: 320, height: 180, columns: 10, rows: 10, count, sheets:
  ["/api/recordings/{id}/thumbnails/{gen}/0.jpg", …]}` (used as given: `{gen}` names one generation of sheets; sheets
  made again have new URLs): thumbnail k (0-based, k < `count`, each a real picture) is at row-major cell `k % 100` of
  sheet `k / 100` and shows the last key frame at or before `k * intervalSec` s of playback time (the first picture when
  there is none yet), up to the last such time at or before the recording's last key frame (`intervalSec` ≥ 10, at most 600 thumbnails; a source file replaced in any way makes
  them again under new URLs). 202 `{status: "preparing", retryAfterSec: 5}` + `Retry-After` while they are made (made by the
  server once the recording completes and its post-processing is done; otherwise, as for older recordings, the first
  ask starts it, or resolving `/playback` a minute later; playback never waits for them, and the player shows the
  paused picture until they exist): ask again. 500
  `{status: "failed", error}` (asked again after 10 min, it retries); 409 `{status: "unavailable"}` while it records;
  503 + `Retry-After: 10` when the recordings folder does not answer, or (`{status: "busy", error}`) when they cannot be
  started or checked now (a recording is being captured, or too many checks wait on the share): ask again; 404 unknown. A sheet (bearer) is `image/jpeg`,
  `Cache-Control: private, max-age=86400`; 404 with `Cache-Control: no-store` past the last, when not ready, or for a
  generation that is not the current one (ask for the manifest again). A recording still being recorded and live TV
  have none: the player shows the time only.
- `recordings/{id}/playback` (bearer): `{url: "/api/recordings/{id}/media.mp4", container: "mp4", durationSec}`; `media.mp4`
  takes `?token=` (or the Bearer header), supports byte ranges (suffix and past-the-end too) and `+faststart`; `?async=1` is additive.
  Since 0926 (#374) `media.mp4` and `/stream` of a finished recording answer with a strong `ETag` (a recording still being written: a weak one, never matched by `If-Range`, D-83) (the file's identity and change time: a replaced or rewritten file never
  shares it) and `Last-Modified`, evaluate `If-Match`/`If-Unmodified-Since` (412) and `If-None-Match`/`If-Modified-Since`
  (304) first, and serve a `Range` under `If-Range` only for that very ETag (a date or another tag gets the whole file,
  200). A file replaced, rewritten or moved between the look and the read is a 503 with nothing sent (ask again). The iPad's offline
  downloads fetch `media.mp4` in a background URLSession with the Bearer header and resume with these; the server answers `media.mp4` itself and never redirects it (a background transfer follows a redirect without asking the app, so a proxy in front must not redirect it either; the app checks with a one-byte request that refuses redirects before it starts). `media.mp4`,
  `/stream` and `/download` answer 503 while the recordings folder is not responding, and 404 for a file it does not have; both answer 409 for a segmented recording whose MP4 is not made yet. `/download` of a finished recording answers with the same kind of strong `ETag` and serves a `Range` under `If-Range` only for it, so a resumed download of a replaced file gets the whole new one (#563; its ETag was a weak one of size and time).
  Since 1183 (#514) a new recording with Dolby sound (AC-3/E-AC-3) may also hold a stereo copy of it, hidden: `media.mp4`, `/stream` and
  `/download` show every player the Dolby track alone, as before. With `?audio=1` (the web) `/playback` adds `audioCodecs`, the
  tracks at `url`, when they could be read, and `stereoUrl` (`/api/recordings/{id}/stereo.mp4`) when there is a copy: the same
  file with AAC-LC stereo in place of the Dolby track, with ranges and an ETag of its own. With `audio=1` it also answers 202 `preparing` for up to about 20 s
  (longer when other reads are stuck) while a slow share is read, then 503, and 503 at once when the share does not answer. Without `audio=1` the answer is unchanged.
- Favourites: `POST/DELETE /api/favorites` with the **bare** id; listed via `library/favourites`.
  Since #377 (Codex r7) the body may also carry the channel's `stableId` (optional, additive). With it the server writes
  the channel that has that identity **now** (a reorder recycles bare M3U position ids, so the bare id a client holds may
  name another channel): `POST` favourites that channel under its current id, or answers **409**
  `{error, code: "channel-identity-gone"}` when the identity is no longer in the lineup; `DELETE` removes the favourite
  with that identity (and, since Codex r8, a favourite saved before the source's first sync, with no identity, at the
  position the server resolves for it). A `POST` answers 200 only once the favourite exists; another favourite still
  recorded at that position from before a reorder is moved to where its own channel is now. Without `stableId` (the
  Apple apps today) the bare id means the channel at that position now. Since 1166 such a `POST` is saved by that channel's
  identity too, and answers **409** `{error, code: "favourite-not-saved"}` when another favourite, whose channel is not
  listed at the moment, still holds the position: that one is kept (1170, 1171).
- `POST /api/playback/resolve` names a channel, `sourceId` + `channelId`; without both it answers **400** `{error}`. Since
  1136 a `url` in the body is not read (no client sent one).
- `POST /api/playback/resolve` may also carry the channel's `stableId` (Codex r8, #377; optional, additive) next to
  `sourceId` + `channelId`. With it the server plays the channel that has that identity in its own lineup **now** (the
  client's `channelId` may be a position from before a reorder), or answers **404**
  `{error: "This channel is not available. …", code: "channel-identity-gone"}` when the identity is no longer in the
  lineup. A successful answer to a request with `stableId` also carries `channelId`: the bare id the server played
  (the client takes it as the channel's position from then on, e.g. for recording what is on). Without `stableId` (the
  Apple apps today) the bare id is resolved exactly as before and the answer is unchanged.
- `POST /api/playback/resolve` → `strategy` `"direct"` | `"transcode"`. `playbackURL` is under exactly one of
  `/api/proxy/stream` (`?h=<opaque handle>`, never a provider URL), `/api/transcode/…` or `/api/recordings/…`; the token is
  attached as `?token=`; bearer on `DELETE /api/playback/{id}`.
- **Every HLS session with a usable frame rate is handed out as `master.m3u8`**: one variant with `BANDWIDTH`, `RESOLUTION`
  (copy only), `FRAME-RATE`, `VIDEO-RANGE` (`SDR`, or `PQ`/`HLG` for an HDR copy into fMP4), **no `CODECS`**. No usable rate,
  or an HDR feed copied into MPEG-TS, gets `stream.m3u8`. The client sets display criteria from resolve `info` (`fps`,
  `videoRange`) and, on AVFoundation -11868 (a non-HDR TV), plays the same session's `stream.m3u8`.
- **Shared ingest defaults on since 0290**; an explicitly stored opt-out wins. This changes no endpoint shape.
- **A live session's playlist is held 30 s behind its newest segment** (Apple 56: `configuredTimeOffsetFromLive`, and "go to
  live" returns there): providers that deliver in bursts pause for up to ~16 s (FR-8, `docs/archive/FINDINGS-2026-10-30.md`; open part #30). So a live media
  playlist keeps well over 30 s of segments (90 × 4 s), and the server calls a measured shared feed lost at its per-channel/provider limit: 24 s by default
  (`PIGTV_INGEST_BEHIND_SEC`), up 2 s on a lag reconnect, capped at 28 s (0292). After 3 measured reading hours
  ≥4 s under the level it drops 2 s. Levels persist across redeploys; no-PCR feeds keep the default silence rule.
  Since 0298, concurrent ingests of one provider/channel share their learned level and count overlapping reading
  time once. The Apple hold stays 30 s; no ffmpeg flags change.
- **0307 setting** `ingestReconnectRenewal` (always on since D-92, with no switch; on by default since 0924, D-81) opts a relay viewer into
  renewing its ffmpeg timeline after a successful shared-ingest reconnect. It requires both relay and shared ingest to be
  enabled. The same provider and playback URL are retained; the new timeline follows `EXT-X-DISCONTINUITY` (and a fresh
  `EXT-X-MAP` for fMP4). The relay settles for 6 live seconds, forces a renewal attempt after 8 s and caps the full wait
  at 20 s. Since 0311, three renewals within a rolling minute exhaust the play’s renewal budget: renewal is then
  disabled for that play and ordinary provider failover runs, recorded as `renewal-budget`. Follow-on renewals after
  short startup epochs count toward that same budget. Since 0314, budget exhaustion quarantines only this channel,
  without contributing to the provider-wide breaker; its interruption has `providerReason:false`. If no backup can be
  admitted/started, the relay tries its still-pinned primary once with renewal disabled under normal admission checks.
  It ends if neither backup nor primary can start; successful primary fallback records `renewal-primary-fallback`. Ordinary cold failover opts into renewal only once its first playlist is ready. Startup epochs closed for renewal end with EOF and are not treated as provider failures or hardware-decode
  failures. The planned renewal does not promote standby, quarantine the provider or count as a lost/recovered play;
  Status uses relay reason `reconnected`. From 0904 a planned renewal that cannot land (no playlist from its new leg, or its feed
  not settled by the deadline) no longer ends the play: the relay recovers as from a stall (the client sees the usual
  `EXT-X-DISCONTINUITY` join), renewal is blocked for the rest of that play, and the relay's reason reads
  `renewal-failed`. Since 0924 the setting is on by default (D-81). Recordings, probes, standby readers, sessions without a relay, the 0191
  direct-read guard, ffmpeg flags and Apple 30 s live hold are unchanged. A promoted standby becomes a viewer. This has
  synthetic/local tests and the fake provider only; on by default from 0924 by Mark's choice (D-81).
- **0307** prepares a container upgrade to a pinned FFmpeg/ffprobe **9.0.2** pair, matching Linux CI's release/feature
  recipe. The final image is capability-checked, checks actual session-builder encoder options and runs the suite as UID
  99 before publication. `GET /api/status` reports only each media tool's numeric version, origin and mismatch state;
  tool output and paths are not returned. Linux image and device acceptance are pending; see `docs/architecture/playback.md` › Media toolchain.
  This does not establish an FR-22 A/V fix. No Apple-side shape or playback command-line flag changes.
- Resolve failure `error` texts start with a C-B prefix and never contain a URL; the client shows only those.
- A start stopped on request answers **499** `{error, superseded: true}` (0180); the client ignores it. A start whose
  connection another device or a recording took before it was running, with no other free, answers the usual **409**
  conflict instead (#539), so the viewer is told. The client's own newer play, or one it gave up, still ends in 499.
- `DELETE /api/playback/{id}` (and `DELETE /api/transcode/{id}`) ends a session for the account that started it, a device
  paired to that account, or an admin; anyone else gets **403** `{error}` and the session keeps running. An id that names
  no running session still answers `{success: true}`. A client stopping its own play is unaffected.
- `POST /api/devices/pair/start` stores `name` and `platform` as a single-line label: control characters removed,
  whitespace collapsed and trimmed, at most 64 and 32 characters; a non-string or empty value takes the default label.
  The Apple client's `"PigTV tvOS"`/`"PigTV iOS"` and `"tvOS"`/`"iOS"` are kept as sent.
- `GET /api/devices/pair/poll` hands a sign-in over once, when it is collected. A device the account removes after approving
  it and before it has collected answers `expired`, as a code past its ten minutes does: start again with a new code.
  Every later poll answers `claimed`, with one exception (#655): the answer that carried the sign-in can be lost on the way, so
  for two minutes the same asker (address and `X-PigTV-Client`) is handed the sign-in again, while the device has not used
  it. So a poll that fails is worth asking again until the code expires.
- **What accounts and settings accept (#655).** A new or changed user name is kept without spaces around it and has 1 to 64
  characters (one from before keeps working); a taken name is **409**, an unknown user **404**. `PUT /api/settings` saves nothing
  and answers **400** `{error}`, a sentence for the person, when a value is not one the setting can have.
- **How long a sign-in lasts (#654, D-102).** The `token` of `POST /api/auth/login` and `/setup` lasts while it is used, on any
  request or stream, and gets **401** after 7 days unused, or once `POST /api/auth/logout` was sent with it (made or ended while the
  server's database could not be written to, it lasts a day at most, or can be good again after a restart). Nothing renews it: keep
  the one token. (It lasted 24 hours; one from an older server still does.) A paired device's token is as before, a year.
- **A new password ends that user's sign-ins** (1137): every browser token and paired device of theirs gets **401** from the
  next request (its devices show as revoked), as for a revoked device. Tokens are opaque: the claim behind this is the server's.
- **`X-PigTV-Client`** (0363, #19; Apple 84 sends it on every API request, pairing included):
  `PigTV/<CFBundleVersion> (<OS name> <OS version>; <model identifier>)`, e.g. `PigTV/84 (tvOS 26.1; AppleTV14,1)`. No flag:
  a server that does not read it ignores it. The server keeps it (as a single-line label of at most 80 characters) on the
  paired device, from `pair/start` and then from every request its token makes, `?token=` media requests included; a request
  without it keeps what was recorded. `GET /api/devices` rows gain an additive `app`: null, or `{text}` when the header is
  not in this form, or `{text, build, os, model, kind}` (`kind` `"Apple TV"`, `"iPad"`, `"iPhone"` or null). A password
  login (no device) records nothing.
- `/api/logo/*` answers carry `X-Content-Type-Options: nosniff` and a `Content-Security-Policy` for an image (no scripts,
  frames or connections). The bytes and `Content-Type` are unchanged. Since 0891 (#361, additive): a logo not yet fetched
  can answer **503** `{error}` when too many are waiting to be fetched or it waited 8 s for its turn (0894; try it again
  later; nothing is remembered), and one
  whose fetch failed answers **502** for 5 minutes without the server asking its upstream again.
  Since 0892 (#361): a logo answer carries `Content-Length` and `Cache-Control: public, max-age=2592000` (30 days; was a
  week), with its `ETag` as before, so `If-None-Match` after that gets a 304. Not `immutable`: a path is keyed by the
  upstream URL, so its bytes can change in rare cases (a lost file fetched again); a new `LOGO_CACHE_VERSION` gives new paths.
- `recordings/scheduled` rows: `program_end` can **move later** after scheduling (0214, R4: it follows the guide after a
  sync, never earlier than first scheduled, at most +3 h); a client re-reads it rather than caching it. The additive
  `program_end_original` is the end it was made with (null until it moves).
  A game's schedule booked by hand can also move as a whole after a sync, `program_start` too, earlier or later (D-97; a rule's: C-M): match it
  by its id, and to a programme by the times it has now. Scheduled (or moved) again at a time it was moved from, it is answered as it is
  now, with its new `program_start`, and nothing is made. When another episode is on at that time now and the ask's `description` is not that
  one's, nothing is made or moved: **409**, from `POST /api/recordings/schedule` with `code: "programme_moved"` and the booking's `scheduleId`.
  The way out, which `error` says: cancel that booking, make this one, then make that one again at its new time.
- Additive and safe: `/api/version` and `/api/info` fields; `waiting` rows; `finite`/`durationSec`/`videoRange`/`fps` in
  resolve `info`; unknown `/api/*` answers `404 {"error":"No such API endpoint"}`.

---

## 3. Contracts

| Contract | Flag | Server | Apple |
|---|---|---|---|
| C-A Channel numbers | `channelNumbers` | 0117, 0139 labels only | 19, 29 |
| C-B Resolve errors | none (text match) | 0113, 0118 | 19 |
| C-C HE-AAC passthrough | none (capability) | 0116 | 27 always on |
| C-D Opaque playback handle | none | 0119, 0196 always | none needed |
| C-E Tuner model | `timeshift`, `recordingHls` | **removed in 0204** | removed |
| C-F Labs | Apple only | none | Stream info overlay; Sync marker button (Apple 252, #268) |
| C-G Channel health | `channelHealth` | 0133, 0142 | 19 |
| C-H Sport categories | `sportCategories` | 0146 | superseded by C-I |
| C-I Sport events | `sportsEvents` | 0147–0153, 0161 | 30–32 |
| C-J Provider on resolve | `providers` | 0174 | 36 |
| C-K Licence reminders | `providerReminders` | 0168 | 36 |
| C-L Watch a recording from the start while it records | `recordingWatchLive` | 0218 (R3) | 44 |
| C-M Recording rules | `recordingRules` | 0219 (R5) | 45 |
| C-N Recording artwork | `recordingArtwork` | 0220 (R6) | 45 |
| C-O Sport dashboard foundation | `sportsDashboard` | 0309 (opt-in) | 59 |
| C-P Sport pages: Formula 1 | `sportPages` | 0340 | (sport rebuild) |
| C-Q Sport pages: NFL | `sportPageNfl` | 0379 | (sport rebuild) |
| C-R Sport front page | `sportFront` | 0381 | (sport rebuild) |
| C-S Sport pages: Cricket | `sportPageCricket` | 0383 | (sport rebuild) |
| C-T Sport pages: any team league | `sportPageLeagues` | 0388 | (sport rebuild) |
| C-Y Search | `librarySearch` | #57 | (D-66) |
| C-AA Sport skeleton, round 50 | none (additive fields) | 0932– (#377) | (round 50) |

C-A to C-K are implemented on both sides and verified on devices (results in `docs/archive/TEST-BLOCK-2026-10-13.md`). C-L
onwards are not verified yet.

### C-A. Channel numbers. Flag: `channelNumbers`

- Every visible live channel has a **number**: a positive integer, unique across the server, keyed by identity
  (`source_id` + `COALESCE(stable_id, item_id)`). First assignment follows guide order; later channels get the next free
  number; a channel that disappears keeps its number for 30 days. The admin can renumber.
- `library/guide`, `/channels`, `/favourites`, `/recent` rows carry `number` (int or null).
- **Labels only**: `library/guide` and `/channels` keep the provider's order, which groups channels under its
  placeholder channels (Mark, 24 Sept; 0139).
- Admin (web only): `GET /api/lineup` → `[{sourceId, id, stableId, name, number, category}]`; `PUT /api/lineup/numbers`
  `{numbers: [{sourceId, id, stableId, name, number}]}` → `{success}`; a duplicate is a 400, a channel no longer listed a 409.
- Apple: small muted text after the name, never over a logo, not in the Top Shelf title; channel up/down follows guide
  order; no number entry on tvOS; iOS has "Go to number".

### C-B. Resolve errors. No flag (text match)

The resolve `error` is shown **only** if it starts with one of:
- `The provider refused this channel`
- `The provider did not respond`
- `This channel is not available`

Texts live in `playbackErrors.mts` and never contain a URL. Any other text maps to the client's generic message.
#332 adds one, with HTTP 503: "This channel is not available right now: nothing is on this stream at the moment." (the
provider sends its placeholder, a still slate, and no other feed of the channel plays). It says "right now", so the Apple
client takes it as passing, not lasting.

### C-C. HE-AAC passthrough. No flag (a capability)

The client always sends `capabilities.heaac = true` (app 27). HE-AAC is then copied into fMP4 instead of re-encoded; a
`'fmt?'` decode failure falls back once to `audioEncode: true` for that channel. The web never sends it. Since 0302 (FR-9) the
server never copies AAC whose ADTS label is not AAC-LC (Strong8K's FOX feeds label HE-AAC as AAC Main, which Apple refuses as a
copy): it is re-encoded to AAC-LC for every client, so those channels no longer fail their first start. The label is read, for the audio
track the session maps, only when the probe goes through the shared ingest; a direct probe or an older stored channel profile copies as before, and the
`fmt?` fallback still covers it. Request and response shapes are unchanged.

### C-D. Opaque playback handle

A `direct` resolve returns `/api/proxy/stream?h=<32 hex>` (in memory, 12 h, LRU 10,000; a restart forgets them, unknown → 404;
a manifest fetched by handle hands out handles for its URIs). `?url=` is refused (400) since 0196. No provider URL appears in
any response or log line.

### C-E. Tuner model. Removed in 0204

Shared tuners, timeshift and HLS recordings were never run on a device and are gone. `timeshift` and `recordingHls` are never
sent; the client keeps behaving as if they were absent.

### C-F. Labs (Apple only)

Settings → Labs has two switches, both off by default: **Stream info overlay** (codec, resolution, fps, bitrate, dropped
frames and the provider) and, since Apple 252 (#268), **Sync marker button**: the live player shows "Sound out of step",
which sends one `av-desync` client event (C-A `clientEvents`) at most every 10 s.

### C-G. Channel health. Flag: `channelHealth`

`library/guide` and `/channels` rows carry `health`: `"ok" | "flaky" | null`. `flaky` = in the last 7 days ≥2 failed starts,
or >30% of ≥3, or ≥3 stalls per hour over ≥20 min watched. Stalls and watched time come from the client's `play-end`
(`stalls`, `watchedSec`), matched to that owner's last resolve. Since #348 a started play counts (for `ok` and the rate
rule) only once its `play-end` says `watchedSec` ≥ 20; a failed start counts however short. Apple: a small warning dot.

### C-H. Sport categories. Flag: `sportCategories`

`library/categories` rows carry `sport: bool`; admin `PUT /api/library/categories/sport` `{sourceId, categoryId, sport}`
(bumps `library_rev`). Since C-I it is one signal of sport recognition; the Apple Home row it fed is gone.

### C-I. Sport events. Flag: `sportsEvents`

Sport is recognised per **programme**, not per channel. How recognition, kinds, merging, live-or-replay and ESPN fixtures
work is in `docs/architecture/sports.md` › Recognition; the shape the client relies on:

- `GET /api/sports/events?hours=N[&include=all]` (any user; default 6, max 72; since 4.2.1 without `include`, not a
  round or final to come of a competition ESPN lists no game of) →
  `{ now, events: [ { id, title, league, start, end, live, kind, aliases, channels: [ { sourceId, id, stableId, name, number, logo, quality, start, end } ] } ] }`
  - `kind`: `"event"` | `"replay"` | `"show"` | `"placeholder"`; absent means `"event"` (an older server).
  - Default: events and replays; `include=all` adds shows and placeholders after them.
  - Order: live events, upcoming events (by start), then replays (on-now first, then by start).
  - `league`: the canonical league ("F1", "AFLW", …), else the most specific EPG category, else "Sport".
  - `live`: on now. `quality`: `"UHD"` | `"FHD"` | `"HD"` | `"SD"` | null from the channel name (C-X's rule; `"FHD"` since
    #265, an older client reads it as no label).
  - `channels`: best first (quality UHD, FHD, HD, untagged, SD; health ok, favourite, guide order). `channels[0]` plays through the ordinary resolve.
    Since D-101 a home broadcast in HD or better comes before all of these: a channel of the country the competition is played in and in its language, where
    both are known (order only, no new field), listed at most 45 min after the event's first and past the middle of the longest. Cards and pages (C-O/C-R, C-Q, C-S, C-T) join a
    game's listings and put its home broadcast first by the game's own start, as rules do; while the game is on air, a channel that
    has it goes before one still to begin, and a listing that has ended goes last. Clients keep the server's order.
    Since #348 a measured channel (`measured`, below) ranks by its measured `label` (4K as UHD, 1080 as FHD, 720 as HD, SD)
    instead of its name's tag; `quality` stays the name's. Health ranks ok, untried, then flaky or (#348) a channel whose
    latest judged attempt in the last 6 h was a blank or placeholder picture (C-G's `health` never says so).
  - Since #265 step 2 (D-65, additive) a channel the server has measured also carries `measured: { label, fps }` (C-X);
    absent when never measured. Every projection of C-I channels (C-O/C-R cards, the sport pages) keeps it.
  - With it (D-65, additive) every channel carries `nameKey` (C-X), and copies sharing a `nameKey` are ordered best first
    by measured `label` then `fps` (unmeasured after measured, keeping their order) within the places that name already
    held: names never change order, so `channels[0]` is the preferred channel's best measured copy (the default for Watch,
    Record and rules).
  - Since 0337 (#20, additive) each channel also carries `start` and `end` (ms): when **that channel's** airing of the
    event runs. The event's own `start`/`end` span every channel's airing (merged), so Watch eligibility, Record and
    "Watch when it starts" on a chosen channel use the channel's times; absent from an older server (use the event's).
  - `title` is the cleanest form ("Carlton Blues v Richmond Tigers", "Azerbaijan GP · Practice 3"); `aliases` are the raw
    guide titles merged into it.
  - Since 0294, match-ups of two distinct teams in a followed league's stored ESPN roster name that league even
    without its keyword. Since 0295, inference requires informative full names, nicknames or stored abbreviations,
    unique within and across followed rosters; location-only/subset matches do not infer a league. Since 0297, generic broadcasts join only exactly one overlapping event of their league/kind; otherwise they
    stay shows. Since 0301, with no overlapping named event, generic titles recognised by an EPG sport category
    or sport-marked channel retain event status; keyword-only titles still become shows. Multiple overlapping
    candidates still make a show. Recaps stay shows. Shape unchanged.
  - Since 4.31.0 (#482) `channels` leaves out one whose own listing names neither team of a match, only the broadcast
    ("Big Bash League"): its title stays in `aliases`, it is no way to watch or record the match.
  - Since 0293, Cricket format titles and match-ups on Cricket channels are recognised when Cricket is followed.
    Since 0296, day-one and later-day Test blocks are live when overlapping the inferred daily playing window
    (first ball minus 30 min pre-play grace through first ball +8 h), or with the guide's live flag during the
    fixture span. Wholly overnight blocks are replays. Response shapes are unchanged.
  - Since 0221 (R9) an event can also come from an event slot's own **name** ("NHL: Pittsburgh vs Philadelphia @ Sep 30
    7:30 PM :Sportsnet+ 12") where the slot's guide shows nothing real; same shape, nothing for the client to change.
  - Since #297 (same shape): a game still being played after its guide slots have ended stays listed (it used to leave
    with its slot) while the score collector's card for it is ongoing for the asking account, as the front page's card
    reads it (live, a break or suspended; the account's score delay; fresh), and for at most 4 h after its last slot: an
    `event`, `live: true`, on the channels it was on (each channel's `start` its slot's), its `end` and each channel's
    `end` rolled on to 10 minutes past the answer's minute (as C-R's `overrun` channels, without the field), so a client
    that keeps events with `end > now` and plays `channels[0]` keeps Watch until the game is over. A game is joined to
    its card as the front page joins it, and one with an airing still on now is listed as before.
- Admin (web only): `GET /api/sports/follow` (`{keywords, leagues}`; since 0394 the leagues any account follows, read-only: the keyword list is retired, D-42), `GET /api/sports/preview` (72 h, every kind, with
  the rule and `kindRule`), `GET /api/sports/categories`.
- Apple: a Sport tab (On now, Starting soon, Later today, Tomorrow, one section per later weekday, Replays) with league
  chips; select plays the best channel, a secondary action picks another; upcoming events open an event page (Watch when it
  starts, Record, channels); Home has "Sport now & next" (never replays); refresh every 60 s while visible.

### C-J. Provider on resolve. Flag: `providers`

A channel resolve (`sourceId` + `channelId`) carries
`provider: { id, name, role: "primary"|"backup", via: "primary"|"sibling"|"copy"|"backup", failover: Bool }`.
- A sibling is the primary's own "(Backup)" feed: `role: "primary"`, `via: "sibling"`. Since #332 a **copy** (another listing
  of the channel by the same provider under the same name, without a "(Backup)" marker or a different guide id) is `role: "primary"`, `via: "copy"`; the client only
  decodes `via` (an unknown value is fine).
- `failover` is true when an earlier candidate failed or the primary was skipped (down, expired, or this channel failed
  there in the last 10 min). Being full is not a failover.
- 409 shapes are unchanged; when every provider that carries the channel is full, the 409 is for the first one (`force` acts
  on it) and its `conflict.message` starts "Every provider that carries this channel is in use."
- A stream that dies mid-play for a provider reason is quarantined there, so the client's single re-resolve lands on the
  next provider. Since #324 a feed the server finds repeating the same clip with fresh timestamps is such a stream when
  another provider can take over: it ends (or, with in-stream recovery, switches provider behind an
  `EXT-X-DISCONTINUITY`) as a stalled one does; with none it plays on. No shape changes. The whole resolve stays under 30 s (the client's request timeout is 35 s).
- #348 (additive): when every copy of the channel is the provider's placeholder (the slate, or its 10-minute file) and
  the channel is in exactly one live C-I game, the resolve plays that game's next channel (C-I order) and adds
  `fallback: { reason: "placeholder", from: { sourceId, id, name }, to: { sourceId, id, stableId, name } }`; the rest of
  the answer (`provider`, `info`, ...) is the channel played. A client may send `eventId` (a C-I event id) in the body to
  name the game; it is used only if that event is live and lists the channel. Nothing found: C-B's placeholder text. A
  client that ignores `fallback` still plays, but labels the old channel: show "<from> has nothing on, playing on <to>".
  A play that turns out to be the placeholder mid-way ends as lost; the client's re-resolve moves on the same way.
- The 409 for a recording that holds the connection has `conflict: { type: "recording-in-progress", scheduleId, title,
  channelName, endsAt, message }` (`endsAt`: a number, ms since the epoch). `endsAt` is when that recording will actually
  stop: its guide end plus finish-late, or, while a sport event runs over, its event stop (capped at 4 h past the
  former). It can move later while the recording runs.

### C-K. Licence reminders. Flag: `providerReminders`

- `GET /api/providers/reminders` (any signed-in user or paired device) → `[ { id, name, expiresAt, daysLeft } ]`, soonest first;
  `[]` when nothing is due. Enabled providers (backups included) whose expiry is ≤ 7 days away or past. `expiresAt` in ms;
  `daysLeft` rounded up, ≤ 0 once ended. Nothing else: no role, login or URL. An unknown expiry is never listed; a failed
  account check keeps the last good values.
- Apple: on launch and foreground, at most once per local day per device, a popup naming the provider and date, closing after
  15 s or on any button. Never during playback.

### C-L. Watch a recording from the start while it records. Flag: `recordingWatchLive`

For segmented recordings (R3): every new recording since server 0494 (D-48; before that, a switch that was off by
default). Recordings made before, or with the old switch off, are unchanged.
- `/api/recordings` rows carry `watch_live: Bool` (always present): true while the recording is still in progress
  (`status` `"recording"`) and can be played from its start. A segmented recording stays `"recording"` for a few minutes
  after its programme ends, while its MP4 is made; it is still watchable then. It becomes `"completed"` with the MP4, and
  plays through `/:id/playback` as before.
- `GET /api/recordings/:id/watch` (bearer) →
  - 200 `{url: "/api/recordings/{id}/live/master.m3u8", container: "hls", recording: Bool, videoRange: "SDR"|"PQ"|"HLG", fps: String|null, durationSec}`
    (`recording` false = the programme has ended and the MP4 is being made; `durationSec` = recorded so far);
  - 202 `{status: "preparing", retryAfterSec: 2}` while the first piece is made (ask again);
  - 409 `{error, finished: Bool}`: not watchable this way (`finished: true` = play it with `/:id/playback` instead).
- `url` is a one-variant master playlist like a live session's (`FRAME-RATE`, `VIDEO-RANGE`, no `CODECS`); its media
  playlist is an **EVENT** playlist of fMP4 pieces with `#EXT-X-START:TIME-OFFSET=0` (a player starts at the beginning),
  growing while recording; `#EXT-X-ENDLIST` once the programme has ended. A provider failover or a server restart during
  the recording appears as `#EXT-X-DISCONTINUITY` with a new `EXT-X-MAP`. Every URI carries `?token=`.
- Since 0308, copied AAC in the watch copy explicitly converts its MPEG-TS ADTS headers to MP4 Audio Specific Config.
  This prevents AAC-LC recordings producing an aborted, sub-second watch playlist. Response shapes are unchanged.
- Since 0310, watch audio is encoded to AAC-LC unless it is known AC-3/E-AC-3. This includes unknown probe results
  and AAC with a non-LC ADTS label; video and archives remain copied. Finished MP4s already encode known AAC; unknown
  audio now also uses that safe fallback. Shapes are unchanged.
- #558 (additive): a recording whose provider was still away at its stop time is `is_partial`, and its `Gaps:` text says so:
  "Gaps: 1, 340 s in all (the last: its last 340 s are missing, the provider dropped out)."
- #554 (additive): a `completed` row's `error` can also hold a sentence on parts in different formats, after any `Gaps:` text: "The
  recording went on in another format: no picture from 0:42:10 to 1:55:00. The original is kept." (that last sentence only once the original is in the recordings folder, #563) (or "The recording may have gone on in another format: …" for an old `.ts` kept beside its MP4, or "…, and no file that plays could be made of it. All of it is kept: its parts can be downloaded one by one.": a `.ts`).
  It is a note, not a failure: the recording plays through `/:id/playback` as any other but for that `.ts`, whose playback answers 500 with an `error` to
  show (polled: `reason` `remux-failed`, as before, and `code` `parts-only`: asking again can't help) since any MP4 of it would lack a part (#559). Where the picture's codec changes the note also says "in a browser the picture stops at 0:20:00; it
  continues on Apple TV, iPad and iPhone (downloaded, in VLC)"; a part that came with sound alone, "no picture was sent from … to …". `segment_original` is the kept file, all parts in one `.ts`, of which players show one format.
  Where the parts have to be fetched one by one (no MP4, or one that lacks something) `segment_parts` lists them, and `/:id/download?part=N` (from 1, additive) sends one as a file (404 also when the kept file is no longer the size they were measured on, #563); else it is null or `[]`.
- Once the recording is finished its playlists answer 404: the client then plays the finished recording (`/:id/playback`),
  at the same position.
- Since 0456 (#17) the watch copy runs from the start of every segmented recording, not from the first `/watch`, so the
  media playlist is at (or within a piece of) the live edge whenever it is asked for. Apple 150's **Play from live** uses
  this: the same `url`, joined at the last seekable range's end less 30 s (the live player's hold). Shapes are unchanged.
- Since 0471 (#34) a watch copy whose ffmpeg stopped goes on in a new part behind `#EXT-X-DISCONTINUITY` with its own
  `EXT-X-MAP` (files `initN.mp4`, `vN-000000.m4s`), from the first piece not yet copied; nothing already listed is
  rewritten, so the playlist only grows. Its timestamps may restart at that discontinuity.

### C-M. Recording rules. Flag: `recordingRules`

A rule makes ordinary schedules; one-off recordings are unchanged. Any signed-in user or paired device.
- `GET /api/recordings/rules` → `[ {id, kind: "sport"|"series", match, sourceId, channelId, stableId, channelName,
  preBufferMin, postBufferMin, newOnly, enabled, createdAt, upcoming} ]` (`upcoming`: its schedules not yet finished;
  null buffers = the server's defaults).
- `POST /api/recordings/rules` `{kind, match, sourceId?, channelId?, stableId?, channelName?, preBufferMin?, postBufferMin?, newOnly?}`
  → 201 the rule plus `scheduled` (how many it scheduled at once); 200 with the existing rule when the same one exists;
  400 `{error}` when invalid.
  - `sport`: `match` is a follow keyword (a team, `"NFL: Kansas City Chiefs"`; a league, `"AFL"`; a team's name alone). Since
    4.4.0 (#458) 400 `{error}` (a sentence to show) for one PigTV has no fixtures for: darts, a word that is no team's name in the games or teams stored. The games
    of the official fixtures (C-R's) it follows by competition, side or title in the next 8 days (a Test's days: 72 h), once the guide lists them,
    never a listing no fixture has (#458). Fixtures that cannot be read: those last stored, however old. With fixtures off (`PIGTV_SPORT_FIXTURES=0`) no `sport`, `team` or `game` rule books anything; what was booked stays.
    `noFixtures` (Bool, additive, `sport` rules only): true on an older rule for something with no fixtures, or while they are off: it records nothing, so say so. A match played in a day is recorded once, as a `team` rule's (its rows carry the
    game); a Test, tour event or race weekend on each of its listings until it is over. Before, every Sport event (C-I).
  - `series`: `match` is the programme title, on the channel `sourceId` + `channelId` (bare or composite id; since 1154
    an optional `stableId`, the channel as the client listed it, decides instead of `channelId`; 400 when it is gone). Every airing
    in the guide (7 days); `newOnly` skips airings the guide flags as previously shown. Episodes are told apart by the
    guide's episode number or subtitle.
  - `team` (0414, #198, D-41 point 11, "Record every game"): `match` a followed team's name and `sport` its catalogue
    sport (required; 400 otherwise). Records the team's games from the fixture (never guide titles, never a replay),
    in the leagues of that sport the rule's maker follows (since 1.16.0 none while they follow none: the rule waits
    until they follow one again; every league for a rule with no maker), each on the channel the guide airs it
    on (since #458 also when the guide uses a nickname, starts it hours early with the pre-game, or lists the only game on
    then without its teams, "AFL: Grand Final"; `game` rules too), once it appears in the next 8 days (72 h before #458). Recordings are kept until deleted (D-42). Rules add `sport`, `createdBy` and
    `createdByName` (who set it, for Recordings). Unfollowing a team does not remove its rule: ask whether to keep it,
    then `DELETE` it if not. Since #409 (no flag), when an account stops following a competition or a whole sport
    (C-U, C-P), the not-yet-started bookings its own team rules made there are cancelled (as Cancel only: never a
    recording under way, a viewer's booking or another account's rule's) and the rule stays; following it again books
    them afresh on the rules' next pass. A booking another enabled rule still wants (another account's team rule on the
    other side of the game) is kept, as that rule's; one waiting for a provider is cancelled until its window has passed.
    Only a booking the rule's pass inserted on 3.14.0 or later is cancelled: bookings made before 3.14.0, or by an
    older build after a rollback, record as before. A booking whose padding was edited, or that won a clash, is still
    cancelled when it is the rule's own; one moved to another channel or programme is no longer the rule's.
  - `game` (0465, #234): `gameId` a C-R card's `id` (400 if malformed or not a known game); records that one game, as
    `team` does its games, once a listing joins it (the next 8 days): Record on a card with no `channels` yet. `match` is
    the game's title from the catalogue (what older clients show; a sent `match` is ignored); the rule carries `gameId`
    and its game's `sport`. One rule per game: a second POST for it answers 200 with the same rule. Its listing is
    judged against the league's whole catalogue (0467). It removes itself 36 h after the game's start (its recording
    stays); since 1147 not while the game is postponed: it waits for the new date, at most 90 days. Since 1042 (#380, additive, no flag) a `game` rule also carries `gameStart` and `gameEnd`: its game's start
    and end (ms) from the catalogue, each null when not known (an end often is), so a client can list a game waiting
    for its listing (`upcoming` 0) at the game's time (Apple 1.4.2's Coming up: "Waiting for a channel"). Since 1043
    (additive) it also carries `waiting` (Bool): true only while the rule is on, has nothing scheduled, has never acted
    (a schedule it made and the viewer cancelled is not made again) and its game is known, still to start and not
    cancelled or postponed. A client lists a game as waiting by `waiting`, never by `upcoming` 0 alone (C-R's
    `recordWhenListed` follows it too since 1043). A POST for a game whose rule is off switches it on; a game the
    collector says is cancelled or postponed answers 400. Other kinds never carry these. Since 1.4.3 (additive, no
    flag) `gameId` may also be a game the catalogue does not hold yet that one of the asking account's followed teams'
    ESPN schedules lists, still to come (a C-Z banner event with `recordable: true`; anything else still answers 400):
    `match` is then its sides ("Crystal Palace v Arsenal"), `gameStart` the schedule's start until the catalogue holds
    the game, and the rule waits (`waiting` true) and fills in, as any `game` rule, once the catalogue and guide reach
    it; it removes itself 36 h after that start. When those schedules do not all answer within the server's deadline
    (a cold read), or since 1146 any of them fails to (an ESPN error, or a football schedule without its games ahead;
    before, 400), the POST answers 503 with `Retry-After` and `{ error }` and saves no rule: try again.
- `PUT /api/recordings/rules/:id` `{enabled?, newOnly?, preBufferMin?, postBufferMin?}` → the rule; 404 unknown.
- `DELETE /api/recordings/rules/:id` → `{success, cancelled}`: its schedules that have not started are cancelled (`cancelled`:
  how many), but for those another rule that is on wants too: they stay, as that rule's. One recording now, and everything
  recorded, stays.
- `recordings/scheduled` rows carry `rule_id` (null for a one-off). Two rules never record the same programme twice.
- **Clashes (0324, additive, no flag; #12, D-28).** An upcoming `recordings/scheduled` row may carry `conflictsWith: [id]`,
  up to ten other schedules it clashes with (more connections at once than the recording limit, or than the providers that have those channels can give;
  with shared ingest on, schedules of one channel share a connection and never clash). Absent when there is none. `POST
  /recordings/schedule` answers with the same field. A `waiting` row's `error` says why it waits (a viewer, "Waiting: another recording is using
  the provider's connection", or "Another recording is using the recording slot."; since 4.2.0 also "Appdata has less than N GB free.", "Appdata is full." or "Appdata cannot be
  written to.": it starts once that is put right, else it is `failed` with "Not recorded. " before that; it used to be
  `failed` at once; and "The channel is missing from the provider's list.", which used to be `failed` at once and is now `missed` with
  "Not recorded. " before it when the channel does not come back in time).
- **Who wins a clash (0410, additive; #12, D-42).** The recording scheduled first wins and keeps the connection: a
  recording already running first (a choice never stops one), then a schedule someone chose, then the earliest made.
  A row that loses carries `beatenBy: [id]` (those that win, at most ten; for the recording limit, and since D-93 for providers too when no linked
  backup has room, or a running recording holds the only ones it can use; and for a due row that waits so that one made first keeps the only
  provider free for both: it starts by itself once another is free, the choice works for it too) and, once due, waits whole (never a part, even after the winner
  ends) with `error` "Clashes with “<title>”, which was scheduled first." (or "which is recording." / "which recorded
  instead." / "which was chosen instead."): `beatenBy` can so name one that has finished and is no longer listed. A client that offers the choice
  names as at risk only those still `scheduled` or `waiting`, and says "Other recordings at the same time may start late or be missed.": the server doesn't name those. If its window passes it is `missed` with "Not recorded. " before that. `POST
  /api/recordings/scheduled/:id/choose` ("Record this one instead") made a schedule that has not started win its
  clashes from then on; retired in 1161, use `/choose/checked` (Checked choice), whose choice has the same effect. Cancelling the winner lets it record.
- **Since 0440 (#217, additive): a sport recording ends with its event.** Every `recordings/scheduled` row (and the
  `POST /recordings/schedule` answer) carries `endsWith: "event" | "guide"` and `stopsAt` (ms: when it stops, as it
  stands now; it moves). `"event"`: the schedule is linked to a fixture game (a "Record every game" rule's game;
  `POST /recordings/schedule` with the optional `gameId`, or by its guide listing: next; else a guide title naming both teams whose play starts within
  90 min of it, of the league the title (or its guide category) names when it names one (0443), never a replay).
  **A client recording from a sport card (C-O/C-R/C-T) sends that card's `id` as `gameId`** (from a sport page's item
  with no card, its `card`, #347): the title join is only the fallback. It then
  stops when the score feed says the game is over, plus its `post_buffer_min`, never before `program_end` +
  `post_buffer_min` (the guide end, still the fallback) and at most 4 h after it; with no answer from the feed in the
  last 15 min it stops at the guide end + `post_buffer_min` as before. While it records past that point because the game
  is still on, the row adds `overrun: true` (re-read the list: the stop rolls on 10 min at a time). `"guide"`: as
  before. Wording: "When it stops: when ESPN says it's over (or the guide end + Finish late)".
- **A booking without `gameId` can end with a game too (#625, additive, no flag).** Its end follows the game, never before its own end, when the guide's listing in that exact channel and slot is of one official game (a match, an F1 or MotoGP session, an IndyCar or
  NASCAR race) and shows it live. Not a replay, a slot two games begin in, a part of the coverage, a Test, race weekend, tournament or
  fight night. The row then has `endsWith: "event"`, in the answer or in the list a little later when the server had to read its event
  list first; a move to another channel looks again. That is all it changes: a guide's words can be a repeat's, so it is not the game's
  booking. `gameId` stays `null` (and `teams`, `league`, `sport`), the start does not follow the game, `post_buffer_min` is Settings'
  usual, and Record on the game's card books the game (201) unless it asks for that very listing, whose booking then becomes the game's.
- **Since #358: a game's usual Finish late is 0.** A schedule made for a game (`POST /recordings/schedule` with a valid
  `gameId`, or a `team`/`game` rule's schedule) with no `postBufferMin` (a rule's null) gets `post_buffer_min` 0: it
  stops when ESPN says the game is over (still never before the guide end). When the score feed can't say at the
  guide end (no fresh answer, or the game gone from the fixture), it stops at the guide end + Settings' Finish late
  instead (a safety net; a final seen later still stops it then; `stopsAt` shows it). Without a game (a keyword `sport` rule, a
  guide programme) the Settings default applies as before; a sent `postBufferMin` always wins. Clients show 0 as "Usual" for a game.
- **The usual padding comes from `GET /api/settings` (#358, Apple 366+).** Any signed-in user may read it (the webhook URL
  is withheld from non-admins). Clients read `defaultPreBufferMin` and `defaultPostBufferMin` to seed Record's Extra time
  steppers and hold the steppers until they are known; an untouched field is never sent, so the server applies its usual.
- **Recordings name their game (#345, additive, no flag).** `GET /api/recordings` rows and `recordings/scheduled` rows carry
  `gameId`: the sport game (a C-R card's `id`) it was made for, else `null` (a guide booking whose end follows a game included, #625). A recording keeps its own copy (every part of it,
  and recordings from before are filled from their schedule once), so it stays after its schedule is dismissed. Decode it as optional.
- **Recordings name their game's sides (since 1031, Apple 1.3.1, additive, no flag).** The same rows also carry `teams`:
  `[{ name, logo }, { name, logo }]`, the game's two sides in its card's competitor order, `logo` a logo-cache path
  (`/api/logo/<key>`, as a card's `competitors[].logo`) or null; `null` for a row with no `gameId`, or a game the server
  never held two sides for (a driver's race, a game pruned before this build saw it). From the score catalogue, else a game
  an older server's fixture read stored (#282); the server keeps a copy (badges included) so it outlives the catalogue's
  8 days, and a badge the feed drops later stays. Clients draw these sides and badges (the
  recording's art) before matching the title against loaded games. Decode it as optional.
  Since 3.15.0 (#448, additive, no flag) a side also carries `color` and `alternateColor` (six lowercase hex, as C-R
  `competitors[]`) only when known, and every row carries `league` (the C-R card's `league`, e.g. "NFL") and `sport` (its
  catalogue sport, e.g. "American football"), each null when unknown (no `gameId`, or a game the server never held).
  Both are kept with the sides, so they outlive the catalogue's 8 days; a race with no two sides has its `league` only
  while the catalogue holds it. Clients draw a recording's team colours, line art and competition from these; decode
  them as optional (an older server sends none, and the card keeps its older look).
- **Cancel only (1.18.0, additive, flag `recordingCancelOnly`).** `POST /api/recordings/scheduled/:id/cancel` cancels
  (or stops) as the DELETE does, but never deletes: a schedule that is `failed` or `missed` answers **409**
  `{ "error": "That recording has already ended.", "code": "ended", "status": "failed" | "missed" }` and nothing changes;
  an unknown id answers **410** `{ error, code: "gone" }`; otherwise the row, as the DELETE answers it. The DELETE is
  unchanged (a failed or missed one is deleted with its failed recordings, 0207: Needs attention's Delete). The Apple
  app from 1.18.0 sends every Cancel / Skip / Stop here (also after its Undo, and replayed later). It is its own route
  so that an older or rolled-back server answers 404 and changes nothing (the app then says the server needs updating).
  Optional body (additive, no flag; an older server ignores it): `{ "notStarted": true, "expect": { sourceId,
  channelItemId, stableId?, programStart } }`. With `notStarted` a schedule that is `recording` answers **409** `code:
  "started"`; with `expect` one that has since moved to another channel or airing (its id stays) answers **409** `code:
  "moved"`; both carry `status`, the schedule's own, and nothing changes. Channels are compared by stable id when both
  have one, else by item id. A malformed body is 400. Send both for a Cancel held behind an Undo, neither for Stop.
- **Checked choice (1.18.0, additive, flag `recordingChooseChecked`).** `POST /api/recordings/scheduled/:id/choose/checked`
  `{ "beatenBy": [ids] }` (required, 400 without) is "Record this one instead" over exactly the winners the viewer was
  asked about: if the current winners differ, nothing is chosen and it answers **409**
  `{ "error": "That clash has changed. Look at it again, then choose.", "code": "clashChanged", "beatenBy": [current] }`;
  not upcoming or unknown: **410** `gone`. The unchecked `POST .../choose` is retired since 1161 (404). The Apple app from 1.18.0 uses the checked route
  (an older server answers 404 and chooses nothing).
- **Cancelling (#347, additive, no flag).** While a cancel (`DELETE /api/recordings/scheduled/:id`) is under way (a
  recording stopping first can take seconds), `GET /api/recordings/scheduled` lists that row with `status: "cancelling"`;
  once the cancel ends it is `cancelled` (gone from the list), a cancel that fails leaves it with its status before, and
  one a server restart interrupted is finished at start-up (`cancelled`, what it recorded kept).
  A cancelling schedule is not active: nothing starts it, `PUT` and `move` answer as for a finished one, a C-R card never
  names it (`recording`). Show it as "Cancelling…" with no actions. Older clients see an unknown status: treat it as not
  active. Since #347 (Codex, Apple batch sign-off) `POST /recordings/schedule` for an airing whose schedule is being
  cancelled (the same game, its airing overlapping; or the same channel and start) makes nothing and answers **409**
  `{ "error": "That recording is still being cancelled. Try again in a moment.", "code": "cancelling", "scheduleId": n }`
  (`n` the schedule being cancelled); show "Cancelling…" for that airing until `GET /recordings/scheduled` no longer
  lists `n` as `cancelling`, then Record works again (a new schedule, 201). Before #347 it made a new schedule at once.
  Older Apple builds
  (before the #347 client) treat this 409 as a generic HTTP failure: they say it failed, not the server's `error` text.
- **One game, one active schedule (#329, additive, no flag).** `POST /recordings/schedule` with a `gameId` that an active
  schedule (`scheduled`, `waiting` or `recording`; household-wide, whoever made it, by hand or by a rule) already has
  makes nothing and answers **200** with that schedule (as a 201 would list it, its own `channel_name`) plus
  `alreadyScheduled: true`; a new schedule is still 201 with no `alreadyScheduled`. A finished, failed, missed or
  cancelled schedule of the game does not count. Asked for without `gameId`, it is always made. Since #347 only an active schedule
  whose airing (the guide slot it was made for: `program_start` to its first `program_end`, never a guide or game
  overrun) overlaps the new one counts: another day of a multi-day match (a cricket
  Test, one `card` for all its days) is its own schedule, the same airing on another channel is still the same. Wording: "Already set to record on
  <channel_name>". **Web, and the Apple client from 1.6.2** (#329, "Record on B instead": in the Record pop-up a
  different channel or quality for a game already scheduled moves the schedule): `POST
  /api/recordings/scheduled/:id/move` `{sourceId, channelItemId, stableId?, channelName?, channelLogo?, programStart, programEnd}`
  (as the schedule route takes them; since 1138 `channelLogo`, there and here, is kept only when it is a logo this server
  has listed, else `channel_logo` is null; any signed-in user, as cancelling) moves a schedule that has not started to
  another channel or airing in one step, keeping its id, game and padding; it becomes a one-off (`rule_id` null) →
  200 the row as `GET /recordings/scheduled` lists it; 400 a bad target; 404 unknown; 409 with `{error}` when it is
  recording ("It is already recording on <channel>; stop it first to record on another channel."), finished, or
  another schedule already has that programme, or (#347) another active schedule of the same game overlaps that airing
  ("This game is already set to record on <channel> at that time."). Nothing changes on an error.
  Since 1080 (additive): `stableId` (string, optional) is the channel's C-I `stableId` as the client listed it; given, the
  move records that channel wherever a lineup sync has listed it since (its current position replaces `channelItemId`),
  and answers 409 with `{error}`, nothing changed, when it is no longer in the lineup; absent, `channelItemId` as before.
  A `stableId` that is not a non-empty string is a 400. The web sends it when the channel has one; Apple 1.6.2 sends stableId.
  Since 1154 (additive) `POST /recordings/schedule` takes the same optional `stableId`, with the same 400; a channel no longer in
  the lineup is a 409 `{error, code: "channel_gone"}` and nothing is made (503 with `Retry-After` while that playlist is
  syncing, for a series rule too: try again). Before, it was ignored and `channelItemId` decided.
  Since 1158 (additive) it also takes an optional `guideId`, the C-I `tvgId` of the listing it was asked on (one stream can be
  listed under several guide ids); not a string is a 400. The schedule's `guide_id` says which listing it was made on, null when
  not known (made before 1158, or nothing said which): match a programme to a schedule by it, never by `channel_item_id`.
  Since 1080 a target airing whose `programEnd` is already past is a 409 ("That airing has already ended. It still records
  on <channel>."), nothing changed.
- C-M since 0439 (#207): a keyword `sport` rule records the best channel whose own airing (C-I channel `start`/`end`)
  is still to start, on that airing's times (as `team` rules since 0417), not the event's merged bounds.
  Since the release after 4.17.2 (additive) a `sport`, `team` or `game` rule also records an airing already on air, before its game begins and until it ends, but only where it would book nothing else (no airing still to come, no booking there before): the
  schedule's `program_start` is then in the past as it is made, and it starts at once, as one a viewer makes on a programme on air.
  Only while nothing else is recorded or due before its end, one at a time: taken back (`cancelled`) if something is booked in its time before it starts, stopped shortly before another
  schedule is due (`completed`, `error` "Stopped early: “<title>” was due to record."); asked for while it is being stopped, `POST /recordings/schedule` answers 409 `cancelling`. A showing listed later is still booked beside it.
  Since D-101 a rule takes a game's home broadcast (C-I `channels`) where one shows it live, in HD or better and without a clash, else the listing
  that starts nearest the game, as before. The booking itself moves (same id, new channel and times), also when that is listed later, or back when
  a booking made since would otherwise be lost.
- **Since 0444 (#49): "Change recording".** `PUT /api/recordings/scheduled/:id` `{preBufferMin?, postBufferMin?}` (any
  signed-in user or paired device, as `DELETE`; whole minutes, 0-60 and 0-180 as a rule's, else 400; a field left out
  is unchanged) → 200 the row as `GET /recordings/scheduled` lists it (with its new `stopsAt`). Not started (`scheduled`,
  `waiting`): both change, and it starts and stops at the new times. `recording`: only `postBufferMin`, and the running
  recording's stop moves at once (shorter or longer); `preBufferMin` in the body, or a stop at or before now, is 409
  `{error}` (stopping now is `DELETE`). A sport schedule's event stop still applies, capped at the new guide end +
  `postBufferMin` + 4 h. 404 when unknown, finished, failed, cancelled or missed. `rule_id` is kept. Change recording
  (Apple 114) shows a row's current `pre_buffer_min` and `post_buffer_min` (whole minutes, always present on `GET
  /recordings/scheduled` rows).
- **What a cancel holds against (0245, 0253, 0254, 0259; not durable identity).** The guide gives no lasting id, so a
  rule decides per evaluation whether a programme is one it has already scheduled (policy accepted by Mark, 25 Oct):
  - *Present:* a schedule of the same title within 15 minutes is that programme (for a series, on its channel: the
    channel's stable identity when the schedule has one, so a playlist reorder does not change it; 0260).
  - *Moved:* a schedule that has not begun (`scheduled`, `waiting`, or `cancelled` by the viewer) and is no longer
    present is the same programme as the nearest same-title one that has no schedule, one to one. A pending one moves
    with it (`program_start`/`program_end` change), also back again (A → B → A). Sport: any channel, within the next
    **72 h** (nothing beyond is paired), a move of any size. Series airings without the guide's episode number or
    subtitle: on the rule's channel, a move of at most **3 h**; further is a new airing. Airings with episode data are
    that episode wherever they move: an episode's schedule is decided by its episode before anything is matched by time
    (0263), and a pending one follows it (0260), unless an airing of it is still at the schedule's time (a repeat is not
    recorded). A schedule belongs to one episode: a repeat or another episode never takes it by time, even while its
    episode is out of the guide (0265, 0268, 0269) - another episode in its slot is then recorded as well. An airing without
    episode data never takes a schedule of an episode that is still in the guide (0260).
  - *Unclear:* a cancel holds only when its pairing is unambiguous: the cancelled schedule has exactly one candidate it
    could be (same title, on its channel for a series, within the move limit and horizon), and that candidate exactly
    one such schedule. Otherwise the ones the cancel might be are **recorded** (the viewer can cancel again); pending
    ones still follow the nearest. This is decided again at every evaluation: a programme an earlier evaluation clearly
    took for the cancelled one is recorded once another same-title programme it might be appears (0260), e.g. a
    rematch within the 72 h, measured from the cancelled schedule's stored time.
  - A schedule already recording (its pre-buffer started) never takes a later programme. Another match of the same
    title beside a scheduled one is recorded too.
  These are heuristics over the guide, not provider identity. A client must not promise more than this.
- Deleting a recording (`DELETE /api/recordings/:id`) while its start is moving to a backup provider (the seconds after
  the first provider refused it) ends that schedule as `cancelled` (0252); nothing is recorded for it afterwards. A
  recording deleted while it is being finished (0257), or prepared or remuxed for native playback (0261)
  leaves nothing of it on the share once the deletion has completed: the deletion stops what is writing for it and waits
  for it before it answers (0264), so it can take a few seconds longer - at most 30 s: a writer stuck on a share that
  stopped answering is left, and what it made is removed when it ends or at the next start (0270). A native-playback request waiting for it then
  fails (`playback?async=1`: 500 `{status: "failed", reason: "file-missing"}`); the recording is 404 from then on.
- A recording's id can go in its first seconds (#549): one found on a stream with wrong sound within 20 s of its start begins again on another
  provider's copy, as a new recording of the same schedule. The old id is then unknown (404, a `DELETE` too, and an error for someone watching it in those seconds) while the schedule goes on recording
  under a new `recording_id`: read it from the schedule or the list again. To stop it, cancel the schedule.
- **Delete unless it is recording (additive, #572).** `DELETE /api/recordings/:id?unlessRecording=true` on a recording that
  is in progress answers **409** `{error, code: "recording"}` and changes nothing. A client whose list may be out of date
  sends it for a delete nobody confirmed as "stop and delete", and shows the recording again on the 409. Any value but
  `false` counts as `true`. With `false`, or without the parameter, a delete stops and removes as before. An older server ignores the parameter, so a client keeps its own checks.
- The Apple client (124) treats a `DELETE` of `recordings/:id`, `recordings/scheduled/:id` or `recordings/rules/:id`
  that answers 404, or 500 with `error` exactly "Recording not found" / "Scheduled recording not found", as already
  done (it replays removals committed before the app was stopped). Keep those texts. Since 0453 (#220) a `DELETE` of
  `recordings/:id` or `recordings/scheduled/:id` that is not there answers **404** with the same `error` text (it was
  500); any other failure stays 500.
- A delete while the recordings share is not answering is refused (0330, #141): 500 `{error: "The recordings folder is
  not responding, so the recording was not deleted. Try again once it is back."}`; the recording stays as it was. (Any
  delete failure was already a 500 with `error`; only the text is new.)

### C-N. Recording artwork. Flag: `recordingArtwork`

`/api/recordings` and `/api/recordings/scheduled` rows carry `image`: the programme's own image from the guide
(XMLTV `<icon>`), as a logo-cache path `/api/logo/<key>` (fetch it like a `logo`, `?size=640` or `?size=full` for a
larger copy), or null when the guide has none. Found when the schedule is made, so it appears for schedules made after
a guide sync on 0220 or later. The image's own address is never listed. Since 0431 every answer that carries a
schedule or recording row has `image` and a logo-cache `channel_logo` the same way (`POST /recordings/schedule`, a
cancel, `choose`, `GET /recordings/active`), never `image_url`. Apple: shown on recording tiles in place of
the channel logo, filling the tile; the channel logo stays the fallback.

---

## 4. Testing client-visible changes

- Client side: contract fixtures in `PigTVTests/ContractChecks.swift` (`sh Tools/test-contracts.sh`, no server), and new
  playback code gets a test in `PigTVTests/RealPlaybackTests.swift` (a fake PigTV API and a real HLS fixture). See the
  client's `AGENTS.md`.
- Server side: `test/api-404.test.js` boots the server and asserts every route in `test/helpers/apple-client-routes.js`
  still resolves; `test/openapi-contract.test.js` checks `api/openapi.yaml` against the routes, both clients' requests and
  the stored answers ([`api/README.md`](../api/README.md)).
- Server log lines while testing a device (`docker logs PigTV 2>&1 | grep -E "viewer|conflict|\[Player\]|\[HLS\]|resolve timing|from=device"`):
  `[HLS] 404 for seg0012.m4s in session …` means the file was gone (session removed, or rotated out); lines ending
  `from=device:<id>` are the client's own.
- Feeds worth knowing: stream **1803789** is a finite ~30-minute file (paced since 0144; a good survival test);
  **1239048** logs harmless `[mp4] Packet duration … out of range` warnings.


### C-O. Sport dashboard foundation. Flag: `sportsDashboard` (0309, experimental; 0313/0315 own-review repairs)

**Server foundation, Apple 59 dashboard slice and web 0317 consumption (locally validated; review/device acceptance pending).** **Since 1161
(server 4.0.0) `GET /api/sports/dashboard` is retired** (404; Apple builds before 193 were its last callers) and the flag is
always false; the card shape below is still the front page's (C-R). The preferences routes require a signed-in user or
valid paired device and answer 404 while the score collector is off, which is only when ESPN fixtures are (`PIGTV_SPORT_FIXTURES=0`; D-87).
**Since 0446 (#49):** `GET`/`PUT /api/sports/preferences` are open whenever `sportFront` is true (the collector
runs), since the front page applies each account's `scoreDelaySeconds`; Settings › Sport (Apple 134) shows
Score delay when `sportFront` or `sportsDashboard` is true.
They answer `Cache-Control: private, no-store`; no shared response cache or client-supplied profile ID is used.

- `GET /api/sports/preferences` → `{avoidSpoilers: boolean, scoreDelaySeconds: integer, revision: integer}`. Defaults:
  false, 90, 0. One row per authenticated user; a paired device uses its approving account. Shared-TV profile switching
  is not implemented. These values persist across server restart/redeploy in the mounted SQLite database.
- `PUT /api/sports/preferences` accepts `revision` and one/both of `avoidSpoilers` (strict boolean), `scoreDelaySeconds`
  (integer 0–300). Success returns the updated object and increments revision. Unknown fields, invalid types or missing
  revision are 400. An outdated revision is 409; re-read before offering to retry. This is self-service for viewers too.
- (Retired in 1161; its projection rules, still used by C-R:) `GET /api/sports/dashboard[?league=NFL]` read stored data without contacting ESPN. It consumes the per-minute cached
  C-I event response and performs parsing, bulk catalog/history reads and projection on a read-only worker, with no
  main-thread reference-path fallback. Each worker job has a 10-second deadline: expiry fails that job, terminates the
  worker and continues queued work on a replacement; success/failure/close clear its timer. Whole-league/category selection is a union: a sport-marked category or a
  whole-league follow includes all games of that league; a team follow narrows it only without a broad selection. Without a league: today in the
  server `TZ` (valid IANA zone; default/fallback Australia/Melbourne), plus ongoing cross-midnight games and retained
  results. Since 0316, pending/unknown cross-midnight cards remain visible through initial buffering or missing scores
  within conservative bounds: 12h generally, or the existing reliable cricket-format window (T20 4.5h, ODI/List-A 9h,
  Test/first-class 120h; unknown format stays 12h). Current matched guide airings also retain neutral cards. Neither
  condition overrides eligible final removal/retention or fabricates scores/live status. With a canonical league: rolling 72 hours, plus ongoing/recent games. Invalid league is 400.
- Response: `{now, timezone, leagues, scope: "today"|"league", hours: null|72, preferences, games:[...]}`. All absolute times are
  epoch milliseconds. Since 0316, `leagues` lists followed canonical leagues even when no catalog/guide games exist;
  clients retain empty named shelves and rolling-72h filters rather than implying the sport was unfollowed. A game has `{id, league, title, start, end, session, circuit, format, competitors, status, freshness,
  observedAt, progress, availability, broadcastStatus, channels, events, canWatch}`. `end`, `session`, `circuit`, `format`
  and `observedAt` may be null. `competitors` are `{id,name,logo}`, plus `abbreviation` (ESPN's team code, `"ARI"`; since 0788, #334, absent when unknown); logos use the existing cached `/api/logo/<key>` route.
  `competitors[].shortName` (1.6.2, build 1075): ESPN short team name; absent when none; client falls back to abbreviation, then name.
  Since 1.19.0 (#425, no shape change) a side's `logo` is ESPN's dark-background variant of the badge where ESPN has one
  (its `/teams` roster, by ESPN team id, or the feed's own `logos`), else the default as before. The same holds for every
  other team badge the server takes from ESPN (rosters, C-R `follows[].logo`, C-U search). Clients still check contrast.
  A side ESPN names with the id and name of its misnamed roster entry (C-U search, #430: the GCFC "Sydney Swans") has
  `logo` null, since its badge is another club's (1.19.0, Codex R2); clients already handle a null `logo`.
  `competitors[].color` and `competitors[].alternateColor` (1.19.0, #421, additive, also on C-R cards): ESPN's team
  colours as six lower-case hex digits without `#` (`"97233f"`); each absent when ESPN gives none. Raw brand colours:
  a client darkens or mixes them before drawing text over them.
  Since 1.4.0 a card may carry `stage`: the game's stage in ESPN's words (`"Round 20"`, `"3rd Test"`, a cup's
  `"Semifinals - 1st Leg"`), absent when ESPN gives none (C-Z's `stage` rules).
  Since 1.4.3 (O4, additive, no flag) every card carries `venue`: `{ name ("Lambeau Field"), city ("Green Bay") | null }`
  from ESPN's scoreboard, or null when ESPN names none (a guide-only card, a feed with no venue, a game stored before);
  and a competitor may carry `record`: ESPN's overall record string as ESPN words it (`"7-6"`, `"5-2-3"`; its `total`
  entry, else its first), absent when ESPN gives none (never one made up, never `"0-0"` of ours). `record` is absent
  for an account that avoids spoilers (`avoidSpoilers`; C-R: the household's `spoilerFree`), on a card whose result is
  withheld (C-R's recordings rule), and while the card is behind a final the server has already seen or its state is
  not known (ESPN's record counts the game once it ends); and on every card of a side with any such held result (a
  final under the score delay, or any recording of its games not fully watched, whatever its age or whether its card
  is listed), since the record counts all its games. Under C-R, an unwatched or partial sport recording whose sides the
  server cannot tell (no game id, or a game it no longer holds) leaves `record` off every card until it is watched. Clients show it as given and need no spoiler check of their own.
  F1 competitors are empty: its title/session/circuit identify the event; it never carries positions, scores or timing.
- Source-qualified game IDs remain stable across score updates; they are not playback handles. `events` contains
  matched C-I `{id,start,end}` references for the existing details/record workflow. `channels` uses C-I's channel shape,
  with current broadcasts first and otherwise future choices. Preserve `stableId`; never fall back to stored `pos_N`.
  `canWatch` is true only for a current eligible airing. It does not reserve a provider slot; use the normal resolve
  flow, which can refuse admission or a vanished channel. No new recording endpoint or playback strategy exists.
- `status`: `scheduled`, `live` (confirmed by the delayed source state), `break`, `suspended`, `postponed`, `cancelled`,
  `finished`, `unknown`. A break may include an allowlisted `breakLabel`. `broadcastStatus`: `on-tv`, `scheduled`,
  `unavailable`; **on TV does not establish live play**. `availability`: `matched`, `unmatched` (no unambiguous join),
  `unavailable` (a known airing is not currently eligible). No provider probing is performed to populate a card.
  Since 0548 (#272) one reading of ESPN's status serves C-O and every sport page; the words are unchanged. Rare raw statuses
  now read: ESPN's detail line saying "HT" or "Delayed" while its status words do not is a `break` (was `live`); a pause word
  with no ESPN state at all is `unknown` (was `break`).
- `freshness`: `buffering` until an old-enough snapshot exists, `fresh` when eligible, `stale` after the configured
  delay plus two minutes of observation age. Stale/unknown progress is `{}`; never animate a clock locally. A known
  future scheduled event retains its scheduled label between the slower catalog polls. Observation age is receipt
  age, not proof of upstream freshness or video alignment. Since 0464 (#235) a final from today (the front page's,
  `keepFinishedToday`) is `fresh` with its result however long ago it was read: a result does not change. Since #343 so is
  any final that is listed at all (a league page's or `/dashboard`'s, during its result hour), and the NFL and league pages
  keep a final's own score when the collector's snapshot has none.
- A complete observed snapshot becomes eligible at `observedAt + scoreDelaySeconds * 1000`. Scores, clock, period,
  breaks and final status come from that snapshot together. `progress` contains available clock/period, MLB half-inning,
  or cricket day/overs. No missing clock, base situation, innings score or 0–0 is fabricated. With `avoidSpoilers`
  true, football (EPL/FA Cup/UEFA/Championship) progress never carries `period` 5 or above: a shoot-out reveals a draw,
  so penalties are omitted (extra-time periods and the clock remain). Clients must not label penalties when hidden.
- With scores enabled, `scores` is a two-element display-string array when available; optional `situation` carries
  validated sport-specific fields. **Both fields are absent when `avoidSpoilers` is true, or data is unavailable/stale.**
  No winner/leader, raw status prose, source headlines or raw aliases are returned. Clients must also keep event details,
  accessibility and any old cached content spoiler-safe. Apple 59 uses only the projected card fields in dashboard
  cards/details/menus, with no raw C-I aliases or result prose.
- A result is retained for one hour after its observed final transition becomes eligible. Initially discovered historic
  finals have no observed transition and are excluded once final data is eligible. Repeated final polls do not restart
  the hour. Completion changes every score-derived broadcast/action field only when that same delayed snapshot is eligible;
  an undelayed final must not reveal itself through channels, availability or Watch. Current guide airing bounds still
  apply independently, and clients revalidate the airing at selection. Final-transition retention is carried in each
  snapshot, including after a newer correction; existing 0309 history is upgraded before the worker reads it.
  Last-known state survives pruning. A first-seen historic final intentionally buffers as unknown until eligibility,
  then disappears because no trustworthy completion transition was observed; no recent-result hour is fabricated.
- Since 0386 (#191, additive): **a game that overruns its guide slot keeps its channels.** While the card's own projected
  `status` (the delayed, eligible, fresh snapshot) is `live`, `break` or `suspended`, a channel whose matched airing of
  that game ended (its `end` <= now) no more than 4 hours ago is still listed, with `overrun: true` and, where channel
  times are sent (C-R), `end` = now + 10 minutes (`start` unchanged); each refresh rolls it on. `canWatch`,
  `broadcastStatus: "on-tv"` and `availability: "matched"` follow. Stale, unknown, scheduled or finished cards, and
  airings that did not join the game, are never extended, so Watch goes within 10 minutes of the feed saying anything
  but ongoing. Ended airings are not added to `events`. C-I's own answer is unchanged (it still drops ended events).
  The sport pages (C-P, C-Q, C-S) extend only while their status comes from an ESPN answer at most 15 minutes old.
- Since 0423 (#203, D-42 point 5, additive): **coverage before play.** A card whose projected `status` is `scheduled`,
  whose `start` is at most 30 minutes away, and one of whose matched airings is on a channel whose own airing (C-I
  channel `start`/`end`) has begun and not ended carries `onAir: true`. `status` stays `scheduled` and `start` is
  unchanged (the play start); `canWatch`/`broadcastStatus` follow the airing as before. Every sport. Absent otherwise.

Since 0552 (#272) the collector is also where C-I's live/replay classification takes ESPN's games from (the 30-minute
fixture refresh only keeps rosters); C-I's answers are
unchanged. At most 12 public ESPN network attempts per 30-second tick across
all dashboard sources/dates, with two in flight, including dated cricket discovery. Known in-play/near-start source
dates poll at 30 seconds, including the date whose scoreboard actually listed the game (ESPN groups by US Eastern
date, so a game after 00:00Z is usually listed under the previous UTC date); other catalog dates use 15 minutes and budget-deferred work rotates through later ticks.
Three request slots are reserved for eligible least-recent non-hot work, including dated discovery, so busy sources
cannot indefinitely starve future catalogs; unused capacity can serve either lane. A shared
429/5xx cooldown (since #531 a 5xx pauses only the ESPN address that gave it, and the other is asked) also pauses fixture requests, the sport page builders and every other ESPN request (one fetch since 0547). Deferred leagues are not marked as failed and a coalesced pass retries
after the cooldown (cancelled if another successful pass already completed).
Catalog/history writes are batched once per tick, retaining each response's observation timestamp. Cricket endDate
hints are not treated as actual match ends; joins use format-bounded windows and retain ambiguous ties as unmatched. Failure leaves catalog/history
intact and does not label old cached data as newly observed. History keeps a 15-minute window plus, per game, the last-known
snapshot and the newest snapshot at or before now − 300 s (the maximum delay), so a slowly polled game stays eligible
(and stale) rather than buffering, and a pruned final cannot regain Watch; catalog entries expire after eight days without a recent observation.
Since 0549 (#272) history holds a row per change of a game's snapshot (and per answer after more than two minutes of
silence), not per fetch; an unchanged answer moves only the game's last-confirmed time. A card's `observedAt` is its
snapshot's last confirmation at or before the delayed time (up to one poll later than before, never past it); what is
shown and its `freshness` are unchanged. New tables are
`sports_dashboard_catalog`, `sports_score_history`, `sports_user_preferences`. F1 is session-only; AFL goals/behinds
summary enrichment and richer optional situations are not promised by this first server slice. Since 0316, unmatched C-I event listings also produce `guide:<event-id>` cards with `dataSource: "guide"`,
empty competitors/progress, no scores/situation, and `freshness: "unavailable"`. Their state is scheduled or unknown;
an eligible current airing says ON TV NOW, never confirmed LIVE. Replays/shows/placeholders and expired listings are
excluded. Catalog candidates suppress same-window duplicates (including ambiguous joins and finals); uncertain later
windows follow the guard below. Unknown-format cricket identities within five days retain an explicitly unmatched guide listing without channels.
A later-day game and a same-team rematch cannot be distinguished safely: a possible duplicate remains visible,
and fallback never widens the 12-hour playback join.
With spoilers hidden, untrusted guide titles become `<league> · Guide event`; team names are unavailable for these
cards until catalog matching succeeds. Guide-only events retain their C-I references and safe channel projection.
The Apple/web UI, real-feed matching/clock acceptance and adversarial review remain delivery work.


#### Apple 59 C-O consumption (local slice; review/device acceptance pending)

- Capability absent or a dashboard 404 retains ordinary C-I Sports. Home remains C-I. Server 0316 supplies empty
  followed-league shelves and guide fallback; 0315 responses without `leagues` still decode. League filters retain
  rolling 72h schedules and configured team-follow selection. Unknown guide categories remain visible shelves;
  only canonical leagues are offered as API filters.
- One ephemeral dashboard model per authenticated BrowseModel/APIClient; require an established account ID (including
  the approving account after pairing). No scores or preferences are persisted on the device. Render only a complete
  response containing preferences and its delayed game fields. Never extrapolate game clocks or inspect undelayed finals.
- Visible dashboards/details/settings refresh every 20s (<=30s is still a device acceptance target). Clear scores before
  foreground revalidation, on background, scope change, save, and load failure. Generation checks reject late responses;
  background loads are suppressed. Conflicts re-read current settings and require a new user choice, never blind retry.
  Existing open recording sheets mask captured content immediately, then close when projection becomes unavailable
  or preference revision changes.
- Seven sport families display available neutral period/clock/inning/overs/session fields. AFL shows basic point totals;
  goals/behinds remain absent. NFL down/distance/yard-line and MLB count/outs/bases are optional. F1 has no positions,
  timing or scores. Missing logos use names; only `/api/logo/` competitor assets enter the existing artwork cache.
  Accessibility uses the same visible projected fields; hidden scores and situation fields have no alternate labels.
- Select/watch/record/record-rule/channel actions fetch a new dashboard and use only its current matching airing/channel
  identities; a missing selected stable channel never falls back to a different stored position. Finals/cancelled/
  postponed/expired airings refuse playback. A monotonic round-trip bound ages **airing eligibility only**, so an airing
  expiring in transit cannot tune unrelated TV. Displayed delayed scores/clocks never tick locally. Preferred channel is
  the fresh server order. Provider resolve/admission remains the existing flow; no focus/render warm or provider probe.
- Recording/rule actions re-read matched C-I event references and associate the selected stable channel with its own
  airing window, rather than taking the first game's airing. Only the C-O projected title enters the recording sheet;
  raw C-I result prose/aliases stay hidden. Existing C-I/recording routes are already in `APPLE_CLIENT_ROUTES`.
- A separate visible 20s activity task refreshes existing recording marks through the coalesced/staleness-gated library
  loader; a slow recording-list read does not hold up score/preference polling. No recording writer or playback engine
  changes belong to this slice, and background/unknown-account checks suppress activity reads.
- Long press offers projected event details, channels and existing recording actions; touch also has a visible options
  button. Upcoming watch waits while foreground, revalidates again on wake and cancels on background. Close details before
  presenting playback or a recording sheet. Recording APIs and rules semantics are unchanged.
- Initial shelf order is server live/upcoming/recent order; subsequent score/status updates retain card identity/order.
  Cards reserve a uniform size within a sport (including missing-data, hidden-score and expiry states); labelled
  shelves name the sport, while cards show only status. Compact cards omit the redundant “Total points” label and
  show one timing row: current available progress, otherwise scheduled start in the server zone. Yellow/red availability
  icons occupy the top corner; explicit meanings remain in accessibility and details. Recording stays separately labelled.
  Details retain league context.
  An expired focused ID gets a neutral unavailable placeholder until focus moves, never a cached score or watch action.
  Actual remote-focus behavior, two-device sync, touch layout and every sport/edge fixture still require device acceptance.


0316 matching guard: a later guide window after an eligible observed final is retained as an explicitly unmatched
listing with no playback channels until the new game is unambiguous in the catalog. If a historic final has no observed
transition, a different later-starting guide window is also retained as uncertain; this may be a possible duplicate,
so it cannot tune. The catalog final's retention/removal is unchanged. Only the selected delayed completion participates,
never a current raw final or an endDate envelope. Actual airing eligibility is recomputed from start/end at request time:
C-I's per-minute `live` bit is not authoritative at a boundary. These airing bounds do not establish LIVE sport play.

#### Web Sport section: one page, on C-R and C-AC

- The web's Sport is one page: `sports/front` (C-R) for its live and coming games, `/api/recordings` for Catch up,
  `sports/upcoming` (C-AC) for Upcoming, and `sports/pages/preferences` for Hide scores. It has no sport pages, so it no
  longer reads `sports/pages/f1`, `nfl`, `cricket`, `events` or `league/:l`; the Apple apps do.
- Hidden scores: hidden is the OR of the preference's `spoilerFree` and the answer's; an unknown or failed read counts
  as hidden. With scores hidden no score, result, standing, position or result word is put in the page or its
  accessibility tree; a refresh redraws the cached answer hidden as soon as its preference read says hidden, fails or is
  unknown, and shows scores only from a refresh whose own answers both arrived.
- Recording from Sport uses the record window (one game, or its rule while it waits for a listing); team rules are made in
  Settings › Sport. Nothing new on the server.

#### Apple 60 mobile adaptation (local checks pass; device acceptance pending)

The same C-O models/actions render on iPhone/iPad. Dashboard cards use available viewport width (300pt compact,
360pt regular, up to 480pt for accessibility text, capped to the viewport), with equal scaled height within a sport.
Controls stack when space is limited; mobile detail/settings padding is 20pt. Visible More options has an event-specific
accessibility label and accompanies touch-and-hold. tvOS card geometry remains 380pt wide. No API route/shape changes.

#### Apple 61 refinements (local checks pass; no API shape/route change)

- Dashboard badges consume existing optional `source_id`, `channel_item_id`, `channel_stable_id` on scheduled-recording
  rows. Match source/stable identity across renames/reorders; missing identity gives no guessed badge and a stable
  mismatch never falls back to position/name. Ordinary Guide's existing name-based marks are unchanged.
- tvOS heights are stable per sport family (320pt AFL/NBA/football, 372pt NFL/MLB, 352pt Cricket/F1, 304pt other guide
  categories), scaled for text. Long press opens the current action/details cover directly. Only explicit Watch/record
  choices can acquire resources through the existing revalidation/admission flow.
- Presets 0/30/60/90/120/180/300 plus +/-10 controls retain remote focus during save. The ephemeral pending draft holds
  preference values only, never scores, and is displayed only while saving. Background/account replacement closes the
  cover; unknown/offline states hide controls until validated. A stale visible revision refuses a write rather than
  borrowing a newer polled revision. Server conflict handling remains reread + explicit user choice.

#### Apple 62–63 repairs (local checks pass; no API shape/route change)

- Details actions (Watch, Record, rules) revalidate while the details are still shown, then close and act. Opening or
  returning from details no longer clears the dashboard; scores are still cleared on background, scope change, save and
  failure. Only background/active scene changes act (inactive no longer closes covers or cancels a scheduled watch).
- Watch, card select and "Watch when it starts" also read C-I and require the selected channel's own airing, current on
  a clock aged through both requests. A scheduled watch waits for that airing's start and re-arms (at most three times)
  while the server still places it in the future. A Record/rule result is refused if the preference revision changed
  during the C-I read, and the record sheet is checked against the revision of the snapshot it came from.

### C-P. Sport pages: Formula 1. Flag: `sportPages` (0340, #21)

One page per sport (PRODUCT.md › Sport, D-33); Formula 1 first. Built from ESPN's free F1 feeds on demand (cached 10 min
on a race weekend, 1 h otherwise; nothing is fetched unless the page is asked for) and PigTV's own C-I sport events.

- `GET /api/sports/pages/f1` (any user) → `{ available, updatedAt, weekend, results, standings }`
  - `available: false` (and nothing else) until the first fetch has answered, or when ESPN cannot be reached and
    nothing is cached; a later request has it. Fields the feed does not give are `null`, never guessed.
  - `weekend`: the current race weekend (from Friday's first session until a day after its race), else the next one:
    `{ round, rounds, name, circuit, city, country, phase, info, sessions }`.
    - `phase`: `"before"` (no session has started) | `"during"` | `"after"` (the race has finished).
    - `info`: `{ length, laps, turns, lapRecord, lapRecordYear, map }` from the circuit's own data: `length` is text
      ("4.304 km"), `lapRecord` text ("1:17.774"), `map` a logo-cache path or null (since 0424 with its size, below).
    - `sessions[]`: `{ id, name, start, end, status, top, channels }` in order. `id`: `practice 1` | `practice 2` |
      `practice 3` | `sprint qualifying` | `sprint` | `qualifying` | `race` (C-I's session ids); `name` its label
      ("Practice 1"); `start`/`end` ms (`end` estimated when ESPN has none); `status` `scheduled` | `live` | `done`.
      `top` (done only): `{ kind: "fastest" | "pole" | "winner", driver }`. `channels`: C-I's channel objects for that
      session's airing (each with its own `start`/`end`, 0337), best first; `[]` until the guide carries it.
  - `results`: `{ kind, title, date, rows }` or null. During a weekend after qualifying, `kind: "grid"` (qualifying's
    order, `title` "Starting grid · Qualifying"); otherwise `kind: "race"` for the last finished race (`title` "Last race
    · <GP>"). `rows` (top 10): `{ pos, driver, team, teamColor, points }` (`points` the awarded points when ESPN gives
    them with the results, else null: today always null, never a guessed scale, 0343; `teamColor` hex "00D2BE" or null).
  - `standings`: `{ afterRound, drivers, constructors }` or null; each list the top 10: `{ pos, name, team, teamColor,
    points }`. A driver's `team` is the car ESPN lists for them in the newest finished session (null if unknown); a
    constructor's `team` is null and `teamColor` its colour. Names are the race's own, without the title sponsor.
- Spoilers are the client's: the server always sends results, `top` and standings; with the global spoiler-free switch
  on, the client hides them (PRODUCT.md › Sport). Watch/Record on a session use its channel's own times (C-I, #20).
- Since 0386 (#191): a `live` session's channels keep an airing that ended up to 4 h ago, `overrun: true`, as C-O.
- Since 0548 (#272, the one ESPN status reading; the words are unchanged): a postponed or cancelled session is `done` (it
  was `scheduled` when ESPN's state said pre). A suspended session is `live` while ESPN's state says in play, and `done`
  when ESPN's state says post (to be resumed another day: not being played; 0554, as before 0548).
- Since #297 (no field or word changes): a session's `status` is the score collector's for the asking account, with
  its score delay (C-O `scoreDelaySeconds`), so it changes when the front page's (C-R) card for the session does, wherever
  the collector holds a fresh snapshot; elsewhere it is the page's own read as before. A session is `done` only with its
  `top` and results: one the collector has seen finish keeps its previous status until the page's own read has the
  result (renewed at once). While the account's delayed view is behind the page's read, the session shows the delayed
  status without `top`, `results` is null when it is that session's (the race's, or the grid from qualifying),
  `standings` is null when it is the race or the sprint (the table may count its points), and `phase` follows the
  statuses shown.
- Since 0424 (#201): `info.map` is the whole path to fetch as given, `/api/logo/<key>?size=3840`: ESPN's circuit SVG
  drawn by the server to a PNG 3840 px wide on a transparent background (ESPN's own JPEG is 320 px; without an SVG,
  that raster, never upscaled). Additive `info.mapDark`: the same for ESPN's dark-theme map, or null. A map the server
  cannot draw answers 404 (show no map). The logo cache's `?size=3840` (at most 3840 px wide; an SVG drawn to PNG) is
  available for any registered key; the other sizes are unchanged.
- Since 0422 (#202, additive): `drivers`, the whole current grid to follow a driver from: every car in the newest
  finished session (this weekend's qualifying once done, else the last race), `[{ name, team, teamColor }]` in a
  neutral order (by `team`, then `name`; an unknown `team` null and last), never the standings' order (#164). Null or
  absent when unknown (an older server): fall back to the standings and results.
- Since 0423 (#203, D-42 point 5, additive): a `scheduled` session whose start is at most 30 min away while one of its
  `channels` is on air (that channel's own `start` passed, `end` not) carries `onAir: true`; `start` and `status` are
  unchanged. Show it with the live dot and Watch, worded "On air · starts 3:10", never as a result.
- Since 0346 (#68, #67): `GET /api/sports/pages/preferences` (any user) → `{ spoilerFree, following: { F1 } }`, one
  for the whole household (every account and device; D-37). `PUT` the same path (any user) with `spoilerFree`
  (strict boolean) and/or `following: { F1: name | null }` (a driver's name as the page gives it, ≤ 80 characters);
  answered the whole object (the `PUT` is retired since 1161: C-U). Anything else was 400 and changes nothing. A 404 (an older server) means the defaults
  (`false`, nobody), kept on the device. The C-O dashboard's own `avoidSpoilers` is separate until Live now is
  reassessed.
- Apple (74–78): Sport tab → "Sport pages" → Formula 1. A session is played, recorded and waited for as a C-I event on
  its channels' own times; spoiler content stays hidden until the preferences are known. Since Apple 74 every C-I
  Watch/Record uses the chosen channel's `start`/`end` (#20). Since #278 the app only reads this route (`GET`): its
  Hide scores chip saves through `PUT /api/sports/follows` (C-U) and the app keeps no device copy.
- Which programmes count as a session's `channels` (no shape change): an F1 event naming the
  session, on an airing covering its start; one naming another Grand Prix's place (a known place, or
  another race of the season's calendar) is not offered, one naming no place ("Formula 1: Qualifying") is.
- Since #347 (additive, no flag): each `sessions[]` entry carries `card`, its C-R card id (`espn:racing/f1:<ESPN competition
  id>`), or null when ESPN gives the session none. Record sends it as `gameId`; a finished session's recording is found by
  it (C-R › #347).

### C-Q. Sport pages: NFL. Flag: `sportPageNfl` (0379, #21)

The NFL page (mock-up "NFL · Apple TV", DESIGN.md › Sport pages), built like C-P from ESPN's free NFL feeds on demand
(kept 2 min while a game is on, 10 min on a game day, 1 h otherwise; nothing is fetched until the page is asked for).

- `GET /api/sports/pages/nfl` (any user) → `{ available, updatedAt, season, weeks, teams, standings }`
  - `available: false` (and nothing else) until the first fetch has answered, or when ESPN cannot be reached and nothing
    is cached. Fields the feed does not give are `null`, never guessed.
  - `season`: `{ year, type }`, `type` `"preseason"` | `"regular"` | `"postseason"`.
  - `weeks[]`: the week before the current one (when there is one) then the current one, in order: `{ number, label
    ("Week 8"), current, byes: [abbr], games }`. The page opens on the `current` week.
  - `games[]` by kick-off: `{ id, start (ms), status, detail, home, away, situation, broadcasts, channels }`. `status`:
    `scheduled` | `live` | `done`. `detail`: null before kick-off, `"Q1 5:54"` / `"OT 2:10"` / `"Halftime"` while live,
    `"Final"` or `"Final · OT"` after. `home`/`away`: `{ abbr, score, record }` (`score` is ESPN's, 0 before kick-off:
    show the time then). `situation` (live only, else null): `{ downDistance ("3rd & 8 at CAR 12"), possession (abbr),
    redZone }`. `broadcasts`: the US networks' names. `channels`: C-I's channel objects for that game's airing (each with
    its own `start`/`end`), best first; `[]` until the guide carries it.
  - `teams`: by abbreviation, `{ abbr, name ("Packers"), full, location, color (hex or null), logo (a logo-cache path
    or null) }`, every team in the games and standings.
  - `standings`: `{ divisions: [{ name ("AFC East"), conference ("AFC" | "NFC"), teams: [{ abbr, wins, losses, ties,
    record ("5-1"), seed, streak ("W2"), pointsFor, pointsAgainst }] }] }` in ESPN's division order, or null; a
    division's `teams` are in standing order (win %, a tie half a win, then `seed`, then name; 1.4.3), not the feed's. The
    Conference view orders a conference by `seed`; Overall orders all 32 by win share.
- Spoilers are the client's, as C-P: with the household's spoiler-free switch on, scores, `detail` after kick-off,
  `situation`, records, seeds and streaks are hidden. Watch/Record use a channel's own times (C-I, #20).
- Since 0386 (#191): a `live` game's channels keep an airing that ended up to 4 h ago, `overrun: true`, as C-O.
- Since 0548 (#272, the one ESPN status reading; the `status` words are unchanged): a postponed or cancelled game is `done`
  with `detail` `"Postponed"` or `"Cancelled"`, never `"Final"` (before, `"Final"`, or `scheduled` when ESPN's state said
  pre); a game suspended in play (ESPN state in) is `live`, one ESPN has put in state post (resumed another day) is `done`
  with `detail` `"Suspended"` (0554; before 0548 `done`, `"Final"`); a game ESPN marks completed is `done`.
- Since 0379 the preferences (C-P) carry `following.NFL`: a team abbreviation ("GB") or null, the household's. `PUT`
  takes it like `F1` (≤ 80 characters); a server before 0379 answers 400 to it, so send it only with this flag.
- Which programmes count as a game's `channels` (no shape change): the front page's rule (C-R), so the title must name both
  teams (by name or code); one naming a single team ("Rams Game Day Live") or only the cities is not offered.
- Since #347 (additive, no flag): each `games[]` entry carries `card`, its C-R card id (`espn:football/nfl:<ESPN id>`).
  Record sends it as `gameId`; a finished game's recording is found by it (C-R › #347).

### C-R. The Sport front page. Flag: `sportFront` (0381, #21, D-39)

What the Sport tab opens on (mock-up "Blend 1", DESIGN.md › Sport pages): the household's followed sports as tiles, a
hero band (the hero on the left, the followed teams and drivers as a flip list on the right), then a rail per followed
sport. Built from the C-O score catalog (its collector now runs whenever ESPN fixtures are on,
D-87) and C-I's guide events. The legacy C-O routes and `features.sportsDashboard` kept their old flag until 1161 retired
the route.

- `GET /api/sports/front` (any user) → `{ now, timezone, spoilerFree, scores, sports, follows, hero, rails, games }`
  - `scores`: `"fresh"` (at least one score card is current) | `"stale"` (cards exist, none current) | `"unavailable"`
    (no score data at all: the page says so once; since 0390 there are then no cards, #194).
  - `sports[]`, in the household's order: `{ league, live (count), next: { gameId, start } | null, line }`; `line`
    is `"live"` | `"next"` | `"quiet"` (the client words it: "Race live", "2 live", a start time, "Nothing scheduled").
  - `follows[]`, one per followed team or driver (order: the 0427 and 0433 bullets below): `{ league, name, logo, state,
    gameId, start }`; `state` `"live"` | `"next"` | `"none"`; `logo` the competitor's logo-cache path or null (drivers: null).
  - Since 1131 (3.16.0, #463, additive, no flag): each follow also carries `competitionLogo`: its `league`'s logo as a
    logo-cache path (as a card's `competitionLogo`), or `null` when none is known (always present). The follow's card's,
    else any card of the league's, else F1's series logo or the logo a stored game of the league kept (so an F1 driver
    has it with no race in range). Clients draw it for a favourite with no `logo` before any art of their own; older
    clients ignore it.
  - Since 1006: a multi-day cricket match (Test, first-class) between days, which the collector draws `unknown` once
    stale, counts as next up: `sports[].next.start`, a follow's `start` (`state: "next"`) and the hero's `follow-next` are its
    next day's start (the first day's hour), or `now` while the day's play may still be on; never past its last day.
  - Since 1085 (order only, no shape change): a multi-day match at stumps (`status: "break"`, `breakLabel: "Stumps"`,
    which ESPN keeps "in" play overnight) is not playing now for the `follows[]` order or the hero: its follow reads
    `state: "next"` with `start` the next day's first ball, and the hero's `follow-live`/`league-live` skip it. During
    play (live, or Lunch/Tea) it leads as before. Its card, `sports[].live` and the rails' live-first order are unchanged.
    A stale (`unknown`) multi-day match inside a day's play window has `start` that day's first ball, never the time of
    the answer; a day that is due but unconfirmed (stale, or stumps still showing after the first ball) ranks after every
    start still to come. Clients: a hero at stumps is not kept as under way (web and Apple 1.12.1 hold it no longer).
  - `hero`: `{ reason, followIndex, gameId }`. `reason`: `"follow-live"` (a follow is live; the one closest to
    finishing wins a tie: the card's `end`, else its start plus a typical duration for the sport) | `"league-live"` (a live game in the highest-ranked followed sport) | `"follow-next"` (the
    next start for a follow) | `"none"` (`"guide"` is no longer sent since 0390, #194). The client keeps
    the hero until its event ends unless a follow goes live, and lets a long press on any card make it the hero.
  - `rails[]`, in the household's order: `{ league, gameIds }`: live first (earliest start first), then today's finished
    games (results), then upcoming by start. Upcoming games reach 72 hours ahead (the collector's horizon), except a
    league's next round (since 0433, below): a follow with no game in either has `state: "none"` and the client says so
    ("Nothing in the next three days").
  - `games[]`: C-O cards (each once; rails, follows and the hero point at ids), with additive `followed` (boolean) and
    per-channel `start`/`end` on `channels[]`. Finished games from today are kept (status `finished`) so the page can
    show results. With the household's `spoilerFree` on, no card carries `scores` or `situation`, and `progress` keeps
    only neutral fields, as C-O does for `avoidSpoilers`. Since 0386 (#191) a live card past its guide slot keeps its
    channels, `overrun: true` with `end` rolled on, as C-O. Since 0493 (#249, additive) a followed game of two sides
    carries `followedSides`: the competitor indices the household follows (`[1]`, or `[0, 1]`), matched as `followed`
    is (names, aliases, abbreviations); absent for a driver or a game with no followed side. Clients star those sides.
- Badges: `competitors[].logo` is a logo-cache path when the feed has one; the client shows it beside every score and
  team name, the monogram disc only as a fallback. `competitors[].abbreviation` (C-O, #334) is the team code a score bug
  shows; absent when unknown, when a client uses the name's first three letters. A card's `venue` and
  `competitors[].record` are C-O's (1.4.3, O4: the record absent when spoiler-free or the result withheld). The hero band's backdrop is the F1 circuit map (C-P `info.map`) for a
  race, else the hero team's badge, faded.
- Since 1.14.0 (build 1089, additive, no flag): every card carries `competitionLogo`: the logo of the game's competition,
  league, tour or series as an opaque logo-cache path (`/api/logo/<key>`, as `competitors[].logo`), or `null` when none is
  known (always present). ESPN's competition logo from the scoreboard the game came from (the default light one); F1 always
  its series logo (C-Z's). Null for the leagues with their own feed (AFLW, NRLW, netball, MotoGP, Supercars) and for a game
  known only from a team's schedule, never yet from a scoreboard. Clients draw it on cards without team badges
  (F1, UFC, tennis, golf); older clients ignore it. C-O `/dashboard` does not carry it.
- Following (0381): `GET/PUT /api/sports/pages/preferences` becomes `{ spoilerFree, sports: [league, …], teams: {
  [league]: [name, …] }, following: { F1, NFL } }`. `sports` is the ordered list of followed sports (canonical league
  names, at most 20); `teams[league]` the followed teams or drivers inside a followed sport (at most 10 names of at most
  80 characters each; a league not in `sports` is a 400). `following` is kept as a derived view (`teams[page][0]` or
  null) and writing it still worked until 1161 retired the `PUT` (404): save through C-U `PUT /api/sports/follows`. On the first read after 0381 the server derives `sports` and `teams` from the admin
  follow list ("NFL", "NFL: Green Bay Packers") once. The follow list and sport categories still decide which guide
  programmes are sport (C-I); the household's `sports` also decide which leagues the collector fetches.
- Since 0423 (#203, D-42 point 5): a card with `onAir: true` (C-O) counts among live on the front page: in
  `sports[].live` (and so `line: "live"`), `follows[].state`, the hero's `follow-live`/`league-live`, and the rails' live-first order (its
  league moves up; it sorts with the live cards). Its `status` stays `scheduled`: the client words it "On air · starts
  3:10" with the live dot and Watch, never as a result. A follow whose game or session is on air reads `state: "live"`.
- Since 0390 (#194, D-41) every card is a fixture's game: a guide listing never becomes a card (no `guide:` ids,
  `dataSource: "guide"`); the guide only adds channels. A game whose airing the join cannot match has `channels: []`
  (the client says "No TV listing found"). The legacy C-O `/dashboard` is unchanged.
- Since 0427 (D-43 points 3 and 5): `sports[]` and `follows[]` keep the account's order, but whatever is playing now
  moves to the top until it ends: a `sports[]` entry with `live` > 0, a `follows[]` entry with `state: "live"` (a card
  `live`, `break`, `suspended` or `onAir`). Each part, playing and not, stays in the account's order. `hero.followIndex`
  points into the reordered `follows[]`. Draw both lists in the order sent (the banner's list on the front page and a
  sport page's leagues); the sport tiles are gone (D-43 point 5). Replaces C-U's "`sports[]` keeps the account's order".
- Since 0434 (#215): `follows[]` no longer keeps the account's order. Those playing now (`state: "live"`) still come
  first, in the account's order; then every `"next"` follow by its `start`, soonest first; then the `"none"` ones. Equal
  starts and the `"none"` group go by name (case-insensitive). `sports[]` is unchanged (the account's order, playing now
  first), and `hero.followIndex` points into the reordered `follows[]`.
- Since 0433 (#213): a follow with no card in range (`state: "none"`, or a card without a badge) still carries `logo`
  when ESPN has one for that team: from the score catalogue's earlier or later games of its leagues, else the league's
  ESPN roster. Only drivers and riders (F1, MotoGP, Supercars) and teams ESPN has no badge for stay null (monogram).
- Since 0437 (#218, additive): a followed league with nothing on and nothing starting within the 72 hours (weekly
  sports: NFL, AFL, EPL…) shows its next round instead: the first game later than that, up to 14 days ahead, and every
  game of the league starting within 4 days of it. They are ordinary cards (`status: "scheduled"`) with `nextRound: true`
  and, as the guide does not reach that far, normally `channels: []` (a guide airing that does reach joins as usual).
  They sort by start after the league's other games; `sports[].next`, a follow's `state: "next"` (with its `gameId` and
  `start`) and `follow-next` may point at one. Whole-event leagues (tennis, golf, UFC, IndyCar, NASCAR) and the
  International groups are unchanged. The server looks for the round in the background (at most every 6 hours), so it
  can appear a few minutes after a league goes quiet. A daily league always has a game within 72 hours, so it never has `nextRound` cards. The legacy C-O `/dashboard` is
  unchanged.
- Since 0450 (#223, additive): a followed team (not a driver, rider or player) with nothing on and nothing starting
  within the 72 hours also gets its own next game, however far ahead, even when its league has other games inside the
  window (a bye week): the same `nextRound: true` card, `channels: []` past the guide, which its follow's `state: "next"`
  points at. Only that one game, not the team's later ones. The server reads it from ESPN's schedule for that team in
  the background (at most every 6 hours). A team ESPN lists no game for (off-season) stays `state: "none"`.
- Since 0459 a card's `channels` come from the guide as far ahead as it runs (about a week), not only 72 hours: a
  followed team's or next round's game days away lists the channels already showing it (empty only past the guide).
  Which cards appear is unchanged.
- Since 1030 (Apple 1.3.1, additive): every card carries `inRow` (boolean): whether the Apple TV's game row lists it.
  `false` only for an international cricket game (`Cricket`, `Women's Cricket`) that is not `followed` and whose two
  sides are not both ICC full members (Mark, 9 Dec: the associates' games stay on the Cricket page). Such a card counts
  nowhere as live on this page (`sports[].live` and `line`, `more[].live`, the sections' `live`, the hero's
  `league-live`) and its start does not make its sport `soon`; `sports[].next` and `more[].next` still date it. Clients
  hide a card from the row exactly when `inRow` is `false`; absent (an older server): their own copy of the rule.
- A server before 0381 answers 404 to `/api/sports/front` and 400 to `sports`/`teams`: send them only with this flag.
- Since 0503 (D-54) `/api/sports/front` also answers 200 when `sportFront` is false (ESPN fixtures off, D-87),
  in the same shape with no game cards: `scores: "unavailable"`, `games: []`, `rails: []`, `hero.reason: "none"`;
  `sports[]` lists the followed leagues (`live: 0`, `next: null`, `line: "quiet"`) and `follows[]` the followed names
  (`state: "none"`, `gameId`/`start` null; `logo` from the stored ESPN roster or null). `features.sportFront` still
  says whether scores are collected. A server from 0381 to 0502 answers 404 there with `sportFront` false.
- From server 0717 (#282) to the one that removed `PIGTV_SPORTS_DASHBOARD` (D-87), a server with scores off but ESPN fixtures
  on answered with every game as a `scheduled`, `freshness: "unavailable"` card and the page's `scores: "unavailable"`.
  No later server does: `sportFront` false now always means ESPN fixtures off, and the page is as in 0503 above.

### C-S. Sport pages: Cricket. Flag: `sportPageCricket` (0383, #21)

The Cricket page (mock-up "Cricket · Apple TV", DESIGN.md › Sport pages), built like C-Q from ESPN's free cricket feeds
on demand (kept 2 min while the lead is in play, 10 min on a match day, 1 h otherwise; nothing is fetched until asked).

- `GET /api/sports/pages/cricket` (any user) → `{ available, updatedAt, lead, series, others }`
  - `available: false` (and nothing else) until the first fetch has answered, or when ESPN cannot be reached and
    nothing is cached. Fields the feed does not give are `null`, never guessed.
  - `lead`: the match the page leads with: the household's followed cricket team's (`teams.Cricket`, C-R) current or
    next match, else the first live match the feed lists, else the next one; null when there is none. `{ id, seriesId,
    competition, label ("3rd Test"), format, venue, city, start, end, status, breakLabel, day, session, teams, innings,
    summary, crease, seriesLine, days, nextStart, channels }`. `format`: `test` | `odi` | `t20` | `first-class` |
    `list-a` | null. `status`: `scheduled` | `live` | `break` | `done`; `breakLabel` ("Stumps", "Lunch") while on a
    break; `day` ("Day 4") and `session` (1–3, counted from the day's intervals, live only). `teams[]`: `{ abbr, name,
    logo }` (logo-cache path or null). `innings`: one list per team in batting order, each `{ runs, wickets, overs
    (text, balls notation), declared, current }`; a team that has not batted has an empty list, never 0. `summary`: the
    feed's line ("South Africa lead by 100 runs"). `crease`: `[{ name, runs, balls }]` for an open innings when the
    feed's batting card has it (internationals), else null. `seriesLine` ("Series level 1–1 · third of three Tests"),
    only for a tour's Tests, ODIs or T20s. `days[]`: `{ number, date (local midnight, ms), state }` with `state`
    `done` | `live` | `next` | `later` (a one-day match has one). `nextStart`: the next day's start while on a break
    or before play, else null. `channels`: C-I channel objects for the current day's airing (each with its own
    `start`/`end`), best first; `[]` until the guide carries it.
  - `series`: the lead's tour or league: `{ id, name, season, matches: [{ id, label, start, end, status, result,
    current }] }` in order; `result` the feed's text ("Australia won by 45 runs (DLS)") or null; or null.
  - `others[]`: today's and tomorrow's matches from the other competitions the feed lists (at most 20): `{ id,
    seriesId, competition, teams, scores ([text, text] as ESPN shows them, "329 & 200/5"), line, status, start,
    nextStart, channels }`.
- Spoilers are the client's, as C-P and C-Q: with the household's spoiler-free switch on, the lead's `innings`,
  `summary`, `crease` and `seriesLine`, every `result`, and each of `others[]`' `scores` and `line` (the feed's summary,
  which carries the match situation) are hidden; `day`, `status`, `breakLabel`, `days`, `nextStart` and the teams stay. Watch/Record use a
  channel's own times (C-I, #20).
- Which programmes count as a match's `channels` (no shape change): the front page's rule (C-R), so a programme of the
  match's own league whose title names both teams (by name, code or nickname, "Sixers v Renegades", "Australia v Blackcaps"; the front page (C-R) reads cricket
  nicknames the same way); one naming a single team, or the other sex's match of the same two
  nations, is not offered.
- Since 0386 (#191): a match whose day is in play (`live`, or a `break` other than stumps) keeps an airing that ended up
  to 4 h ago in its `channels`, `overrun: true`, as C-O.
- Since 0548 (#272, the one ESPN status reading; the words are unchanged): a postponed match is `done` (its `summary`
  says why), never `scheduled` at its old time; a match suspended in play is `live`, one ESPN has put in state post is
  `done` (0554, as before 0548);
  ESPN's detail saying "Delayed" is a `break`; a pause word with no ESPN state is `scheduled` (was `break`).
- Since #297 (no field or word changes): a match's `status`, `breakLabel` (C-S's labels; another pause is `live`) and
  score (the lead's `innings`, `others[]`' `scores`, which are then the C-R card's text: ESPN's without a chase's target)
  are its C-R card's for the asking account, with its score delay, so they change when the front page's do, wherever
  the collector holds a fresh snapshot; elsewhere the page's own read as before. A match the collector has seen finish
  keeps its previous status and score until the page's own read has the result (renewed at once). The read's `summary`,
  `crease`, `session`, `line` and an innings' `declared` are shown only when the read's score is the collector's (the same
  point of the match: never a line or a batter ahead of the account's delayed score), else null (`declared` false). When
  the card has no score to place and the read is newer than the account's view, the lead's `innings` are empty lists and
  `others[]`' `scores` null, never the read's.
  While the account's delayed view is behind the page's read, or ahead of it before the renewed read lands, the series
  match's `result` is null too and `seriesLine` does not count it; `days`, `nextStart` and `channels` follow the status.
- Since 0436 (#210): `lead` and each `others[]` entry carry `league`: the C-U catalogue league the match is on the page
  for (`Cricket`, `Women's Cricket`, `BBL`, `Sheffield Shield`...), always one of the account's followed cricket leagues;
  null only if it matches none. Additive; a client files each match under its followed league by it, before
  `competition`.
- Since #347 (additive, no flag): `lead`, each `series.matches[]` entry and each `others[]` entry carry `card`, the
  match's C-R card id (`espn:cricket/<seriesId>:<ESPN id>`), or null when ESPN gives the match no series. Record sends it
  as `gameId`; a finished match's recording is found by it (C-R › #347).

### C-T. Sport pages: any team league. Flag: `sportPageLeagues` (0388, #21)

One page for every ESPN team league without a page of its own, built like C-Q from ESPN's free feeds on demand (kept
2 min while a game is on, 10 min on a game day, 1 h otherwise; nothing is fetched until the page is asked for). A refresh
asks ESPN for: a round league, 2 scoreboards (the current and previous round), plus 1 for the next round once the current
one is over; a day league, up to 4 (one per US-Eastern ESPN day overlapping local yesterday, today and tomorrow; ESPN
rejects date ranges); UEFA, that for each of its two paths; the standings at most hourly (UEFA: one per path). `sportPageLeagues` lists the leagues it answers: AFL, NBA, MLB, NHL, WNBA, NBL, NRL, Super Rugby, EPL,
Championship, FA Cup, UEFA, La Liga, Bundesliga, Serie A, Ligue 1, MLS, A-League (never F1, NFL or cricket: C-P, C-Q, C-S).

- `GET /api/sports/pages/league/<league>` (any user; the league URL-encoded, `Super%20Rugby`) → `{ available, updatedAt,
  league, sport, season, rounds, teams, following, standings }`; a league not in the list is a 404 `{ error }`.
  - `available: false` (and nothing else) until the first fetch has answered, or when ESPN cannot be reached and nothing
    is cached. Fields the feed does not give are `null`, never guessed.
  - `sport`: `"australian-football"` | `"rugby-league"` | `"rugby"` | `"soccer"` | `"basketball"` | `"baseball"` |
    `"hockey"`, for the client's period words. `season`: `{ year, type ("preseason" | "regular" | "postseason" | null),
    label (ESPN's season name or null) }`.
  - `rounds[]`: the one before the current one (when there is one), the current one, and the next only once the current
    one is entirely over: `{ key, label, current, games }`. Where ESPN reports rounds (on 31 Oct 2026: AFL and NRL)
    a round is ESPN's, labelled "Round 20" (or "Matchday N" / "Week N") or by ESPN's own name ("Grand Final",
    "Preliminary Finals"); `key` is opaque. Elsewhere a round is a day in the server's time zone: `key` its date
    (`"2026-10-31"`), `label` `"Yesterday"` | `"Today"` | `"Tomorrow"` or `"Sat 1 Nov"`; the current day is today, or the
    next day with games. The page opens on the `current` round.
  - `games[]` by start: `{ id, start (ms), status, detail, home, away, venue, competition, channels }`. `status`:
    `scheduled` | `live` | `break` | `done` | `postponed` | `cancelled`. `detail`: null before the start (and when
    postponed or cancelled); while live `"Q3 5:21"` (quarters), `"2nd Half 67'"` (halves), `"2nd 12:34"` (hockey),
    ESPN's `"Top 5th"` (baseball); a break is ESPN's text (`"HT"`, `"Halftime"`, `"Quarter Time"`); after, `"Final"`,
    `"Final · OT"`, `"FT"`, `"FT · Pens"`, `"AET"`. `home`/`away`: `{ id, abbr, score }` (`id` the key into `teams`), `score` ESPN's string, null
    before the start. `venue`: a name or null. `competition`: in a merged league (since 0395 the International groups) the
    game's competition (`"World Cup"`, `"Friendly"`, `"World Cup qualifying (AFC)"` …), else null (0388–0394: UEFA's two). `channels`: C-I channel objects for that game's airing (each with its own `start`/`end`), best first, joined
    as the dashboard joins them (C-O: both teams named, start within 90 min; an airing two games fit joins neither);
    `[]` until the guide carries it.
  - `teams`: by ESPN team id (a string), `{ id, abbr, name, full, location, color (hex or null), logo (a logo-cache path
    or null) }`. Not by abbreviation: two teams can share one (UEFA merges two competitions).
  - `following`: the household's followed team for this league (C-R `teams[league]`, the first name that matches a
    team's `name`, `full` or `abbr`, any case) as a team id, or null. Read-only here: follow through C-R.
  - `standings`: `{ groups: [{ name, columns: [{ key, label }], rows: [{ id, abbr, rank, values: { <key>: text } }] }] }` or
    null. A single table has `name: null`; otherwise the conference or league ("Eastern Conference"), or for UEFA the
    competition. Columns by sport (a column the feed lacks is left out): australian-football P W L D Pts %;
    rugby-league and rugby P W L D Diff Pts; soccer P W D L GD Pts; basketball and baseball W L PCT GB; hockey GP W L
    OTL PTS. Values are ESPN's display text (`"+11"`, `".833"`, `"-"`), null when a row lacks one.
- Spoilers are the client's, as C-P and C-Q: with the household's spoiler-free switch on, scores, `detail` after the
  start and the `standings` values are hidden (the table may show its teams in alphabetical order, or be hidden);
  `status`, `start` and the teams stay. Watch/Record use a channel's own times (C-I, #20).
- A `live` or `break` game's channels keep an airing that ended up to 4 h ago, `overrun: true`, while the page's
  `updatedAt` is at most 15 min old (#191, as C-Q).
- Since 0548 (#272, the one ESPN status reading; the words are unchanged): a game suspended in play (ESPN state in) is a
  `break`, one ESPN has put in state post (resumed another day) `done` (0554, as before 0548); a forfeit is `done` (was
  `cancelled`: ESPN records a result).
- Since #347 (additive, no flag): each `games[]` entry carries `card`, its C-R card id (`espn:<ESPN path of the
  league or competition, e.g. soccer/eng.1>:<ESPN id>`). Record sends it as `gameId`; a finished game's recording is
  found by it (C-R › #347).

### C-U. Following, per account: sport → leagues → teams. Flag: `sportFollows` (0391, #193, D-41)

What each account follows, synced to every device signed in to it (D-41 replaces D-39's household store). A new
account follows nothing; only the server's owner (its first admin account) takes over the household's follows once.

- `GET /api/sports/catalog` (any user) → `{ sports: [{ sport, leagues: [{ league, label, heading }] }] }`: what can be
  followed, in the order Settings offers it (0399: objects; 0391–0398 plain league names). `league` is the canonical
  name (C-I), what `follows` stores; `label` what Settings shows ("International (men)" for cricket's `Cricket` and
  football's `Internationals`); `heading` the group it sits under ("Domestic leagues", "Franchise"…) or null. Only
  leagues with a fixture source are listed, and the list grows (#196, #197). Since 0461 (#230) cricket ends with
  `{ league: "Other cricket", label: "All other cricket", heading: "Other" }`: every match no listed cricket league or
  International group owns (other tours' warm-ups, other countries' domestic and youth cricket), shown only when chosen.
  Its cards (C-R, `league: "Other cricket"`) and Cricket page matches (C-S) come from ESPN's daily list, read every
  30 s while one of them plays (0462) and every 15 minutes otherwise.
- `GET /api/sports/follows` (any user) → `{ spoilerFree, sports: [{ sport, leagues, teams }] }` in the account's order:
  each sport its followed leagues (at least one, in order) and its followed teams or individuals (at most 20 names of
  at most 80 characters), one list for the whole sport: a team is highlighted in every followed league it plays in.
- `PUT /api/sports/follows` (any user) with `spoilerFree` and/or `sports` (the whole list, replaced): each sport a
  catalogue name (any case) with `leagues` from that sport only (a one-league sport may leave them out) and optional
  `teams`. Anything else (an unknown sport or field, a league of another sport, no league, a sport twice, too many
  names) is 400 and changes nothing. Answers the follows.
- The C-P/C-R preferences (`/api/sports/pages/preferences`) are the account's own since 0391: `sports` the followed
  leagues in order, `teams[league]` the league's sport's names (the same list under each of its leagues), `following`
  as before. They are read-only since 1161 (the `PUT` is a 404). Until then: `sports` regrouped the leagues into their sports (a sport keeps its teams while one
  of its leagues stays), `teams[league]` replaces that sport's names. A league outside the catalogue is a 400.
- C-R since 0391: `sports[]` and `rails[]` entries add `sport`; `follows[]` is one per followed name per sport (its
  `league` the league of the game it points at, else the sport's first) and adds `sport`. The Cricket page's lead and
  C-T's `following` use the requesting account's follows.
- C-R since 0415 (#198, D-42): a card with an upcoming recording on one of its channels during its airing carries
  `recording: { scheduleId, status, ruleId, clashesWith? }` (`ruleId` set when "Record every game" made it);
  `clashesWith` (titles) only when that recording loses its clash and waits: show "Clashes with …" on the card.
  Since #353: a schedule naming another game (C-M `gameId`) is never the card's, and one naming none counts only when the
  guide slot it was made for (not an end the guide has moved since) overlaps the game's airing on its channel; one naming
  this game comes first. Change recording may trust `scheduleId` as this game's.
  Since #353 (additive, no flag; D-72): a card with schedules of the game whose cancel is under way (C-M `cancelling`,
  matched as `recording` is, by whichever client cancelled) carries `recordingCancelling: [ { scheduleId, start, end } ]`
  (ms; `start`/`end` the schedule's guide slot: `program_start`, `program_end_original` else `program_end`), absent when
  none. `recording` never names a cancelling schedule. A client shows a disabled "Cancelling…" in place of Record for an
  airing that overlaps an entry, until a refresh no longer lists it; other airings record as usual.
- C-R since #353 (additive, no flag): a card whose `channels` would leave out an airing carries `slots`: `channels` (as
  sent), then each later airing, not yet ended, of one of those channels that overlaps none of its airings listed (C-I's
  channel shape with that airing's own `start`/`end`), by start. A Test on one channel both days lists day one in
  `channels` and both days in `slots`. Absent when it would equal `channels`. A recording picker offers `slots` when
  present, else `channels`, and records the chosen entry's `start`/`end`; Watch keeps using `channels`. The card's
  `recording` also matches a schedule on a slot.
- C-R since #353 (additive, no flag): a `channels` or `slots` entry that overruns (`overrun: true`, its `end` rolled on
  for Watch) carries `guideEnd` (ms), the end of its own guide airing; absent otherwise (`end` is then the guide's).
  **Guide bounds vs capture window.** An airing's guide bounds are its `start` and its guide end (`guideEnd` when
  present, else `end`); the rolled `end` is only the capture window (Watch, and how long a new recording runs). The card
  and a client match schedules to airings by guide bounds on both sides: its `recording` and `recordingCancelling`, `slots` dedup, and a client's
  already-set-to-record check, Change recording's binding and Cancelling…. The programme after the game on its channel
  is not the game's. A schedule's guide bounds: bound first to its own slot (a card `channels`/`slots` entry on its
  channel whose `start` is its `program_start`: that entry's guide end), since one made while the game overran stores the
  rolled end as `program_end`; a schedule bound to no entry falls back to `program_end_original`, else `program_end`
  (`recordingCancelling`'s `end` is the same). Record and Move still send the rolled `end` as `programEnd` (C-M unchanged; the server's own
  handling of an overrunning airing is a separate issue).
  Since #345: a finished card has no `recording`; its recording is the `recordings[]` row whose `gameId` equals the card's
  `id`, chosen in this order: a whole `completed` row (`is_partial` false; the longest `duration_sec`, then the earliest
  `started_at`); else a `recording` row with `watch_live` (played from its start, never at the live edge); else a partial
  `completed` row (the longest, then the earliest start); else nothing.
  Since #347 (additive, no flag) a sport page's own items carry `card`: the C-R card id of the same game, made from
  ESPN's ids, so it is the same whether or not the front page has (or still has) that card: C-P sessions, C-Q and C-T
  games, C-S matches (`lead`, `series.matches[]`, `others[]`). The rule is the collector's: `espn:<ESPN path>:<ESPN
  competition id>` (C-T the league's or competition's path, C-Q `football/nfl`, C-P `racing/f1` with the session's
  competition, C-S `cricket/<seriesId>`); null where ESPN gives no such id. Treat it as opaque. A client recording from
  such an item sends its `card` as `gameId` (none when null), and a finished item's recording is found by it exactly as
  a finished card's is by its `id`. Older servers send no `card`: decode it as optional (then no `gameId`, as before).
  Since 0465 (#234) a card whose game waits on a `game` rule, with nothing scheduled yet, carries
  `recordWhenListed: { ruleId }`: say "Records when it's listed" (and offer to cancel: `DELETE` the rule).
  Since 0791 (#334, D-66): when the server cannot read the recording schedules, no card in that answer carries `scores`
  or `situation` (as spoiler-free), since any game may be recording; nothing else changes.
  Since 0952 a begun game with a DVR schedule linked to it by game id whose recording window is open (pre-padding
  included, to the scheduler's stop) carries that `recording` even when none of its channels matched, and no `scores`
  or `situation` while that schedule has no recording of this account's or one not fully watched; the account's
  recordings unreadable: no card carries them (as above). Since 0953 every begun card is judged as C-Z's banners judge
  an event (its recordings, matched by game id, schedule, channel and airing; and every eligible schedule of it), with
  spoilers on or off: any part unwatched or partial, an untagged guide recording on its channel included, and it
  carries no `scores` or `situation`. A schedule is due until its effective stop (an overrun's event stop included);
  one past it marks no card. Since 0954 a card is matched as C-Z matches an event, by its sides' names, codes and
  aliases too (a guide recording whose title names a side, on another channel, counts for a final with no channel);
  `recordingCancelling` is kept for a schedule whose cancel is under way, which counts for no spoiler. Since 0955 also
  by the score collector's own aliases of its sides ("Spurs" for Tottenham Hotspur); and a card whose result is
  withheld (this rule, or the schedules unreadable) carries its `progress` as with scores hidden (football's period 5,
  the shoot-out, left out), whatever the account's spoiler switch.
- C-R since 0392: `rails[]` puts the leagues with a game on now (`live`, `break`, `suspended`) first, then the rest, each
  part in the account's order (D-41); `sports[]` keeps the account's order (until 0427: C-R, D-43, moves them up too).
- Since 0395 (#195): `UEFA` is three leagues, `Champions League`, `Europa League` and `Conference League` (a stored or
  sent `UEFA` means the first two); new football leagues `League Cup`, `Scottish Premiership`, `Eredivisie`, `WSL`,
  `A-League Women`, and the groups `Internationals` and `Women's Internationals` (every national-team competition ESPN
  lists). Each also has a C-T page (`sportPageLeagues`). Since 0396 rugby union adds `Rugby Championship`, `Six Nations`,
  `Rugby World Cup`, `Premiership Rugby`, `Top 14` and `Champions Cup`.
- Since 0397 cricket's leagues: `Cricket` (the men's internationals: every tour and ICC event, by ESPN's international
  class), `Women's Cricket` (the women's), `IPL`, `BBL`, `WBBL`, `SA20`, `The Hundred`, `Sheffield Shield`, `One-Day Cup`,
  `WNCL`. The Cricket page (C-S) holds only the requesting account's followed cricket leagues (the men's internationals
  when it follows none): its `lead` and `others` never come from another competition. No cricket league has a C-T page.
- Since 0398 (D-41): in an International group (`Internationals`, `Women's Internationals`, `Cricket`, `Women's Cricket`)
  where the account follows one of the group's nations, a game that is not a tournament's (World Cups, continental
  championships, ICC events) is shown only when a followed nation plays in it: on the front page (C-R), the C-T page
  and the Cricket page. Following no nation of the group shows every game. A C-R cricket card of a group may carry
  `competition` (the series name).
- Since 0435 (#212): a C-R card is in `Cricket` or `Women's Cricket` only when its own match's international class is
  that group's, as on the Cricket page: a domestic match, a tour's match against an A side or XI, or the other group's
  match, is never one, and cards filed under a group before 0397 leave it.
- Since 0402 (#196) the leagues ESPN does not cover come from their own feeds: `AFLW` (Australian football), `NRLW`
  (Rugby league), `Super Netball` (a new sport, Netball), `MotoGP` and `Supercars` (Motorsport). Their C-R cards have
  the usual shape, ids `aflw:…`, `cd:…`, `motogp:…`, `supercars:…`. AFLW and NRLW carry scores once played (no live
  clock); a MotoGP card is a session as F1's; a Supercars card is the event weekend (`end` set, no sessions: the
  feed publishes none), `status` `unknown` while it is on. Motorsport follows riders and drivers: every session of a
  followed name's series is `followed`. They have no C-T page. Since 0405 Super Netball's eight clubs carry a `logo`
  (`/api/logo/…`) like any other side; a club without one shows its monogram.
- Since 0406 (#197) new sports and leagues: `Tennis` (`Grand Slams`, `ATP Tour`, `WTA Tour`), `Golf` (`Majors`, `PGA Tour`,
  `DP World Tour`, `LIV`, `LPGA`), `Combat` (`UFC`), and in Motorsport `IndyCar` and `NASCAR` (label "NASCAR Cup"). A C-R
  card is one whole event: a tennis or golf tournament (`start` its first day, `end` its last), a UFC night (first bout
  to last bout plus 4 h) or an IndyCar/NASCAR race (`session` `Race`, `end` 4 h on), ids `espn:<feed>:<event>`, no
  `competitors` and never a score or leader. While a tournament has matches or rounds still to come but none on, it is
  `break` with `breakLabel` "Between matches" or "Round 3 complete" (asked again every 5 min and fresh that long, 0407); a golf
  card's `progress.period` is its round. A
  tournament is on today's front page every day it runs. A major appears only under `Grand Slams` (men's and women's
  draws together) or `Majors` (the four men's majors; the women's stay under `LPGA`). The sport's followed names mark a
  card `followed` only when the name is in its draw, field, fight card or entry list (F1 sessions too); a MotoGP or
  Supercars card, which has none, for each name no other series lists. No C-T page; since 0428 their page is C-V.
- **Names to follow (0418, #199).** `GET /api/sports/names?league=<league>` (any user) → `{ league, kind, names }`:
  what Settings › Sport offers to follow in one catalogue league, in name order: its teams (ESPN's roster; the
  International groups' stored one) and whoever the collected fixtures list (feed leagues' sides, players, fighters,
  drivers). `kind` is `team`, or `person` for Tennis, Golf, Combat and Motorsport. 400 outside the catalogue. A name
  may be missing until a league's fixtures have been collected once (someone follows it). Since 0422 (#202) `F1` also
  lists the F1 page's whole grid (C-P `drivers`).
- **Suggestions (0413, #198, D-41 point 2).** `GET /api/sports/suggestions` (any user) → `{ suggestions: [{ sport, team,
  league, label, start }] }`: for each followed team, the catalogue leagues of its sport it has a fixture in (`start`
  its first there) that the account does not follow and has not declined, in the account's order. Ask when a team is
  followed and when the Sport section opens; offer "Add <label>?" (add it through `PUT /follows`) or "No thanks":
  `POST /api/sports/suggestions/decline` `{ team, league }` → `{ success }`, remembered per account (400 for a league
  outside the catalogue). Football knows every competition a club has fixtures in; other sports only those some
  account follows.
- A server before 0391 answers 404 to `/api/sports/follows` and `/catalog`: send them only with this flag.
- **ESPN team ids (1.16.0). Flag: `sportTeamIds`.** Additive; a client without the flag sends none of the below.
  - `GET /follows`: a sport entry carries `teamIds: [{ name, espnId, league }]` when any of its names has one (left out
    otherwise; `teams` is unchanged). A name with entries is that ESPN team, or those teams (one name in two leagues:
    Sydney FC in the A-League and the A-League Women are two entries); a name with none is matched by name, as before.
    `espnId` is digits; `league` a catalogue league of that sport. Since 1.19.0 (#431, additive; also on PUT's answer) an
    entry may carry `logo` (a logo handle, C-H `/api/logo/…`: the club's badge from the kept roster of its league, or for
    Football, Cricket and Rugby union of any of the sport's leagues) and `shortName` (ESPN's short name for the club, the
    one Sport cards show); each absent when the roster does not have that id. A client shows the club by `shortName`,
    else `name`. Both are display metadata: a client may keep them with its copy of this answer (an offline start shows
    the same badges and names), but they are not part of the follow: the server ignores them on PUT and never stores them.
    Since 1.19.0 (Codex R2) the server takes off, at start, an id an older build inferred from ESPN's misnamed roster entry
    (below, #430) for a name no client chose ids for; ids a client chose stay.
  - `PUT /follows`: a sport in `sports` may send `teamIds` (same shape; each `name` one of that sport's `teams`, any
    case; since 1.19.0 an entry may also carry the `logo` and `shortName` GET gave it, which are ignored); anything else
    in it is a 400 and changes nothing. A sport sent without `teamIds` keeps the stored ids of the
    names it still follows (an older app's save never strips them); sent with it, the list replaces that sport's ids.
  - `GET /api/sports/names/search?q=<text>` (any user; 2 to 60 characters after trimming, else 400 `{ error }`) →
    `{ query, results: [{ name, espnId, league, sport, logo, kind }] }`: across every catalogue league, from the same
    sources and spoiler rule as `/names` (the ESPN rosters the server keeps: every followed league's, and any `/names`
    has read; the collector's sides and players; it never asks ESPN itself, so a league nobody follows lists only the
    sides its cards show). A team is found by its name or ESPN's short name.
    `espnId` digits or null; `logo` a logo handle (C-H `/api/logo/…`) or null; `kind` `team` or `person`. Teams first,
    then people; names starting with the text first, then by name and catalogue order; one row per league (a club in
    two leagues is two rows); at most 40. Since 1.19.0 (#430) a roster entry sharing its name with another of that
    roster, whose ESPN abbreviation does not fit the name while the other's does (ESPN's GCFC "Sydney Swans"), lists no
    row, nor does a game side with its id and name; a team's `logo` is its roster's, never a game feed's, when the roster has one.
  - Team recording rules (`POST /api/recordings/rules` `kind: "team"`) take optional `espnId` with `league` (a league
    of the rule's `sport`; an id without one is a 400). Such a rule books the games where a side has that id (a side
    without an id is matched by name), in its followed competitions as before; a rule without one matches by name.
    ESPN numbers a team once across Football, Cricket and Rugby union competitions, and each league apart in every
    other sport (NBA 5 and WNBA 5 are two teams): there an id is its `league`'s only, and games of other leagues are
    matched by name. A team is one rule per sport and id (and league, where ids are per league), whatever its name; an
    id rule asked for by the maker of a rule of that name with no id (or an inferred one) takes it over and switches it
    on; another account's rule is left as it is, unless it is dormant (below): then the asker takes it over, on. A
    request without `espnId` is answered by a rule that books by name, never by a one-team rule. Rules answer `espnId` and
    `espnLeague` (strings or null; set only on a rule that books by that id) and `dormant` (boolean) for `kind: "team"`: `dormant` is true while the rule's maker follows none
    of its sport's competitions, when it books nothing (C-M); an app shows another account's dormant rule as no rule.
    Since 3.15.0 (#450, additive) a `kind: "team"` rule also answers `nextGame`: `{ gameId, start, booked }` or null, the
    team's soonest catalogue game (a C-R card `id`, `start` in ms) in the competitions the rule books from now (null while
    dormant), still to start and not called off (by its start, never its score state, so a spoiler-free viewer learns
    nothing); `booked` is true when any active schedule (this rule's, another rule's or a viewer's, not one being
    cancelled) records that game. A booking made by another rule (a one-game rule from Record on the
    game) is not the team rule's, so its own bookings can be none while `booked` is true. Decode it as optional.
  - The server adds ids to older follows and team rules at start-up where a roster names exactly the team (a follow:
    every team of that name in its followed leagues; a rule: only a name that is one team, when no other rule of the
    sport has the id); the names stay. An inferred rule id is kept on the server only (the rule answers `espnId: null`
    and still books by name), so a change of follows or rosters never narrows it; `espnId` is set only on a rule that
    books by that id.

### C-V. Sport pages: events. Flag: `sportPageEvents` (0428, #197, D-43)

The pages of the leagues followed by individuals (DESIGN.md › Apple TV sport pages): tennis, golf, UFC, IndyCar and
NASCAR. Built like C-P from ESPN's free feeds on demand (kept 10 min while one of the league's events is on, 1 h
otherwise; nothing is fetched until a page is asked for; one answer per league, shared by every account). The flag is
on whenever ESPN fixtures are, as the other pages.

- `GET /api/sports/pages/events?league=<league>` (any user; the league any case, URL-encoded) → `{ available, league,
  sport, kind, updatedAt, events }`. `league` must be one of `Grand Slams`, `ATP Tour`, `WTA Tour`, `Majors`, `PGA Tour`,
  `DP World Tour`, `LIV`, `LPGA`, `UFC`, `IndyCar`, `NASCAR` (C-U): anything else, or none, is a 400 `{ error }`.
  - `available: false` (and nothing else) until the first fetch has answered, or when ESPN cannot be reached and nothing
    is kept. Fields the feed does not give are `null`, never guessed.
  - `sport`: `"Tennis"` | `"Golf"` | `"Combat"` | `"Motorsport"` (C-U's names); `kind`: `"tennis"` | `"golf"` | `"fight"`
    | `"race"`, which says what each event carries.
  - `events[]`: this week's events of the league. Tennis and golf: the events ESPN lists for the week (as the C-R
    cards: a major only under `Grand Slams` or `Majors`); UFC, IndyCar, NASCAR: those from 3 days ago to 7 days ahead.
    Each `{ id, name, start, end, status, breakLabel?, venue, followed, … }`: `id` the C-R card's (`espn:<feed>:<event>`),
    `start`/`end` and `status` as the card's (`scheduled` | `live` | `break` with `breakLabel` | `finished` | …); `venue`
    `{ name, city, country }` or null (golf and racing: null, the feed has none). `followed`: the requesting account's
    followed names (its sport's, C-U) found in the event, spelt as the event spells them (accents and case aside: a
    follow "Lucia Szabova" is `"Lucia Szabová"`), so a row is tinted when its name is in the list; a doubles pair's row
    when either of its names (split at `" / "`) is.
  - `kind: "tennis"`: `matches[]` (every match of every draw, by start) `{ id, draw ("Men's Singles"…), round ("Round
    1", "Qualifying Final", "Final"…), start, status, court (or null), players, sets }`. `players`: two, in ESPN's order,
    each `{ name, seed, country, winner }`; a doubles pair's `name` is both joined (`"A / B"`), its `country` set only when
    both share it; `name` null while the player is not drawn (TBD). `seed` ESPN's (`curatedRank`) or null. `winner`
    true/false once the match is finished (walkover and retirement too), null before. `sets`: per set, the two players'
    games in the players' order (`[[6,4],[3,6]]`; the set in play counts its games so far; a tiebreak set is `[7,6]`;
    a match tiebreak `[1,0]`), null before play and for a walkover. No point score or server (D-43). `draws[]`: `{ name,
    rounds: [{ name, matchIds }] }`, qualifying rounds first, then the main draw in order; `matchIds` point into
    `matches`. The client builds its rails from `matches`: Your players (`followed`), Live now, Tonight, Results today.
  - `kind: "golf"`: `round` (the round being played or last played, 1–4, or null) and `leaderboard[]`, the whole field in
    ESPN's order: `{ pos ("1", "T4"; null for a player who missed the cut, or when ESPN's leaderboard did not answer),
    name, country, toPar ("-7", "E", "+2"), rounds: [strokes | null ×4], status ("cut" | "wd" | "dq" | null) }`. A round is
    its strokes once all 18 holes are in; a round being played is null. No tee times or hole (D-43).
  - `kind: "fight"` (UFC): `bouts[]` in the feed's order (the first bout of the night first, the main event last) `{ id,
    start, status, weightClass ("Lightweight", "W Flyweight"), card, fighters: [{ name, winner }], result }`. `card`:
    `"main"` for the bouts that start at the night's latest start time, `"prelims"` for every earlier one (ESPN gives
    each part of the night one start time; a night with one start time is all `"main"`). `winner` true/false once the
    bout is finished, null before. `result`: `{ round, clock ("1:28") }` once finished, else null. No method or record.
  - `kind: "race"` (IndyCar, NASCAR): each event's `entryList[]` `{ name }` in alphabetical order (never a running
    order; ESPN's feed has no car number or team, so none is sent). At the top level, beside `events`: `lastWinner: {
    name, race, date } | null` (the newest finished race's winner, this week's or the season calendar's) and `next: {
    name, start } | null` (the next race not yet started, at its own time). No practice, qualifying or standings.
- Spoilers are the client's, as C-P, C-S and C-T: the server always sends results; with the account's spoiler-free
  switch on (C-U) the client hides `sets`, every `winner`, golf `pos`, `toPar`, `rounds` and `status` (the field may be
  shown alphabetically), UFC `result`, and `lastWinner`; `status`, `start`, the draws and the names stay.
- No channels: an event's airings are on its C-R card (Watch and Record from there or the banner).
- Since #297 (no field or word changes): an event's `status` and `breakLabel` are its C-R card's for the asking account,
  with its score delay, so they change when the front page's do, wherever the collector holds a fresh snapshot; elsewhere
  the page's own read as before. An event the collector has seen finish keeps its previous status until the page's own
  read has it (renewed at once). While the account's delayed view is behind the page's read, the event shows the delayed
  status without its results from the read: tennis `sets` and every `winner`, golf `pos`, `toPar`, `rounds` and `status`
  (the `leaderboard` then by name, not ESPN's order), UFC `winner` and `result` are null, and `lastWinner` is null when it is that race's. Each match's and bout's status stays.
- Since #328 (no field or word changes): for an account with a score delay, an event on for it and on (or over) in the
  page's read takes its `draws`, `matches`, `round`, `leaderboard` and `bouts` (set scores, winners, positions, scores to
  par, rounds, each match's and bout's status and result) from the page's newest read at least that delay old; only when
  no read is that old yet (just after a restart, or an event first seen on) are they the delayed-view blanks above, and
  then also each match's and bout's `status` is `scheduled` and golf's `round` null. With
  no delay, the current read as before. `updatedAt` stays the current read's. Also where the collector holds no fresh
  snapshot for the event: its `status`, `breakLabel` and detail are still that delay old. Since 0998 (#377) an event
  over in the read whose final the server first read less than that delay ago (first seen over, as after a restart:
  every final is then held one delay) is withheld (below), and `lastWinner` is null while its race's final is that
  new; once the first read of the final is the delay old, the event as read (before 0998: an event over before the
  server first read it was shown as read at once). Since 0999 this holds whatever the collector holds for the event
  (its own delayed `finished` too); a kept read the delay old, if any, is shown as it was instead. Since 0999 an event
  whose status is `unknown` (finished matches beside a postponed one) with no fresh snapshot takes its detail from the
  kept read the delay old, else is withheld like the blanks above. Since 0999 `scoreDelaySeconds` applies here with
  the collector off too (`PIGTV_SPORT_FIXTURES=0`).
- Since 0997 (#377, additive): `events[].resultsWithheld: true` on every event shown without its results, the delayed-view
  blanks above and the spoiler-hidden events below (C-AA `hidden: true`) alike; absent otherwise (an event shown from an
  old enough read is not withheld). In such an event a tennis player keeps its name only when it was known before any
  result; every other is `{ name: null, seed: null, country: null, winner: null }` (as TBD), since it says who won
  before, and `followed` holds only the names still shown. Since 0998 "known before" is: a slot of an opening round by
  ESPN's round id (1 the main draw's, 11 qualifying's; by its name, "Round 1", "1st Round", "Qualifying 1st Round",
  "Round Robin", only without an id; an id and name that disagree are not); in the main draw's opening round only a
  slot with no qualifier or lucky-loser marker (`Q` / `LL`), whose player plays in no qualifying round of the draw.
  Since 1001 a main-draw Round 1 slot is named only with per-player evidence of a direct entry:
  ESPN's seed, or an explicit entry of DA / WC / SE / PR (ESPN's tennis scoreboard sends no entry field, so in practice
  the seed), and never when its player has a Q / LL marker on any match of the draw (since 1002; the same player by ESPN id when both records have one, else by name, since 1003), or plays a
  qualifying round, in the same read. Nothing is
  inferred from the qualifying rounds or remembered across reads: an unseeded Round 1 player is unnamed while results
  are withheld. Since 1000 an event withheld for a final read too recently, while the
  collector's delayed view is not over, also reads each match's and bout's `status` as `scheduled`. Never take the
  first round present as the opening one:
  ESPN's week may list a draw from Round 2 on. Golf's field and UFC's fighters keep their names (by name, without
  results, as above). With spoilers hidden, `periodEvent` and `periods` are chosen from the events as hidden (since
  0998). The front page (C-R) marks a tennis card `followed` by the same names only, for an account with spoilers hidden
  or a score delay (since 0998), and since 0999 also for a card whose result the front page withholds for this login's
  recordings (unwatched or partial, or unreadable), the follow's card and the banners likewise. Since 0999 `GET
  /api/sports/names` adds a tennis card's names by the same rule for an account with spoilers hidden or a score delay.
- A server before 0428 answers 404 to `/api/sports/pages/events`: ask only with this flag.

### C-W. Live pause. Flag: `livePause` (0468, #37)

Mark's decision (30 Oct): a paused live play keeps its provider connection up to 30 minutes.
- `POST /api/playback/:sessionId/pause` (bearer; its own viewer or an admin, else 403) `{ paused: true|false }` →
  `{ pausedUntil }` (ms, or null once resumed); 404 for a stream that has gone; 400 without a boolean. A relay's id
  means its playing leg.
- While paused: the server's 5-minute sweep leaves the stream; another device that needs the connection gets the C-J
  409 ("Stop the other stream and watch here") rather than taking it silently after 60 s; a recording that needs the
  connection still takes it, unasked. At `pausedUntil` it is an idle stream as before (reclaimed, then swept).
- The server keeps the last 6 minutes of the channel: the client warns 2 minutes before `pausedUntil`, returns to live
  when resuming after the paused point has rolled out, and says why if the stream ended (Play goes back to live).

### C-X. Channel quality. Flag: `channelQuality`

Since #265, `library/guide`, `/channels`, `/favourites` and `/recent` rows carry `quality`: `"UHD"` | `"FHD"` | `"HD"` |
`"SD"` | null, read from the channel's name (`services/channelQuality.mts`: superscript tags fold, the highest tag wins;
untagged is null, not a guess). C-I's sport channels use the same rule. It is a label from the name, not a measurement.
Apple: a badge on every channel picker; in the guide's channel column only UHD (accent) and SD (faint).

**Measured quality** (#265 step 2, D-65, D-67; additive, no flag: the key's presence is the signal). The same rows (guide,
`/channels`, `/favourites`, `/recent`) and every C-I channel object (so C-O/C-R cards and the sport pages) carry
`measured: { label, fps }` when the server has measured the channel's stream, and no `measured` key otherwise.
`label`: `"4K"` (height ≥ 2000) | `"1080"` (≥ 1000) | `"720"` (≥ 700) | `"SD"`; `fps`: the frame rate rounded to a whole
number (25, 30, 50, 60), or null when unknown. A measurement comes from the channel audit (admin import,
`scripts/import-channel-audit.js <results.jsonl>`; blank and failed rows ignored) or from a play on the channel's own
provider (`services/channelMeasurements.mts`); the newest wins. Keyed on source + `stableId` (else `id`). `quality` stays
the name's label, unchanged, for an older client and for a channel never measured (D-65's dashed badge). Clients: the
D-65 picker groups copies by `nameKey` with one chip per `label` + `fps`; the D-67 player badge shows it.
The same objects always carry `nameKey`: the name with its quality words (UHD, FHD, HD, SD, HDR, 4K, 1080p50, 720p, 50fps,
superscript ᵁᴴᴰ…) removed, region prefix kept, lower case (`"uk| sky sports f1"`); copies with the same key are one
picker row. A client groups by it when present (an older server: the same rule on the name).

### C-Y. Search. Flag: `librarySearch` (#57, D-66)

`GET /api/library/search?q=<text>&limit=<n>` (any signed-in user, as the other `library` routes). `q` is trimmed and must
be 2–100 characters, else 400 `{ error }`; `limit` 1–50, default 20, applies to each list. Answer:
`{ q, channels, programmes, events, teams, recordings }` (`q` the trimmed text):
- `channels`: visible channels whose name has every word of `q` (case and accents aside), in guide order, at most once
  each. Each is a `library/guide` channel row without `programmes` (`id, sourceId, name, logo, category, tvgId,
  stableId, number, quality, health`, and `measured`/`nameKey` as C-X).
- `programmes`: `[{ channel, title, subtitle?, episode?, start, end, live?, new?, image? }]`, on now or later only,
  soonest first (`start`/`end` in ms). Found by a word index over the guide's titles and subtitles: every word of `q`
  must begin a word of the title or subtitle (`doc wh` finds "Doctor Who"); a `q` with no letter or digit in it matches
  the title as typed (`%` and `_` are literal). `channel` is the same row shape as `channels`, the best visible copy
  that shows it (quality UHD, FHD, HD, untagged, SD, then guide order); a programme no visible channel shows is left
  out. `subtitle`, `episode`, `live`, `new` and `image` are the #56 fields (§2, `library/guide` programmes), each absent
  when unknown; `image` is always `/api/logo/<key>`.
- `events`: C-I event objects (the `GET /api/sports/events` shape, channels best first) of kind `event` (no replays) that
  an official fixture has (#458; a listing alone is only in `programmes`, unless its competition's fixtures are not read for that day), in the next 72 h and not yet over, whose `title` or one of its `aliases` has every word of `q`; soonest `start` first.
- `teams`: `[{ id, name, league, logo?, followed }]` from the leagues' rosters the server keeps (C-U `names`' teams):
  `id` the roster's id (a string), `name` its display name, `league` the canonical league, `logo` `/api/logo/<key>` when
  it has one, `followed` whether the asking account follows that name in the league's sport (C-U). Followed first, then
  by name. Follow with C-U's `PUT /api/sports/follows`.
- `recordings`: rows as `GET /api/recordings` lists them (with `image`, `watch_live`, `position_sec`, `watched`) whose
  `status` is `completed` or `recording` and whose `title` has every word of `q`; newest first.

The index is rebuilt in the background when a guide sync lands and built on the first search after a start, so the
first search can take a little longer. A server without the flag answers the generic 404 `No such API endpoint`.

### C-Z. The Sport front page's banners. Flag: `sportFrontBanners` (#21)

`GET /api/sports/front/banners` (any signed-in user or paired device; `Cache-Control: private, no-store`). Always 200
(500 `{ error }` only if the account cannot be read); `banners: []` when the account follows no team, driver or player.
Everything else the front page draws (live and starting soon, sport chips) stays on C-R.

```
{ now, spoilerFree, scores: "fresh"|"stale"|"unavailable",          // scores as C-R's
  banners: [ { follow: { name, league, sport, kind: "team"|"driver"|"player"|"national", logo|null, color? },
               featured: <index into events>|null,
               ladder: { rows: [ { pos, name, value|null, followed } ] }|null,
               events: [ { id, name, short|null, opponent|null, homeAway: "home"|"away"|null, stage|null,
                           logo|null, start, end|null, status: "finished"|"live"|"scheduled",
                           competition|null, venue|null, channel|null, result|null, score|null,
                           watch: { state: "none"|"unwatched"|"partial"|"watched", recordingId|null, positionSec|null, durationSec|null },
                           recording?,                                // C-R's card `recording`, absent when none
                           recordable?, gameRule?,                    // 1043 (#380): a game still to come with no `recording`
                                                                      // only: recordable (Bool) whether Record can make its
                                                                      // `game` rule (the catalogue holds it, or since 1.4.3
                                                                      // the followed team's schedule lists it; POST rules
                                                                      // answers 400 otherwise); gameRule { id, waiting }
                                                                      // when it has one
                           sessions: [ { id, name, start, end|null, status, watch } ] } ] } ] }
```

- Banners are in C-R `follows[]` order (one per followed name; `follow.league`, `logo` as C-R's follow). `kind`: Motorsport
  `driver`; tennis, golf, combat `player`; a follow whose league is an International group or a rugby internationals
  competition `national`; else `team`.
- `follow.color` (since 0928, absent when not known): the team's or (a driver) their team's ESPN colour, six hex digits
  upper case ("EF0107"), for the banner's tint.
- `offSeason: true` and `nextSeasonStart` (since 1009, both absent otherwise): the follow's season is known (a team's ESPN
  schedule read; F1's page and calendar read) and nothing is live or ahead in it (AFL in December, F1 after the last race).
  `nextSeasonStart` is next season's first game (ms; a team's schedule for this or next year's season), or null when not
  yet listed (F1, football: its games ahead already reach next season). Never sent for a follow drawn from C-R's cards only.
- `follow.seriesLogo` (since 1008, F1 follows only, absent otherwise): the F1 series logo's logo-cache path, for a tile or
  backdrop with no art. An F1 event with no circuit map of its own (the last race, later weekends) has it as its `logo`.
- `events`, oldest first: what is finished, then what is live, then what is scheduled, nine in all at most (since 0928:
  the bar filled): up to 5 finished while there are enough scheduled to fill the rest, more finished when there are not,
  more scheduled when there are fewer finished. `id` is the C-R card id
  (`espn:<path>:<competition id>`, what a recording's `gameId` carries) whether or not the game is a card now. A team:
  `name` "Home v Away" in ESPN's order, `short` the opponent's code (else its name), `logo` the opponent's logo-cache
  badge, `competition` the league's label when the follow's sport has several leagues (else null), `venue` from the
  team's ESPN schedule, `channel` the first C-R channel's name. An F1 driver: the last race (finished) and the current or
  next weekend (`id` its race's card, `logo` the circuit map, `venue` the circuit, `sessions` the weekend's sessions),
  then (since 0928) the season's later weekends by ESPN's calendar: `id` `f1:weekend:<ESPN event id>` (no card yet),
  `start` the calendar's approximate weekend start (it orders them), `logo` null, `sessions: []`, `scheduled`, `watch.state` always `none` (since 0930).
  `status` is the card's (delayed) when the game is a card, else the schedule's. Since 1005 a football team's schedule
  is its games in every competition PigTV knows (league, cups, Europe; ESPN's all-competition results and games ahead),
  each under its own competition's id; friendlies and one-off shields are left out.
- `opponent`, `homeAway`, `stage` (since 1.4.0; null for an F1 driver's events): `opponent` the other side's
  name, null when the follow's side is not known (so never the followed team's own name). `homeAway` the follow's
  ground from ESPN's team schedule (`competitors[].homeAway`): `"home"`, `"away"`, or null on a neutral ground
  (`neutralSite`), for a game the schedule does not list, or when ESPN does not say. `stage`, ESPN's words or null: a
  note's headline first (cups, finals: `"Semifinals - 1st Leg"`, `"Grand Final"`); cricket the match description
  (`"3rd Test"`); football a knockout season type (`"Round of 16"`, never a league season); NFL `"Week n"`, its
  postseason by round (`"Wild Card"`, `"Divisional Round"`, `"Conference Championship"`, `"Super Bowl"`); other
  numbered weeks `"Round n"` (AFL, NRL), `"Finals week n"` in the finals; preseason null. A card's own `stage` (C-O) wins over the schedule's.
  Clients older than 1.4.0 ignore the three.
- `result` (finished only): a team `"W"`, `"L"`, `"D"` (ESPN's winner flag first, so a shoot-out loss is `"L"`); a driver
  their finishing place `"1"`… from ESPN's order. `score` (finished or live) `"2–1"` in `name`'s order, a C-R card's
  delayed score when there is one. A final in the last 12 hours that is not a C-R card has neither (it may be ahead of
  the account's score delay).
- `watch` is this login's: `none` (no recording of the game), `unwatched` (recorded or recording, no position),
  `partial` (some of it watched), `watched` (every part marked watched); a failed recording does not count. Every
  recording counts (not only the library list's newest), whether it names the game itself or through its schedule. A
  guide recording naming no game is the game's when it is the schedule C-R matched to the card (`recording.scheduleId`),
  or it overlaps the game's airing on one of the card's channels, or (a game with no card) it overlaps the game's time
  and its title names one of the sides (by any of ESPN's names for it, its code, or a long word of its name); or (an F1 race or session, whether or not C-R still has its channels) its title
  is F1's ("F1", "Formula 1", "Grand Prix", "GP"), and it overlaps the session's time (half an hour's grace), or it overlaps
  no other session of the weekend and began five days before to a week after; whatever place or session the title names
  (cautious: a replay counts for every session of its weekend). The last race, once the page has moved to the next
  weekend, also counts every F1 session recorded by game id in that span. A card C-R says is
  recording whose recording cannot be read yet (no row for its `recording.scheduleId`, judged on its own whatever else
  matched) is a part not watched: `unwatched`, or `partial` beside another airing already watched.
  `recordingId`, `positionSec`, `durationSec` are the first part's. Each session has its own `watch`.
- Spoilers, by the server: `result` and `score` are null when `spoilerFree`, or the event or one of its sessions is
  `unwatched` or `partial`, or (F1) any F1 recording of the season is not fully watched (the drivers' table's rule
  below: an F1 recording's weekend cannot always be told). `ladder` is null when `spoilerFree`; or any finished or live event or session the server
  found for the follow (listed or not: the five-final limit is applied after) is `unwatched` or `partial`; or this login
  has a recording not fully watched, begun in the ladder's season (F1: the calendar year of the last race; NFL: from 1 July of C-Q's season year; another
  team league: at any time, its season start not being known) or at an unknown time, of the ladder's competition (a
  game of its league, NFL game, any F1 session, sprint included; or a guide recording naming no game whose title names one
  of the competition's teams (NFL, since 0928: by full name, nickname, a word of the nickname or a code of 3+ letters,
  never by a place alone or a two-letter code), or "F1", "Formula 1", "Grand Prix", "GP"); or the follow's history is incomplete (the team's
  schedule unread, cold or timed out; F1 with no last race known); or (F1) the race or sprint is further on in the page's
  read than in this account's delayed view (C-P's rule, and C-R's card for it still live or scheduled). Since 0951 the
  DVR's schedules count as on C-AA's sport pages: a begun event is `unwatched` (or `partial`) for any active schedule of
  it, a due one linked by game id (window open, pre-padding included) or one C-R's rules match to its card, each judged
  on its own, with no recording here or one not fully watched; and `ladder` (and, F1, every result) is null for a due
  linked schedule with no recording of any game of the competition not known to be upcoming (since 0953 on
  affirmative evidence only, as C-AA). Since 0956 an event is matched by the same target as C-R's cards and C-AA's items,
  the score collector's aliases of its sides included ("Spurs"), so a finished card's schedule winner is not sent while
  such a recording is not fully watched. Since 0957 the ladder's (and F1's season) competition guard is C-AA's own:
  a recording of a game known not to have begun (its start ahead, no play confirmed) is left out as its rowless schedule
  is, and a guide recording naming any team of the competition by the score collector's names counts, whatever events
  are listed. Since 0958 F1's season guard (the drivers' table and every F1 result) counts an untagged title only when
  it names F1 itself, never another series ("MotoGP: Qatar Grand Prix - Race"), as C-AA's F1 page; since 0959 also a
  bare Grand Prix title naming a race of the season's calendar, as C-AA (since 0960 the F1 page's own calendar, and
  races named exactly as the guide join names them, since 0961 by its parsed location too); since 0962 the session and
  season guards share one rival-series rule on the normalised title ("Moto-GP", "Formula-2"); since 0963 the season
  guard compares the race's ESPN title by the guide join's own place test, as C-AA. "Grand Prix" or "GP" alone still matches an
  individual session's replay by its time, since 0959 never for a title naming a rival series. Recordings or (since 0951)
  schedules that cannot be read: every `result`, `score` and `ladder` null and every `watch` `none`.
- `featured`: the live event; else the oldest finished event that is `unwatched` or `partial`; else the next scheduled;
  else the last finished; else null.
- `ladder`: three rows around the follow (the top or bottom three at the ends), the follow's row `followed: true`. Team
  leagues: C-T's table holding the team (`value` its points, else its W–L record); NFL: C-Q's division (`value` the
  record); F1: the drivers' championship (`value` the points; null when the driver is outside the top ten C-P keeps).
  Cricket, tennis, golf, UFC and other motorsport: null.
- v1 sources: finished team games come from the team's ESPN schedule (kept an hour; the team found in the stored
  roster of the follow's league, else of its sport's other selected leagues), the ladder and F1 data from the
  C-T, C-Q and C-P caches. A cold source is waited on at most 2 s, then left out (null or []) and filled in for a later
  request. Cricket, tennis, golf, UFC and other motorsport follows carry only their C-R cards, without `result`, and
  `sessions: []` (Test days are not listed yet).

### C-AA. Sport skeleton, round 50 (#377)

Round 50's sport skeleton (sport title and league pills, a 5-chip period strip, main rows, side column) and the front
page's 4 sections. Every field is additive: a client that finds one absent falls back to the older shape. No flag.

**Follows order (C-U)** (since 1022). `PUT /api/sports/follows` also takes `{ order: [sport] }`: it reorders the
account's sports as stored when it is applied (one transaction), the named ones first in that order and the rest after in
theirs; a name not followed is ignored; it is sent alone (with `sports` or `spoilerFree`: 400, nothing changed). It changes nothing else, so a reorder never
overwrites a follow or Hide scores saved meanwhile by another device. An older server answers 400 ("Unknown preference").

**Front page (C-R), rule 48** (since 0932). `GET /api/sports/front` gains:

```
sportOrder: [ "Football", "Cricket", ... ]                          // every catalogue sport, in the account's priority
sections:   [ { sport, reason: "live"|"soon", leagues: [league] } ]   // at most 4 qualifying sports: live first, then soon (since 1017)
more:       [ { sport, live: n, leagues: [league], next: ms|null } ]  // every other followed sport: live first, then priority
```

- Priority is the account's follow order (C-U `sports[]`), then the sports it does not follow in the order Football,
  Cricket, Basketball, American football, Tennis, Combat (UFC), Motorsport, Rugby league, Golf, then the rest in catalogue
  order. Sport names are C-U's catalogue names.
- Only followed sports (with at least one league) get a section or a tile; `leagues` are the sport's followed leagues
  in the account's order (C-R `sports[].league`).
- A sport qualifies when one of its leagues has a game live (C-R's live: live, break, suspended or on air) or its next
  scheduled game starts within 12 hours of `now` (inclusive). Since 1017 (build 2 D1) `sections` are the qualifying
  sports with a live game first, then the other qualifying sports, each part in priority order, at most 4. A sport with
  nothing live or soon never gets a section (no `fill` any more): `sections` may be empty, and a client that receives the
  array (even empty) uses it as is rather than falling back. Before 1017 they were in priority order, filled to
  min(4, followed sports) with `reason: "fill"`.
- `more[].live` is the sport's live-game count; `more[].next` (since 1017) is the earliest next start of its leagues'
  tiles (C-R `sports[].next.start`), or null. The TV chips use `sections` then `more`, in that order.

**Sport pages: the period strip** (since 0933). C-P, C-Q, C-S, C-T and C-V answers (when `available`) gain:

```
periods:   [ { key, label, sub|null, state: "finished"|"live"|"upcoming", live: n, start|null, end|null, selected } ]  // at most 5
counts:    { live, finished, toCome }        // the selected period's items
offSeason: { startsAt|null, label|null } | null
```

- `periods` is the window of the page's periods around the selected one: two before, the selected, two after, shifted
  at the season's ends so there are 5 whenever the page has 5. `state` is `live` while one of the period's items is on
  (`live` counts them), `finished` when it has items and all are over, else `upcoming`; a period the page holds no items
  for is `finished` once its dates are past, else `upcoming`. `start`/`end` are ms (ESPN's calendar dates where the page
  has them). `sub` is null today (ESPN's calendars carry no subtitle); clients format the status line from
  `state`/`live`/`start`.
- Team leagues (C-T): a league whose scoreboard has rounds (AFL, NRL) lists the season's every round, `key` `"<season
  type>:<round>"` (as `rounds[].key`), `label` as the round's. A day league (football, NBA...) lists game days as dates
  in the server's time zone (the front page's, C-R `timezone`; since 0936), `key` `YYYY-MM-DD` (as `rounds[].key`),
  `label` "Today", "Tomorrow", "Yesterday" or "Sun 1 Nov": every local date of the games the page read (a game is on the
  chip of its local date: Saturday 3 pm London is Sunday's in Melbourne), and before and after them ESPN's calendar game
  days moved to local dates by the league's usual offset. A merged league (the International groups) lists only the
  rounds it holds. Selected: the round marked `current`.
- NFL (C-Q): the season type's weeks, `key` `"<season type>:<week>"`; each `weeks[]` entry gains the same `key`.
  Selected: the current week.
- `?period=<key>` (C-T and C-Q): selects another of the page's periods. One the page does not hold is fetched alone
  (one ESPN request, kept like the page) and added to `rounds` (in calendar order) or `weeks` (in week order), so the
  answer's item list for it is the entry with that `key`. An unknown key is ignored (the default selection). A day
  league takes `YYYY-MM-DD` or `YYYYMMDD` (a local date): a date the page read needs no request; another asks for the
  ESPN (US-Eastern) days covering it (one or two requests) and keeps only that date's games. With `?period=` the answer's
  `rounds`/`weeks` are only those on the strip (since 0936), so every game is on exactly one chip.
- F1 (C-P): the weekend's sessions, `key` the session id, `label` FP1, FP2, FP3, Sprint Qualifying, Sprint, Qualifying,
  Race. Cricket (C-S): the lead Test's days (`key` `dayN`, `label` "Day N") when it has more than one, else the lead's
  series' matches (`key` the match id, `label` its label; the `current` one selected unless another is live). Counts
  for these count the period itself as its one item.
- Events (C-V): the strip is one event's, `periodEvent` its id (the first event on now, else the first with a followed
  name, else the first; null when there is none). Tennis: the draws' rounds, qualifying first (since 0936, so every match
  is on one chip; a match with no round on a last "Other" chip), `key` the round name, `label` shortened ("Quarters", "Semis"). Golf: `r1`…`r4` ("R1"…"R4"); `counts` the field in that round (missed
  cuts left out once the round is past them). UFC: the card's parts, `key` `early` | `prelims` | `main` ("Early
  prelims", "Prelims", "Main card"); each bout gains `part`, the same word (`early` only when the night has three or
  more start times: the first of them; `card` keeps its two words). IndyCar and NASCAR: `periods: []`.
- Selected by default: the first `live` period, else the first not `finished`, else the last (league and NFL: the
  current round or week).
- `offSeason`: a round league whose calendar is all past `{ startsAt: null, label: null }` (next season not known yet), or
  not begun (`startsAt` its first round's start, `label` its label); a day league likewise from its game days; NFL in
  ESPN's off season (season type 4) nulls; F1 with no weekend, cricket with no lead or series, events with no event (`next`
  where known): nulls or what is known. Else null.
- Every item list stays complete (clients trim to 9 + "All N ›").

**Sport pages: recording state and spoilers** (since 0934). Per account, laid over the shared page by the route (never
kept with it):

```
<item>.rec:   "will" | "unwatched" | "partial" | null      // each item with a C-R card id
periods[].rec: the same                                    // the strongest of the period's (unwatched > partial > will)
spoiler:      { hidden: true, reason: "spoilerFree" | "unwatched" | "unknown" }   // absent when nothing is hidden
```

- Items: C-T `rounds[].games[]`, C-Q `weeks[].games[]`, C-P `weekend.sessions[]`, C-S `lead`, `series.matches[]` and
  `others[]`, C-V `events[]`. `unwatched` / `partial`: this login's recordings of the item, matched as C-Z's `watch`
  matches a banner's (since 0943): by game id; through the schedule recording it on one of the item's `channels` (as
  C-R's `recording`; one still recording with no recording row yet is `unwatched`); an untagged guide recording whose
  airing overlaps the item's on one of its channels, or overlaps its time with a title naming a side (C-T and C-S team
  names, C-Q nicknames and codes) or the C-V event; an F1 guide recording by C-Z's F1 rules. `watched` is null.
  `will`: an upcoming schedule (scheduled or waiting) or an enabled game rule naming the item's card id. Else null.
- A period of one event (a Test day, a tennis or golf round, a UFC card part) takes the event's recordings whose airing
  overlaps the period's time (its `start` to the next period's start, else its `end`, else a day), else a schedule
  for the event starting then (`will`).
- `spoiler` (rule 12, round 50's form): `unwatched` when a finished or live item here is `unwatched` or `partial`; then
  those items' results are null (C-T/C-Q scores and C-Q `situation`; C-P `top`; C-S `innings` emptied, `summary`,
  `crease`, a match's `result`, `others[].scores` and `line`; C-V tennis `sets` and `winner`, and the players of a
  match outside an opening round nameless (`name`, `country`, `seed` null: they say who won before; since 0997 the
  opening round by its name, never the draw's first round present, and `followed` only the names shown), golf `pos`,
  `toPar`, `rounds` and `status` with the field by name, UFC `result` and `winner`; such an event carries
  `resultsWithheld: true` (since 0997, C-V) and
  `events[].hidden: true`). Since 0946 `unwatched` also when the side data's competition has a recording of this login
  not fully watched, whatever period is returned (`?period=`): C-T, C-Q and C-P, as C-Z's ladder guard judges it (a
  recording naming a game under the league's ESPN paths, or naming none whose title names one of its teams or, F1, F1 itself (F1, Formula 1:
  since 0947 "Grand Prix" or "GP" alone is not F1, and a title naming another series, MotoGP, IndyCar, Formula E, F2…,
  never is);
  the NFL from its season's 1 July, F1 its calendar year; a recording of a returned item not begun does not count;
  also a DVR schedule linked to a game of the competition by game id whose recording window is open (from its start
  less the start-early to the scheduler's stop: since 0950 a schedule past its stop counts for nothing, even before it
  is marked missed; since 0953 the stop is the effective one, an overrun's event stop included), with no recording
  yet, whatever period is returned, unless that game is known not to have begun (since 0953 only on affirmative
  evidence: its start still ahead, by its item here shown scheduled or by the score collector's catalogue, and no play
  the catalogue confirmed, which overrides a stale or delayed `scheduled`; unknown is protected. Since 0954 play is
  confirmed only by a live, break, suspended or finished state, never an unknown one). Since 0954 an item's or
  period's `will` never comes from a schedule past its effective stop. Since 0955 a schedule whose cancel is under way
  counts for nothing here (nor on C-Z's banners). Since 0956 an item is matched by the same target as C-Z's events and
  C-R's cards (its sides' names with the score collector's aliases: "Spurs"), and one rule decides what is left out as
  not begun, for recordings and due linked schedules alike: affirmative evidence only, as above (a recording of a game
  shown `scheduled` that the catalogue says is played counts). Since 0957 the competition-wide guard is one rule with
  C-Z's: a guide recording counts when its title names any team of the competition by the score collector's names too
  (4+ characters: "Spurs"), whatever period is returned; since 0958 from a durable index the catalogue's pruning never
  empties, so such a recording protects as long as it is not fully watched. F1's season guard names F1 only (C-Z's
  F1 banner uses this same classifier since 0958); since 0959 also a bare "Grand Prix" or "GP" title naming a race of
  the season's calendar ("Australian GP"), aired from three days before that race on (any such title while the calendar
  is not yet read), never one naming a rival series. Since 0960 the calendar is the one read with the page whose
  results and standings are sent (a refresh that fails after reading a new season's calendar changes nothing), and a
  race is named by the guide join's place rule ("Brazil GP" is the São Paulo Grand Prix). Since 0961 exactly as the
  guide joins it (its parsed location and place rule: "Barcelona GP" is the Barcelona-Catalunya Grand Prix); a title
  naming no place ("Grand Prix Highlights") names no race once the calendar is read; since 0962 a sponsor alone is no
  place ("Qatar Airways Grand Prix Highlights"), and a rival series is recognised however it is punctuated ("Moto-GP",
  "Formula-2", "Indy-Car"). Since 0963 the race's own ESPN title (sponsored) is compared with the guide title by the
  guide join's own place test, sponsors dropped on both sides ("MSC Cruises Barcelona GP" is the Barcelona-Catalunya
  Grand Prix; "MSC Cruises GP" names no race), and the guide join no longer takes a sponsor-only title for any race;
  since 0964 nor does ESPN's live check (a "Pirelli Grand Prix" listing keeps the guide's replay flag). Such a schedule
  makes its begun game `unwatched` too, whatever channels it shows, where before it was `will`; since 0950 so does every
  active schedule C-R's channel and airing rules match to its card, each judged on its own, while it has no recording
  here or one not fully watched; since 0953 a schedule past its effective stop never marks a card nor counts);
  then only the side data is withheld and the returned items keep their scores unless themselves blocked.
  `spoilerFree` (the account's switch) or `unknown` (its recordings, or since 0950 its schedules, cannot be read): every
  item's results are null. In all three the side data is not sent (since 0944; a client before round 50 ignores
  `hidden`), only what draws the hidden state, in the shapes the old decoders take: C-T `standings: { groups: [],
  hidden: true }`; C-Q `standings: { divisions: [], conferences: [], focus, hidden: true }` and every game side's
  `record` null; C-P `results: { kind, title, date, rows: [], hidden: true }`, `standings: { afterRound, drivers: [],
  constructors: [], hidden: true }` and the grid (`drivers`) by name; C-S `series` with every match's `result` null and
  `hidden: true`, the lead's `seriesLine` null; C-V `lastWinner` null. Clients show "–" for a hidden score and "Hidden
  until you've watched" where `hidden` is true. A freeze at the last fully watched point is not done yet.

**NFL conferences and golf's field** (since 0935).

- C-Q `standings` (when present) gains `conferences: [{ name: "AFC"|"NFC", teams: [{ abbr, name, wins, losses, ties, pct,
  seed, followed }] }]`, each conference's teams by playoff seed (1–16, then any without a seed by `pct`), `pct` the win
  share to three places (ties count half; null before a game), `name` the team's short name ("Bills"); and `focus`, the
  conference of the account's followed NFL team (its C-U NFL names or C-Q `following.NFL`: full name, nickname or
  abbreviation, any case), else `"NFC"`. `followed` and `focus` are the account's, set by the route. `divisions` stays.
- C-V golf events gain `fieldCount`, the whole field's size; `leaderboard` stays complete (the client trims to 9 and
  "All N players ›").
- `offSeason` is as above (C-T, C-Q, C-P, C-S, C-V where derivable, else null).

### C-AB. Guide categories, per account. Flag: `guideCategories` (1025)

Each account orders the live categories the admin brought in (web Sources) and hides some from its own Guide, synced to
every device signed in to it (like C-U). A new account sees every category in the provider's order. Hiding is the
account's view only: the admin's Sources switch still decides what PigTV carries. Stored per account, apart from
anything a sync writes.

- `GET /api/library/categories` (any user): the same row shape (`id, sourceId, name, channelCount, sport`), now in the
  account's order with the categories it hides left out, so builds before the flag get it too. A category the account
  has not placed yet (new since it last saved) is shown, after the placed ones; one the admin hides or removes drops out
  (and comes back in its place if it returns).
- `GET /api/library/categories?all=1`: every admin-visible category, the shown ones in the account's order then the
  hidden ones, each also with `hidden` (bool) and `position` (its index in this list).
- `PUT /api/me/guide-categories` `{ order: [{ sourceId, id }], hidden: [{ sourceId, id }] }` (any user): the whole list,
  last write wins. Both lists are required (two empty lists reset the account to the provider's order); 400 `{ error }`
  otherwise, changing nothing. `order` is the account's order (shown and hidden); `hidden` the ones it hides; categories
  the admin does not offer and repeats are dropped. A category the lists do not name (away for now, or back since the
  client read the list) keeps its stored choice and place (1026, 1027). Answers the `?all=1` list. The web reads `?all=1`
  and its Guide filters All and the category list itself from `hidden`, as the Apple app does (Favourites ignore hiding).
- The Guide's All, on request: `library/guide` and `library/channels` with `hidden=omit` and no `category` (and, for
  `/channels`, no `search`) leave out the rows in the account's hidden categories; a channel also listed in a shown
  category keeps that row; `total` and cursors follow. Without `hidden=omit` both answer every row as before (1026):
  clients filter Favourites from the same rows, and Favourites ignore hiding. The Apple app filters All itself from
  `?all=1`'s hidden set.
- Search, Sport, Favourites, recent, recordings and recording rules ignore the hidden set.
- `library/channels` answers also carry `revision` (string, additive, #490): it changes when a provider update or an
  administrator's change alters what is listed or its order (not when an account's own hidden categories do). A client reading every page starts again when a page's `revision` differs from the first's.
- `library/guide/version`: once an account has saved, its version gains `:c<rev>`, which moves with each of its saves,
  so its other devices reload the Guide (and should read `library/categories` again). Other accounts' versions do not
  move. The value stays opaque.
- Apple (1.2.0): the Guide's Category button opens a list card (All, Favourites, the Sport row when any category is
  marked sport, then the shown categories); "Edit categories…" opens Settings › TV Guide › Categories, where Select
  shows or hides and holding Select moves a row (D14). A stored Guide filter naming a hidden category falls back to All.

### C-AC. Upcoming to the end of the season, paged. Flag: `sportUpcoming` (3.14.0, #437)

`GET /api/sports/upcoming` (any signed-in account): the account's coming games and events, in start order, a page at a
time, reaching the end of each followed team's season. Additive: `/front` (C-R) and `/events` (C-I) are unchanged, and a
client that gets 404 keeps building Upcoming from `/front` as before.

- Query (all optional):
  - `scope`: `following` (default; any other value reads as it): cards with `followed: true`; `all`: every card of the
    account's followed competitions. Past `horizon` that is their stored games 14 days ahead, and with `league` as far as
    they are stored (the season's end); a followed team's games and a followed person's calendar reach the end of their
    season either way (#544; before it, `all` listed only those two past `horizon`).
  - `league`: a canonical league name (C-U); only that league's cards. A client's competition filter sends it: without
    it the list ends at 14 days for a competition with no followed team.
  - `team`: a followed name exactly as `teams[league]` gives it; only cards with that name as a side, or, for a driver or
    player, the calendar of their series or tour.
  - `limit`: 1–100, default 40; a value outside is clamped (one that is not a number reads as 40).
  - `cursor`: the previous page's `nextCursor`, unchanged (opaque). A bad one answers 400 `{ error: "badCursor" }`.
- Order: `start`, then `id`. A page holds the items strictly after its cursor's item, so a card that moves (a new time at
  the daily refresh) can be seen twice or skipped across pages; a client that reloads from the first page is exact.
- Answer: `{ now, timezone, spoilerFree, horizon, complete, items: [card], nextCursor }`.
  - `horizon` (ms): the end of the near window (the collector's 72 hours, as `/front`). Items before it are `/front`'s
    own cards (C-R `games[]`, each with its channels and recording state), still to start (`status: "scheduled"`, on air
    before play included); a `/front` card from `horizon` on (a next round) is not. The near window always wins: a game it
    holds is never also a schedule card.
  - Items from `horizon` on come, with `scope=all`, from the server's stored games of every followed competition (below), and
    for a follow from season schedules, read once a day per follow (kept 24 hours; a football read
    missing its games ahead, or any failed read, is retried after 15 minutes). Between seasons they are the next
    season's games, once ESPN lists them (4.2.1, #458).
  - `complete`: false when a season schedule or calendar could not be read (ESPN failure, including a failed refresh or
    a read over a day old), or a followed team's ESPN id is not known yet: those follows' items past the horizon are
    from their last good read while it is under 7 days old, else missing until a later read works; the near window is
    always there. A client may say some games could not be loaded.
  - `nextCursor`: a string, or null on the last page.
- Every item carries `source` (`"scoreboard"` | `"schedule"` | `"calendar"`) and `listed` (true when the guide lists
  an airing: `channels` is not empty).
- A `schedule` card (a followed team's game past the horizon; with `scope=all`, any stored game of a followed
  competition, `followed: false` and no `followedSides` unless a followed name plays, `homeAway: null`) is a C-O card drawn like a future game: `id` (the id the
  scoreboard gives the same game, `espn:<path>:<eventId>`, so a card keeps its identity as it enters the near window),
  `league`, `start`, `end: null`, `status: "scheduled"`, `freshness: "unavailable"`, `title`, `competitors[]` (`name`,
  `abbreviation`, `logo`, `homeAway`), `venue` or null, `followed`, `followedSides`, `competitionLogo`,
  `channels: []`, `listed: false`; no `scores`, `situation`, `recording` or `will`. `timeValid: false` when ESPN gives
  only the day (time to be decided): show the date only; absent when the time is known. Clients show date and time,
  and whether it is set to record (below), until listings exist. Only games in a league the account follows in that sport (the near window holds
  only those).
- With `scope=all` the International groups keep C-R's rule past `horizon`: with a followed nation, its games and the
  tournaments only. These games come from what the server stores about once a day, so they never make `complete` false. A
  game with both sides undecided is left out until one is known, and one ESPN no longer lists goes within about two days.
- A `calendar` card (a followed driver's or player's series or tour: F1, IndyCar, NASCAR, tennis, golf; with `scope=all`
  every followed competition of individuals, MotoGP, Supercars and UFC too, `followed: false` where nobody followed takes
  part) is one event of
  the season's calendar: `id` `"cal:<league>:<espnId>"` (an entry ESPN gives no id: `"cal:<league>:d<YYYYMMDD>-<name>"`,
  from its start and name), `league`, `title` (the event's name), `start`, `end` (its last day) or null,
  `status: "scheduled"`, `competitors: []`, `venue` or null, `followed`, `competitionLogo`, `channels: []`,
  `listed: false`. Once inside the horizon the near window's own cards (sessions, rounds) replace it; a race weekend
  whose first session is inside the horizon has only those, so a race just past it appears as the horizon reaches it.
- A postponed or cancelled game leaves at the next daily read; until then it can show at its old time.
- Recording a `schedule` card: `POST /api/recordings/rules` `{kind:"game", gameId}` with the card's `id` (accepted since
  1.4.3). The rule waits and books at the real start once the game is near, never at the stand-in time of a
  `timeValid: false` card. The card carries no `recording` or `recordWhenListed`, so the client marks it from the rules
  and schedules. A `calendar` card's id is refused: the client waits for listings (`listed`) and says so (#540).

### C-AD. App alerts. Flag: `alerts`

PigTV's own alerts on the iPhone and iPad, sent through Apple. The account has a switch for each kind (all on until switched
off) and quiet hours; each device has its own on and off. The Apple TV and the web register nothing.

- `GET /api/alerts` → `{ available, kinds: [{ id, group, on }], quietHours: { on, from, to }, devices: [{ installId, name,
  platform, on }], reminders: [gameId] }`. `available` false: this server has no push key, so hide the page. `kinds` are the ones this account can
  have, in order; a client shows those it has words for, and a new kind starts on. `quietHours` are `HH:MM` by the server's
  clock; off at first (22:00 to 07:00 once switched on). An end in the hour that clock shows twice (daylight saving
  ending) is its second time; hours that both begin and end in that hour apply each time round.
- `PUT /api/alerts` `{ kinds?: { <id>: bool }, quietHours?: { on?, from?, to? } }`: only what is named changes; the answer is as GET.
- `PUT /api/alerts/devices/:installId` `{ token, platform: "iPhone" | "iPad", name?, on? }`: at every launch once the person has
  allowed alerts, and when Apple gives another address. `installId` is a UUID the app makes once and keeps to itself; `token` is
  Apple's address in hex. Whoever is signed in on the app gets its alerts. 409 `{ code: "unavailable" }` without a push key;
  409 `{ code: "newId" }` when another account's app has this `installId` at another address: make a new one and send again.
- `DELETE /api/alerts/devices/:installId` when signing out. A new password, a removed paired device and a deleted account stop
  its alerts by themselves: it registers again at the next sign-in.
- `POST /api/alerts/devices/:installId/test` → `{ sent, reason? }`: a test now, whatever the switches. `reason`: `unavailable`,
  `notReached` (Apple could not be reached or refused the key), `registerAgain` (the address is dead), `refused`.

- `PUT /api/alerts/reminders` `{ gameId, on }` → as GET: Remind me, for any game still to come (a C-R card's `id`), the account's on
  every device. 404: not in the fixtures, or begun. 409 `{ code: "full" }` past 200.

| `kinds[].id` | When | To | `category` |
|---|---|---|---|
| `gameStarting` | 10 minutes before a followed team's or person's game; a race and its qualifying, not practice; never a golf or tennis tournament | who follows it | below |
| (`gameReminder`, no switch) | The same, for a game with Remind me; in quiet hours too, and always `time-sensitive` | who asked | below |
| `gameChanged` | It moved by 15 minutes or more, was postponed, called off or put on again, once that has stood for 10 minutes, when it was or is due within 48 hours | who follows it or asked | `GAME_CHANGED` |
| `sportWeekend` | Friday 6 pm: the games of who is followed, to the end of Sunday | who has one | `WEEKEND` |
| `recordingReady` | It can be played | who booked it | `RECORDING_READY` |
| `recordingProblem` | It failed, was missed or was cut short | who booked it, and admins | `RECORDING_PROBLEM` |
| `recordingClash` | Two do not both fit and nobody has chosen, while the later start is still to come | who booked either | `RECORDING_CLASH` |
| `gameNoChannel` | 24 hours before (at 6 pm the day before, by the server's clock, for one that starts from 10 pm to 8 am) a game that a team's or a one-game recording rule wants, while no channel lists it and nothing is booked for it; once a game, again if it is put off to another day. Never for a whole-competition rule | who made the rule (admins, if nobody) | `GAME` |
| `providerDown` | A provider has been down for 10 minutes; when it works again | admins, as all below | `SERVER` |
| `diskLow` | Recordings will soon have no room, or have none; when there is room again | | `SERVER` |
| `subscriptionEnding` | 7 days before a provider's subscription ends, and 1 day | | `SERVER` |
| `dataStale` | The guide runs out within 36 hours, or fixtures a recording rule needs are a day old, and once more, as critical, at three days; when they update again | | `SERVER` |
| `updates` | #679: a provider's channel list, or the guide, has been held back or has failed for a day (the main provider's list, its guide, a backup's list or a separate guide); when it updates again. And at once: groups of channels on screen that are no longer in a provider's list, by name, with how many channels they had (not one renamed or put with another that is shown) | | `SERVER` |
| `newDevice` | A device was paired, by anyone; not to that device itself, whose own changes to the switches and quiet hours do not count for it | | `NEW_DEVICE` |
| `backupFailed` | Two nights without a database backup; when there is one | | `SERVER` |
| `recorderOff` | The recorder could not start and has been off for 10 minutes, booked recordings or not; when it runs again | | `SERVER` |

- The payload: `aps.alert` `{ title, body }`, `thread-id` = the group, `category` (the app's buttons), `interruption-level`
  (`time-sensitive` only for Remind me and a clash within the hour), and `pigtv`: `{ kind, scheduleId, recordingId? }` or `{ kind, gameId, badges? }` for one (the server's own: `{ kind }`), `{ kind, count }`
  for several, `{ kind: "test" }`. Every one also has `to`: the `installId` it was sent to. The app acts on an alert only
  while it still holds that id (it makes a new one at sign-out); one without `to` only opens a page. Several recordings ready
  at once have the category `RECORDINGS_READY`, which has no buttons.
- `PUT` (required) and `DELETE` of a device take `seq`, a number higher than the app's last write (a time in milliseconds). A `PUT`
  older than a write already seen for that id or address, or than the id's removal, answers 409 `stale` with `seq`, the
  highest seen: the app carries on from above it and sends once more (its clock may have been put back). The app makes a
  new `installId` whenever alerts go off or the account changes. A `seq` more than ten years ahead of the
  server's clock is refused with 400 and nothing is kept (a DELETE with one still removes the registration); the app ignores such a number in a refusal. A server without these (a step back) sends no `to`, and
  its alerts' buttons only open a page.
- **Never a score or a result.** A game is its two sides, or "your game" when they are not known. With Hide scores on, a finals game is
  only its stage, in this server's own words ("your semi-final"), never the feed's; a game whose stage
  is not known is "your game", unless its competition has no finals. Any other
  recording is its title, or "your recording" when the title could carry a result, a sport rule booked it, or Hide scores is on. With
  Hide scores off a guide's own title may still name a result in words this server does not know. A
  final, a game of a series or one of an unknown stage that is called off is not told at all: it can mean it was not needed (one of an
  unknown stage is told to who set Remind me for it, with Hide scores off). No length of a recording, picture, channel, provider or error text either.
- One alert a thing. Recordings of a kind within 30 minutes share one, which takes the first one's place on the device. In quiet
  hours it waits for their end, and says then what is still true: one already watched, deleted or dismissed is left out. One about
  a recording the account has on screen is not sent. A clash found in quiet hours whose later start comes before they end is not
  told: a recording that is missed for it is, in the morning. Who books by hand what clashes is told by the app then, so only the
  other recording's owner gets an alert.
- What was there before the first device registered is never told; what ends from that moment on is. A server that stops just as it
  sends may send an alert again: it takes the first one's place. Apple keeps an alert for a phone that is off until it is of no
  use (two days for a recording), so one can arrive after someone else has signed in on it.
- Games: `category` is `GAME_WATCH_RECORD` (a channel lists it), `GAME_WATCH` (and it is set to record, which the words say), `GAME`
  (no channel lists it, which the words say, or the server could not tell), `GAMES` (several that start within 15 minutes).
  `badges`: both sides' crests in the card's order, public ESPN addresses (`https://a.espncdn.com/…`), sent with
  `mutable-content: 1` so the app can draw them; absent when a side has none or may not be named. A time ESPN has not settled
  is never gone by, nor is a game ESPN has dropped. A change is told against what the account last heard of that game, so one taken back in between is not, and one held through the night
  says how it is in the morning. A game put off is told as on again whenever it gets a new day. `recordingReady` about a game takes the place of that game's own alert.
- The server's own alerts never name a provider ("Your main TV provider"); `updates` names a group of channels that is gone, as the provider's list calls it. Only an admin's `kinds` have them. A problem is said
  once, its end (once it has held for 10 minutes) once to who was told of it, the same one again once its end was told, else no sooner
  than two hours later, and again each day it lasts only while a recording is due within a day. `recorderOff` is remembered only while the
  server runs (its cause is a database that cannot be written to): once a run, also to a device that registers meanwhile.
