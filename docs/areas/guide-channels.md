# Guide and channels

A sync reads each provider's playlist and guide into SQLite; clients browse one lineup with stable ids, numbers and logos.

| Looking for | File in `server/` |
|---|---|
| The addresses clients call | `routes/library.mts`, `routes/favorites.mts`, `routes/me.mts`, `routes/logo.mts` |
| Admin pages' addresses | `routes/channels.mts`, `routes/lineup.mts`, `routes/epg.mts` |
| Syncing a playlist and guide | `services/syncService.mts` (its parts: `syncChecks`, `guideWrite`, `guideReach`, `guideEntries`, `channelWrite`, `channelRows`, `relinkDebt`), `m3uParser.mts`, `epgParser.mts`, `providerFetch.mts`, `feedCheck.mts` |
| An id that survives a reshuffle | `services/stableIds.mts`, `services/channelIds.mts` |
| Hidden channels | `services/hiddenChannels.mts`; shown groups gone from the provider's list (#679, for the alert): `services/goneGroups.mts`; a channel named by a settings page: `services/listedChannel.mts` |
| Numbers, categories, picture quality | `services/channelNumbers.mts`, `guideCategories.mts`, `channelQuality.mts`, `channelMeasurements.mts` |
| Which guide belongs to which channel | `services/epgMapping.mts`, `services/eventChannels.mts` |
| Fast guide pages, "has it changed?" | `services/guideIndex.mts`, `services/libraryRev.mts` |
| What a programme carries; tidying names | `services/programmeFields.mts`; `services/textCleanup.mts`, `services/textFold.mts` |
| Search | `services/librarySearch.mts`, `services/programmeSearch.mts` |
| Logos | `services/logoCache.mts`, `services/epgLogoFallback.mts` |

**Watch for:** read `epg_live`, never `epg_programs`; a row with a `stable_id` never falls back to its stored `pos_N`; a change
made at sync shows only after a sync (AGENTS.md › Gotchas).

**Read as needed:** [`ARCHITECTURE.md`](../ARCHITECTURE.md) › Channel identity, Channel numbers, Guide and EPG, Logo cache ·
[`CLIENT-CONTRACT.md`](../CLIENT-CONTRACT.md) §2, C-A, C-G, C-X, C-Y, C-AB.

**Tests** (`node --test test/<name>`):
- Sync: `sync-*`, `epg-*`, `sync-keeps-lineup*`, `source-catalogue*`, `event-channels*`, `badge-strip*`, `backup-sync*`
- Identity, hidden, favourites: `stable-id*`, `hidden-channels*`, `favourites-*`, `favorites-*`
- Guide pages: `guide-*` (`guide-perf*` and `guide-scale*` are speed tests)
- Lineup, search, logos: `lineup-editor*`, `channel-*`, `library-*`, `logo-*`

**Neighbours:** linking a channel to its copies at other providers is in [Providers](providers.md); sport reads the guide
([Sport](sport.md)).
