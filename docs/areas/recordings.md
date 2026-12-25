# Recordings

A schedule (made by hand or by a rule) is started by the engine, captured in pieces, then joined and prepared for playing.

| Looking for | File in `server/` |
|---|---|
| The addresses clients call | `routes/recordings.mts` |
| The timer, a start, what an exit means | `services/recordingEngine.mts` |
| Making, moving, cancelling a schedule | `services/recordingSchedules.mts`, `services/recordingRemoval.mts` |
| The end of a booking from the guide follows its game | `services/recordingGameLink.mts` |
| File names | `services/recordingNames.mts` |
| A rule's booking goes to the home broadcast (D-101) | `services/recordingHome.mts` |
| Clashes, and which one wins | `services/recordingClash.mts` |
| "Record my team", "record this series" | `services/recordingRules.mts` (its parts: `ruleShared`, `ruleCandidates`, `rulePairing`), `services/gameRuleLife.mts` |
| When it stops (guide end, game over) | `services/recordingGuideEnd.mts`, `services/recordingWindow.mts`, `services/sportOverrun.mts` |
| The running capture and its provider | `services/recordingCapture.mts`, `services/recordingRoute.mts`; off a provider that had dropped out, onto a free copy: `services/recordingMove.mts`; one that joined a broadcast on air gives way: `services/recordingMakeWay.mts`; wrongly stamped Dolby sound: `services/soundClock.mts`, `services/recordingSound.mts` |
| Pieces, joining, work folders | `services/recordingSegments.mts`, `recordingEpochs.mts`, `recordingPieces.mts` |
| Parts in different formats: what differs, one MP4 of them, what it lacks | `services/recordingParts.mts`, `mp4Join.mts`, `recordingJoinChild.mts` |
| Playable file, sound, breaks, thumbnails | `services/recordingMedia.mts`, `recordingPost.mts`, `adDetect.mts` (`adBreaks.mts`, `adBreaksChild.mts`: our own look; Comskip is the backup), `recordingThumbs.mts` |
| Watching while it records | `services/recordingWatchCopy.mts` |
| Sending the file, share that hangs | `services/recordingFileServe.mts`, `recordingReader*.mts`, `shareFs*.mts` |
| Deleting while a job runs, jobs keeping apart | `services/recordingOwners.mts`, `services/recordingJobs.mts` |
| Starting it, until it runs; after a restart | `services/recorderStart.mts`; `services/recordingStartup.mts` |
| Rows as clients see them; the tables | `services/recordingRows.mts`; `db/recordingsDb.mts` |
| Folder space and health | `services/recordingsFolder.mts`, `recordingFolderHealth.mts` |

**Read as needed:** [`architecture/recording.md`](../architecture/recording.md) (its headings match the rows above) ·
[`CLIENT-CONTRACT.md`](../CLIENT-CONTRACT.md) C-L (watch while recording), C-M (rules, clashes, cancel, rows), C-N (artwork).

**Tests** (`node --test test/<name>`):
- Schedules, clashes, names: `recording-schedule-edit*`, `recording-clashes*`, `recording-cancel*`, `recording-names*`, `recording-window*`
- Rules: `home-broadcast*`, `recording-rule*`, `sport-stop-cancels*`, `sport-card-recording*`
- Capture and joining: `recording-segments*`, `recording-failover*`, `recording-move*`, `segmented-always*`, `ingest-recordings*`, `recording-ffmpeg-stop*`, `recording-stop-timers*`, `recording-placeholder-file*`
- Ends: `recording-guide-end*`, `recording-event-end*`, `recording-game-*` (`recording-game-link`: booked from the guide)
- Files and share: `recording-parts*`, `recording-prepare*`, `recordings-async-io*`, `share-*`, `recording-download*`, `recording-thumbnails*`, `recording-mp4-audio-joins*`, `recording-codec-probe*`, `recording-artwork*`, `ad-detect*`, `ad-breaks*`
- Lists and web: `recordings-*`, `web-recording*`

**Neighbours:** a game's recording reads sport's data (`services/sportDue.mts`, `sportPageRec.mts`, `sportWatchState.mts`). Losing a
recording is the worst fault here: always the Codex review (AGENTS.md › Reviews).
