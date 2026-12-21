# Server dead-weight sweep (restructure phase 0b), 21 Dec 2026

Builds 1136 and 1137, server 4.0.0 (major: four routes are gone). Refs #291, #468.

| What | Found | Done |
|---|---|---|
| Files | knip 6, with and without tests as entries: every `server/` file is reached | nothing to remove |
| Exports | 1 function only a test called (`compositeChannelId`); 118 exports used only inside their own file | the function is gone; the export lists shrink as each module converts to TypeScript |
| Routes | 148 operations against the PR 467/470 inventories: four called only by Apple builds before 1.18.0 | 1136 removes them (Mark: "Retire them now"). `live/stream.m3u8`, the live epoch files and the transcode segments look unused but are named in playlists: kept |
| Columns | `playlist_items` parent_id, container_extension, rating, year, added_at (and is_favorite on older databases); `categories.parent_id`: no code reads them, and no sync in the previous release writes them | 1137 drops them (Mark: "We can drop anything that's not used") |
| Tables | `sports_follow` (D-57); `channel_history`, which only the retired `/library/recent` read | 1137 drops both, and the code that noted each play (Mark: "Drop it", asked separately: it is household data) |

**Kept:** `retiredSettings` (it still filters what an older client sends), the start-up backfills (#291 item 4: they complete
rows current code writes), the relay, standby and shared-ingest switches (#291 item 1: playback path, needs production's
settings and a capture), and the keyword branches of `compileFollow` (#291 item 2: recording rules use them).
Bookkeeping columns written and never read (`updated_at`, `created_at`, `saved_at`) stay.

## Rollback rehearsal (local, real servers and `scripts/fake-provider.js`)

1. 1135 (`f938d92`) set up, synced (56 rows, 3,377 programmes), stopped; 100,000 rows of 600 bytes added.
2. 1137 started on a copy of its data: ready in 2.1 s, one line logged with what was dropped, the same guide, a sync succeeded.
3. 1135 started on 1137's data: the same guide, a sync succeeded, no error logged, `/library/recent` answers (empty).

A rollback is safe but does not bring the old watch history back: only the copy `dbBackup.beforeMigrations` takes before
1137 first opens the database has it. **Still to do before release:** the same on the Unraid rehearsal container, by digest.
