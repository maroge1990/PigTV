# Recordings

The DVR: scheduling, capture, failover, segmented recordings, rules, artwork, and who owns each file. Recordings take a
provider connection like a viewer (admission: [`../ARCHITECTURE.md`](../ARCHITECTURE.md) › Ownership, admission and
accounting) and read through the shared ingest ([`ingest.md`](ingest.md)). The contracts the Apple client uses are C-L,
C-M and C-N in [`../CLIENT-CONTRACT.md`](../CLIENT-CONTRACT.md). What a user notices is in
[`../PRODUCT.md`](../PRODUCT.md) › Known limitations.

## Recordings

**Recordings** (`recordingSchedules.mts`: making, changing and settling schedules; `recordingRemoval.mts`: cancelling and deleting; `recordingEngine.mts`: the tick, starting parts and what their exit means; `recordingRoute.mts`: which provider and
connection a recording uses; `recordingCapture.mts`: a running part's stall watch, fast-read check and stop; `recordingStartup.mts`:
what a restart does, wired by the engine, never requiring it; `recordingMedia.mts`: probes, MP4 remux, native playback,
preparation; `recordingPost.mts`: break detection; `recordingJobs.mts`: which recording each job is on)
- `scheduled → waiting → recording → …`, where `waiting` = due but held back, by a viewer on the provider's stream or (0324,
  #12) by the recording slot (`error` "Another recording is using the recording slot."; missed with its own text) (listed,
  cancellable, duplicate-checked).
- **One connection, one stream (D-28, 0324, #12).** The limit (D-93, `streamCoordinator.recordingSlots()`: the enabled providers' connections less one, at least one) counts connections, not
  recordings: recordings on one shared ingest are one (`recordingConnections()`). A due recording passes the cap without
  a slot only when its resolved candidate has a live ingest that a running recording reads (`sharedRecordingKey()`);
  `chooseProvider()` then gives it that candidate (0326, #137), and at the cap its start is abandoned back to waiting if
  the feed it gets is not that one (`joinedAsPromised()`, 0325, #133). Clashes
  are shown when scheduling: `listScheduled()` adds `conflictsWith` (up to ten ids) to each upcoming schedule that, at
  some moment of its window (with pre/post padding, and a sport event's overrun once it runs over), is one of more connections than the cap or than the
  providers with those channels can give (each is put on its own provider's pool or a linked backup's; `clashOutcome()`, one sweep over the windows' boundaries with live schedules grouped by connection, #134, #138). With shared ingest on a channel's
  schedules share one connection; with it off each needs its own (#135). A running one counts where it is, so it may warn of one that
  frees itself. `POST /recordings/schedule` answers with it too; the web guide's toast and
  Recordings list say it.
  **Who wins (0410, D-42):** at each overloaded moment connections are given out in rank order (`outranks()`: running,
  then chosen (`chosen_at`), then earliest made); a schedule on one that does not fit gets `beatenBy` and, when due,
  waits whole with the winner named (`clashReason()`), even if a connection is free then, so it never holds the
  connection the winner needs later. `chooseScheduled()` ("Record this one instead") never stops a running recording.
  0411: holds count what is certain (`hard`: the limit and, since D-93, the pools, a running recording free to be on any of its own); a loser
  keeps its winner (`clash_winner`) until that is cancelled, deleted or missed, so it never records the part after it,
  and once that winner has recorded or failed it holds nobody back itself (`waitsNow`, #575);
  a choice made while another start is under way makes that start re-check (`choiceEpoch`, `startStillWanted()`).
  **A join (24 Dec 2026):** a rule's booking of a broadcast already on air (`ruleCandidates.onAir`), marked in `schedule_joined`. PigTV must
  record what it would have without it, so there is one at a time, and only while nothing else is recorded or due before its end
  (`inJoinsWay`): it is not made, or taken back, otherwise, and stopped, spare connection or not, 45 s before another recording is due
  (`recordingMakeWay.mts`). Nothing waits for that stop but a recording whose connection it still holds (`overLimit`), and that one takes another copy that is free at once first (`heldByJoin`); it waits the few seconds all the same where that copy has wrong sound, has just failed or would cost another booking. The clash rules and the count of
  connections left for a recording never see it. It is the booking of every rule that follows its game (`shareJoins`; cancelled before a rule had noted it: `joinRefused`, until the game is asked for again, `asked_at`). It holds back no showing still to come
  (`findActiveByGame`, the rules' pairing). A viewer's choice, or asking for it themselves, makes it a booking like any other, with the longer of the two finish-late minutes.
  **Where it starts (D-93):** `placeFor()` takes, of a shared connection open for its channel and the free providers, the first that costs no
  other booking (`costsOf()`; one waiting for a winner it lost to counts only in choosing between providers, never to wait or ask), then the first that costs only later ones; at each of the two a copy with wrong sound (#549) comes last (D-98); else it asks a viewer where that costs no earlier one; else it waits with
  `clashReason()` and no `clash_winner`, so it starts once such a provider is free; the list gives it `beatenBy` (`sparing`, from the engine's last look), so it can be chosen instead. A recording going on after a break picks the same way but
  never waits for a booking. A running recording's connection is joined unweighed only when it lasts as long; two pools for one channel are two connections. One whose providers are all held by recordings waits ("Waiting: another recording is using the provider's
  connection"), no viewer is asked, and the list gives it `beatenBy` (`shutOut()`).
- **Start and stop are never stored** (0444, #49): every reader works them out from `program_start`/`program_end` and
  `pre_buffer_min`/`post_buffer_min` (`findDueToStart`, `stopTimeOf()` with the event stop and its cap). So
  `editScheduled()` ("Change recording", `PUT /recordings/scheduled/:id`) only changes those two columns; for a running
  recording only finish-late, then `armHardStop()` re-reads the stop (as `followGuide()` does). A stop at or before now
  is refused. An edit bumps `choiceEpoch`, and `startStillWanted()` refuses a start whose re-read row is no longer due
  (0445), so a start under way re-checks its clashes and its start time.
- File names use the server's local time, so **`TZ` must be set** (verified).
- Native playback is a `.native.mp4` remux of the file: `hvc1`, MP2→AAC, shared across concurrent requests, written atomically,
  sidecars deleted with the recording. `?async=1` answers 202 while preparing. Old HEVC sidecars are `hev1`: delete
  `*.native.mp4` for those once. **HEVC recording playback on an Apple TV is still unconfirmed.**
- **Every status change is logged** (0156, `setScheduleStatus()` wraps `scheduledDb.setStatus`): one line per actual
  transition, including the `missed`/`failed` paths in `tick()` and `reconcileOnStartup()` that used to change the status
  with no log line at all. A missed/failed schedule also stays listed for 7 days via
  `GET /api/recordings/scheduled?include=recent` (flag `scheduleHistory`) - the plain route is unchanged - shown on the web
  Recordings page ("Recent problems") and the Status page.
- **The recordings folder is health-checked, not just space-checked** (0157, `services/recordingsFolder.mts`,
  `checkRecordingsFolder()`): missing, not writable, a filesystem under 1 GB total (an unmounted network share or a stale
  Docker bind reads back this way, not as "missing" - what live testing actually hit), or free space below the configured
  minimum. Checked at startup and every 15 minutes (`recordingEngine.getFolderHealth()`, on `/api/status`, a warning banner
  on the web Status page); a warning is logged only on a state change.
- **A hung share cannot freeze the server** (0327, #8). The share is a network mount; a hung SMB server blocks a
  synchronous call (and fills libuv's thread pool for an asynchronous one), which froze every stream. File calls on it go
  to one helper process (`shareFs.mts`, `shareFsWorker.mts`) with a 5 s deadline; a miss kills the helper, a new one starts
  on the next call, and the folder reads `unresponsive` ("The recordings folder is not responding"). Killed helpers that
  have not exited (stuck in the kernel) are counted; with two, calls fail at once without forking more (0328, #142).
  Through it: the folder health check and the start pre-flight (`checkRecordingsFolderAsync`), `getRecordingsRoot`, a
  segmented recording's channel folder on the share, and the size of an older recording found in progress at a start.
  A capture's growth and the free-space check while recording read appdata, never the share. `/api/status`
  shows a cached free-space line refreshed in the background (`shareFs.diskInfo`) and never touches the share. Deleting
  a recording (0330, #141): a share that is not answering refuses it before it is retired ("The recordings folder is not
  responding…"; it stays as it was, its jobs still its own: 0331, #149). A second delete of the same recording joins the
  first, and a name another recording points at is never removed (0332, #151); a file the share stops answering on partway is listed in `recording_cleanup` as
  `deleted`, with its identity, and removed through shareFs at the next folder check that finds the share answering (and
  at start), only while that name is still that file. At start, the size of a recording cut short by the restart (an
  unanswered one is kept as `completed`, size unknown) and the removal of what interrupted compressions and old MP4s left
  go through it too; the queues wait for those as for the sweep. Putting a segmented recording's MP4 (or its .ts, or a
  kept original) on the share goes through it as well (#287): the name is journalled as `published`, with the file's
  identity, before the hard link, so a link that misses its deadline and lands later is still taken back. Each finish or
  move attempt first takes back what an earlier one journalled and never committed (while each name is still that
  file); EEXIST at a name that is the same file adopts it. A share that stops answering mid-publish leaves the recording
  in its state for the next try and does not count as a failed attempt (once the remux has failed its last attempt, only
  the .ts is retried). When the .ts fails too though every piece can be read, the share is at fault (#569): the recording stays `finishing`, plays from
  its pieces, and all of it is tried again after 15 min, then twice as long each time up to 6 h; it is `failed` only when a piece cannot be read. The bytes themselves (the MP4 moved from appdata, the segments joined into a .ts or kept
  original) are copied by a helper process of its own (`shareFs.copyInto`, #289), never by the server process: it reports
  after each 1 MiB chunk (flushed to the share every 32 MiB), and no progress for 30 s (`copyStallMs`) kills it and is a
  stall as above; a deletion kills it too, and either way its partial goes once it has exited. The byte-for-byte check
  that adopts a file found on the share as a kept original (`shareFs.sameBytes`) runs the same way. Playing or
  downloading a recording on the share (`/stream`, `media.mp4`, `/download`; #318): the first check is bounded (503 when
  the share does not answer), and the bytes of each request are read by a child process of their own
  (`recordingReader.mts` spawns `recordingReaderChild.mts` with the file and the range; it writes them to stdout, piped to
  the response), never on the server's thread pool. The child is killed when the response closes or finishes, and when
  it sends nothing for 20 s while the client is ready for more (`stallMs`; a player that stops reading is not a stall):
  the response is then cut, or answered 503 if nothing was sent. At most 8 readers exist at once, killed ones that have
  not exited included (`MAX_READERS`; a slot frees on the child's exit): beyond that a request is a 503 at once. Range handling and headers are as before (the download
  as `res.download` answered it); a file in appdata is read in-process. One finish or move per recording at a time. That remux's stall watchdog reads the file's size
  through it too, one check at a time; preparation still reads it in-process. `getRecordingsRoot()` only creates the final folder
  when its parent already exists. Settings → Recording → Storage refuses an unusable `recordingsPath` with 400 instead of
  saving it silently (`services/recordingsFolder.mts` `validateRecordingsPathSetting()`).
- **An unanswered "give up the stream" prompt no longer blocks a recording forever** (0158): if a due recording finds a
  live viewer on the provider's only stream, it still asks once (`streamCoordinator.js` `requestForRecording` /
  `pendingPrompt`), but takes the stream if nobody answers within `recordingPromptTimeoutMin`
  minutes (setting, default 3) of the recording actually becoming due - tracked as `dueSince` on the prompt entry,
  deliberately not from the earlier `announceUpcoming` lead-time notice. An explicit "Keep watching" (`declinePrompt`)
  still waits, however long. No new terminal-status value (a client sees an
  ordinary reclaim: a 404, its one-time re-resolve, then the existing `recording-in-progress` 409).

## Segmented recordings

- **Segmented recordings** (R3, 0218, `recordingSegments.mts`, with the runs in `recordingEpochs.mts` and the watch copy in `recordingWatchCopy.mts`; `segmentedRecordings`, **always on since 0494** (D-48):
  no switch: writes of it are ignored and a stored value never counts; contract C-L). Every recording is captured this
  way; recordings made by the older part-based path (one `.ts` per part, "Part N" in the list) still play, list and
  delete, and one of them left in progress is finished at the next start. A new recording is captured into `/app/data/recordings-work/rec-<id>/e<n>/` as
  4 s MPEG-TS HLS segments, one folder per ffmpeg run ("epoch"); the arguments (`captureArgs`) are a stream copy with `-f hls`,
  `make_non_negative` and `-output_ts_offset <seconds so far>` (make_zero would undo the offset), so the timeline runs on.
  Their input half is built in one place, `captureInput`: the provider's user agent, reconnect options and URL, or, on a
  shared feed, `-i pipe:0` alone (the ingest connects and reconnects).
  A failover or a restart continues the **same row** in a new epoch (no part 2; as often as it takes until the stop time: #288
  removed the cap of 20 resumes; gaps noted in `error`, each from the part's last growth, or its start when it never grew, to the next part's spawn, after any wait for its feed: #302; a part that wrote nothing adds to the current gap rather than counting another, and a restart counts from the newest epoch's last growth, or its start when it wrote nothing); a restart after the window finishes it. An outage that lasts to the stop time is noted as the last gap, "its last N s are missing" (#558, `noteMissingEnd`, in the same write as the end). A container stop (SIGTERM) before the end leaves it to resume, not finished
  (0490). A capture that ends before its stop time unasked, for any reason and with one provider too, continues
  the same way (0499, #260): at once after a minute's run, else on the next tick. A provider's failure with a backup
  also continues at once, but captures that fail that way within a minute, in a row, get one immediate try per provider
  of the route the run began on, then wait for the tick (#284); why each capture ended is logged. With every provider of the channel held back
  (quarantined or down), a recording's route is all of them, the one that last failed longest ago first (`plan(..., { keepTrying })`,
  #288; by when each failed, not when its hold ends), so its retries go round the providers until one is back. With another way that is not held back but has no free connection, those held back for a lost or refused connection are tried too (#558: `nextWay`, `withHeld`; from the next tick, never at once; every tick for 2 min, then once a minute: `retryOftenMs`, `retryEveryMs`), a part that recorded going back to its own stream first. Never one held for what it sent (`onlyDropped`: a loop, the placeholder, a blank picture), and a retry that turns out to be a loop leaves it at once (`endOnLoop`) and waits for the others. A part that began on a stream that had just failed is checked while a free copy is there, once a minute as long as it passes (`recordingMove.mts`): 8 s of picture that is not black and sound that is not silent, in the format of the recording's first part. One that passes is kept. For one that fails, the copy is opened beside the recording, on a standby's lease (any viewer or recording gets the connection at once), and the recording moves when the copy passes the same check without breaking off and its own stream, looked at again, still fails; a copy that was tried is left alone for 5 min. If the hand-over fails, any way will do again. Not covered: a loop in the right format that the shared feed does not find. A retry the shared ingest finds refused makes no capture of its own. Every part that goes on takes a lease as a start does (`connectionFor`), so a paused viewer gives way; after 10 min of an outage (nothing grown since the recording last grew) it tries at most once a minute, until a part grows again (`failoverTuning.backoffAfterMs`, `backoffEveryMs`, #288, Mark); a short
  try on a multi route that ends without a provider reason is quarantined too (no breaker count), so the rotation goes on; a viewer's play still gets the primary alone.
  A booked channel its own provider no longer lists records from the copies linked to it (#567: `linkedWays`; a relink keeps those links for as long as a booking needs them). With none it waits, asks no viewer, holds back no other recording, and is tried again each tick until its programme ends.
  A route is multi when backups are configured or (#332) the channel has a same-provider copy (`plan().hasCopy`, see
  [`../ARCHITECTURE.md`](../ARCHITECTURE.md) › Resolve), so a channel listed twice by its only provider fails over to its other listing. On a server without backups such a
  route also carries the channel's sibling ("(Backup)" feed), which a single route never did. A capture whose
  segments stop growing for 30 s (`failoverTuning.stallMs`, sampled every 5 s by its own `stallWatchdog`, one per run)
  is ended as stalled on every route (#274): with a backup it fails over, with one provider it continues on the same one
  as above. Only the failover counts toward its provider's breaker: a stall on a channel's only provider does not (#304, Mark), so it never shows that provider down nor sends its notice; that includes a channel with no backup link on a server that has backups (`route.oneProvider`, from `plan()`'s `channelProviders`: the stall is only quarantined). A refused or failed connection there still counts (0595). On a shared feed with one provider, a feed that has
  handed the capture nothing since it last grew is left to the ingest's own rule (one silence, one resume). Not `append_list`: each run's playlist is ffmpeg's own and the server joins them.
  A shared feed ended as the **provider's placeholder** (#332, [`ingest.md`](ingest.md) › Placeholder feed: a still slate
  on connections closed within a second) is an outage under D-59: the capture ends early like any other (held against the
  channel only, for 3 min, like a loop; on a multi route the next try goes to another feed of the channel, else it waits
  for the next tick and keeps trying until the stop time). A part whose feed was nothing but the placeholder from the
  moment it joined (`onlyPlaceholder`) and recorded under 250 kbps (`recordingSegments.epochKbps`; the positive evidence
  a delete needs, else the part is kept and the end is only an outage) is emptied (`recordingSegments.discardEpoch`): its archive segments are deleted and
  its playlist left empty and ended, so neither the MP4 nor the time recorded has any slate in it, and the outage's gap runs
  on from that part's start. Its watch copy is stopped and ended where it is (what it had already made stays listed, about
  a segment of slate in the watch copy only). A part that recorded the programme before the placeholder came keeps all of
  it, including the slate it read before the feed ended (two short connections, typically about 2 s).
  A **direct capture** (its own connection, not the shared ingest) answered with the provider's placeholder **file** (#333:
  a finite still file with a length, 10 min read in about a second) is an outage too. A part reads a file
  (`fastReadOf`) when its playlist's seconds run at least 3x its wall time since spawn, over at least 60 s of media (12 s
  once the shared ingest refused that candidate as "a file with a length", `finiteAnswers`), and either its own rate is
  under 250 kbps or it is 300 s or more ahead of real time (a buffered live start at a programme's rate is not a file).
  Checked by the stall watchdog from 10 s to 60 s into the part (then ended) and over the whole part when it ends. Such a
  part ends as #332's placeholder (`notePlaceholder`: held back 3 min, no breaker count, a viewer's play told so; a single
  route has no channel key and simply waits for the next tick) and the recording keeps trying (D-59). What goes is
  decided per segment (`dropFileTail`): only the trailing run of segments each measured under 250 kbps on its own (`destructiveKbps`: never above 250 kbps, whatever `PIGTV_BLANK_KBPS` says; #332's slate part and the file verdict use it too)
  (`trailingLowRate`; one unmeasurable or at a programme's rate ends the run) is removed (`trimEpoch`), the whole part
  (`discardEpoch`) only when every segment is in it. Programme read before the file in the same ffmpeg run stays.
  The Apple TV's watch copy (fMP4, `hvc1`) is made by a **local follower ffmpeg** per epoch, only when someone asks
  (`GET /:id/watch`); it never touches the provider. The watch playlist skips an epoch that recorded nothing, also one refused before its first
  segment (no `archive.m3u8`) once a later epoch exists (#288). A full appdata leaves `archive.m3u8` empty or cut off beside whole
  pieces: it is made again from them when the epoch is sealed (`recordingPieces.mts`), and no work folder is deleted, nor
  its MP4 made, while pieces are unlisted. The work folder's `running` mark, made before a part starts, is renamed `ended` when the
  database refuses the end (a full disk takes a rename, not a new file), so a restart finishes it; with neither mark it resumes. At the end the joined playlist is remuxed with preparation's own
  arguments straight onto the share under `.partial`, checked (`checkPrepared`), renamed, `native_status` ready; then the
  work folder goes. Those arguments (`buildNativeRemuxArgs`) copy the video and AC-3/E-AC-3 and re-encode any other
  audio to AAC-LC through `aresample=async=1`, never with `first_pts=0` (#333): audio that changes format at a join (or
  mid-part) rebuilds ffmpeg's audio filter, and `first_pts=0` then padded silence from 0 behind what was written
  (~850,000 one-tick AAC packets in the 16 Nov NFL recording; its sound stopped on the iPad). `-bsf:a setts` moves an
  audio packet that would start before the previous one ends (the rebuilt filter's first, up to a frame early) to that
  end: one packet per AAC frame, at most a frame's shift per such join. Parts in different formats (#554, `recordingParts.mts`: another provider's copy was HEVC, AAC
  instead of Dolby, or another picture size): ffmpeg sets one track up for the first part, so a later one is in the MP4 with the right
  length and no picture or sound. Sound that differs is therefore first put in the format most of the recording has (`oneSound`: the
  other parts' sound encoded, on the recording's clock, in `<work folder>/sound`; skipped without room in appdata). Pictures that differ are not encoded again:
  `mp4Join.mts`, in a process of its own (`recordingJoinChild.mts`), writes one track with a sample description for each format, each chunk
  naming its own. Apple's player goes on across such a change of picture (macOS 27.3, tvOS and iPadOS simulators), but not of
  sound, hence the two ways. ffmpeg itself plays only a track's first format, so a check cuts the other parts out first (`cut`); so does Chromium, without an error: the row says from when (`browserStops`). A part with sound alone has nothing in the picture track (made plainly, ffmpeg writes its sound there): the picture before it stands still, and the row says that none was sent. It is no gap in the edit list, which makes ffmpeg play the part before it again. The third attempt makes the MP4 the plain way, unless there is such a part. A mixed `.ts` shows one format in every player: `segment_parts` holds where each part lies in it, for `/:id/download?part=N`. A `.ts` from before that was looked for (`segment_parts` null) is kept beside the MP4 made from it. Such a recording always keeps its pieces beside the MP4 (`segment_original`); a few seconds of each
  part, played from its pieces and from the MP4, only say in `error` what is missing and from when. The `.ts` delivered instead of an
  MP4 is then its own `segment_original`, its `native_status` is `failed` (#559), and it is neither prepared nor made on a Play (`unplayable`). Share down: the MP4 waits in the work folder (`segment_state` `moving`, playable) and moves every
  15 min; three failed remuxes deliver the joined `.ts` instead (one the server's stop cut off is not counted, up to three in a row: `trying` in the work folder). A disk without room for the file is no failed remux: the recording
  stays `finishing` (watchable), others go first, and it is tried again until there is room. Appdata gets the health and free-space checks; the share is
  not needed to start. A schedule due while appdata fails that check waits (`appdataReady`, before any connection is asked
  for), is tried every tick and has `failed` once its window ends. Appdata below half the minimum free space ends every segmented recording, running or waiting
  between parts, with what it has (schedule error "Stopped early: free space in appdata ran low (N GB free)"), and one
  `disk-low` notice counts those stopped (#286). Measured on ffmpeg 9.0 with synthetic HEVC HDR10 / 50 fps / HE-AAC; **not yet on the reference
  feeds or production's 6.x**.

## Rules

- **Dolby sound has a hidden stereo copy for browsers** (#514): they have no Dolby decoder and drop the track without an error.
  `recordingMedia.makeMp4` adds the sound again as AAC stereo, and `shareFs.hideStereo` renames that track's box `free` on the
  partial file, so every player finds the Dolby track alone. Never give Apple's player both: with two enabled tracks it
  plays both at once, and grouped it picks Dolby on macOS and stereo on the simulators (`docs/evidence/2026-12-22-dolby-web-sound/`).
  `stereo.mp4` (`recordingFileServe`, `stereo`) sends the file with the two names switched. The copy is tried once
  (`stereo-tried` in the work folder, made first): after any failure or a restart, and when the recordings folder is on the
  captures' own file system or that cannot be told, the MP4 has its Dolby track alone. It costs about 80 s of CPU for each recorded
  hour (4 s without it) and 88 MB. Preparation of an older capture adds none: that file is served before its check. The watch copy still has Dolby alone: hls.js cannot play it, and the web player says so.
- **Dolby sound can be stamped by a clock of its own** (#549): one provider's is 26 hours from the picture's and runs at two thirds of its
  speed; ffmpeg pulls every packet back to the last, whatever `-dts_delta_threshold` says, and the sound is over in a third of the time.
  `soundClock.mts` sits between the shared feed and the capture's ffmpeg. When the sound is over a minute from its program's picture and its
  stamps don't keep up with its frames' length, it is timed by that length and the picture beside it (lost frames alone slipped it 1.3 s in 4
  minutes). Both signs are needed: the picture alone (stopped, late, uneven) made a good feed lose sound. Any other feed passes byte for byte,
  and no packet is ever left out. Not covered: a capture on its own connection (also one whose first shared connection failed), AAC, live play
  and its probe (#550), and a wrong clock while it is within a minute.
  **That gives the speed, not lip sync:** the provider sent the sound 32 s ahead of its picture, on two connections an hour apart (what is said
  against what is shown), and none of its clocks says so. So a recording found on such a stream in its first 20 seconds begins
  again on another copy of the channel that is free, up and needed by no other booking (`recordingSound.mts`, D-91): its start is thrown away, its row goes, and its schedule is
  due again, so the usual start chooses the copy, asks for its connection and joins nothing. Once per schedule (over a restart too), with 2 minutes left and appdata free enough for a start, and not
  while another recording reads that feed or waits for a turn. Otherwise it stays to the end: copies in different formats don't join (HEVC after
  H.264 had no picture). A copy that sends nothing costs 45 to 50 s, then it goes back. Only the feed's first sound counts, the one the
  finished file has. The stream is remembered for a week (`meta.wrong_sound`) and offered last at a start, but before a copy that just failed.
- **A finished recording's file is never written in place** (D-83, #374): every writer makes a new file and renames it
  into place. `/stream` and `media.mp4` make a finished file read-only when they serve it, and only a finished one gets a
  strong ETag (a download resumes with `If-Range` on it); a file still being written gets a weak one. An MP4 moved from
  appdata to the share is another file with another ETag: a download resumed across the move starts again.

- **Rules** (R5, 0219, `recordingRules.mts`, tables `recording_rules`, `recording_rule_hits`; C-M): `sport` = a follow
  keyword over the official fixtures (#458), each game on a listing joined to it or likely to be its (`sportCandidates`, `fixtureListings.mts`; a Test or tour event on every listing; a team's rule and a one-game rule read the same join, but never a listing several games fit), and its competition is read though nobody follows it; a competition that has fixtures to read (`sportsFixtures.hasFixtures`) never goes by the guide alone: in an outage its games are those last stored, and one never read yet has none (Mark, 23 Dec 2026). One with none (darts, a word that names no team) is refused, and an older rule for one records nothing and says so (`noFixtures`); with `PIGTV_SPORT_FIXTURES=0` no sport, team or one-game rule books anything. An older rule for a word has the competitions it was seen in read for it (`sportsFixtures.askFor`, stored in `rule_leagues`: the event list is built on a worker, and a restart must not forget them). A listing whose title names a competition is that one's, whatever the guide's category says (`leagueOf`: the event of one nobody follows is only "Sport" or "Cricket"). A listing it follows and leaves out is logged once. Its games, a team's and a single game's come from the official
  games (`officialGames.games`), 8 days ahead; `series` = a title on one channel (7 days, optionally new
  episodes only). De-duplicated by identity (event id; episode number/subtitle, kept at ingest in `epg_programs.data` as
  `{sub, ep}`; else channel + quarter hour), by any schedule of the same programme within 15 min (any channel for sport),
  and by hits: a schedule the viewer cancels never comes back, even when the guide moves it. Evaluated after each EPG sync
  and every 15 min. Deleting a rule cancels its schedules that have not started.

- A Sport rule's schedule is matched to an event by instance: present within 15 min / moved (a schedule not yet begun,
  inside the 72-hour guide horizon, whose slot is gone; nearest same-title event, one to one) / new (0245, 0254). An
  existing schedule is reconciled before the rule's hit list is consulted (0253). F4 policy (Mark, 25 Oct; 0259): a
  cancelled schedule holds only when its pairing is unambiguous, otherwise the candidates are recorded; series airings
  without episode data pair the same way on their channel, up to 3 hours. Not durable identity (the guide has none);
  stated in C-M. 0260: unsure is decided per candidate at every evaluation (an older hit naming a declined cancelled
  schedule does not suppress); episode schedules are reserved from unidentified airings and follow their episode;
  series pair by the channel's stable identity.
  A name-derived event-slot programme belongs to its slot only (0247).

- **A rule's booking is its official game's** (#458): linked by `sport_game_id` (a Test's day: by `schedule_fixture`), it passes
  to no other game id, and a slot booked for another game is never given up to this one.
  - One rule says what is not of a game (`fixtureListings.notOf`): for a settled start, a programme over by then, or one at a
    time the game had before it was brought forward. It holds for listings (rules, Search, the Guide's marks) and for bookings.
  - A game that moved: the first pass that sees its new listing moves the booking there. Until then the booking stays, so a
    start ESPN soon corrects costs nothing; in the last hour before it would begin it is cancelled (`cancelMoved`), by the
    fixtures at that moment and a settled guide (no sync under way or failed, none landed since the pass read it). Never one a viewer
    made, chose in a clash or changed (`isKept`): that follows its game on its own channel, with its paddings, and is left to
    the viewer, as a recording of its own slot, when the new listing is on another, which then goes first in a clash (`letGo`). Nor one
    whose game is only late enough for the recording to wait for it (`ON_AIR_LEAD` past its end and Finish late). One whose game is called off is cancelled as before (`checkOffGames`).
  - A capture under way is never stopped or shortened. When it is not of its game after all, the game is booked beside it
    (`releaseHits`). Known limit: begun before ESPN corrected the time, it can keep the game waiting when there is one slot.

- **A game's booking made by hand follows the game** (D-97, `recordingGuideStart.mts`). No other does: a guide alone proves no move, as it
  can be wrong, rename a programme or list a repeat. After a guide update, with its programme gone from its time and before it has begun, one for a game
  (linked, or named by its title as for its end) whose official start (the fixture's once settled, else the scores list's) was inside its time goes, up to 6 h, to the airing of its title that has that
  start now, unless that listing is over 3 h longer than the booking (its end could not be followed that far). Where the game begins past the booking's own length in it, the booking is made as long as the listing. Anything else keeps its start; a later end is followed as before. It goes back at once when the guide has the programme at
  the time it was made for again. `schedule_airing` keeps what this needs, written with the move. A request for a time it was moved
  from (sent twice, or from a guide read before) gets this booking, not a second one; with another episode there now it is refused, unless its
  description is that episode's.

- **One game, one active schedule** (#329; C-M). `scheduleFromProgram`, which the route and every rule use, checks for an
  active schedule of the same `gameId` (household-wide) and inserts in one synchronous SQLite transaction; a hit is
  answered as `alreadyScheduled` and creates nothing. A rule that hits one records it as its hit without taking it over
  (`rule_id` stays as it was), and a rule reconciles (follows a guide move, links a game) only a schedule whose `rule_id`
  is its own, so it never changes another rule's or a viewer's pick. "Record on B instead"
  is `moveScheduled` (`POST /scheduled/:id/move`): one transaction re-points the row (only `scheduled` or `waiting`;
  never a running capture) and clears its `rule_id`; a start under way sees the moved row and stops, for the next tick.
- **The end of a booking from the guide follows its game** (#625, `recordingGameLink.mts`): after it is made (or moved by a viewer), never before, its
  exact channel and slot is looked up among the rules' own joins. No words of a guide tell every repeat from the live broadcast, so what is found is no
  claim on the game: it is kept in `schedule_end_game`, never in `sport_game_id` or `schedule_fixture`, and only `recordingGuideEnd` (`eventStop`,
  `endView`) reads it. Rules, `findActiveByGame`, cards, a recording's `gameId` and the start (`recordingGuideStart`) do not. Any doubt still leaves it out.
  A wrong one costs a run-on while that game is played, floor + 4 h at most. In a clash that is any followed recording's: shown as a clash
  (`stopsAt`), never a hold (`floor`); with no connection free, a booking due then starts late.
  The note counts only at the start it was made for; an older build ignores the table and ends the recording by the guide. The request waits 2 s at most.
- **A sport recording ends with its event** (0440, #217; C-M). `scheduled_recordings.sport_game_id` (a team rule's game, a
  client's `gameId`) or, failing it, the dashboard's join (`recordingGuideEnd.gameFor`) links a schedule to a fixture game; failing both, `schedule_end_game` (#625).
  From a minute before its guide end + post-padding (the floor), each tick and the hard stop read the score collector's
  stored answer (never ESPN itself) through `sportOverrun.recordingEnd`: still being played on an answer ≤15 min old rolls
  `event_stop` to now + 10 min; a final stops it at the final + post-padding; never before the floor, never past floor + 4 h.
  The collector polls a game in play every 30 s (hot), so the final is seen within about a minute.
  A part waiting for a free provider (failover) and a segmented recording restored after a restart check the game
  the same way before their stored stop ends them (0441). Limitation: the join only finds games in the collector's
  catalogue (followed leagues).

## Artwork

- **Artwork** (R6, 0220; C-N): the programme's `<icon>` is kept as `epg_programs.data.img`; a schedule takes it when made
  (`image_url`), the recording copies it; lists give only `/api/logo/<key>` (logo cache), never the address.

## Thumbnails

- **Compressing a recording was removed** (Mark, 22 Dec 2026; route, job, settings and web parts). One compressed before
  still plays and is deleted with its files (`<name>.compressed.mp4`, `compress_status` `done`); a row left `pending` or
  `running` is cleared at start-up, a half-made file with it. The `compress_*` columns and answer fields stay.
- **Scrubbing previews** (#378, `recordingThumbs.mts`; contract `recordingThumbnails`): a finished recording's sprite
  sheets, made by one ffmpeg run over its key frames only (`-skip_frame nokey`, 2 decoder threads; `-filter_threads 1`
  and `-threads 1` for the encoder; the code base has no priority helper, so it runs at normal priority): one 320x180
  picture every `I = max(10, ceil(duration / 599))` s (slots 0..floor(duration / I): at most 600, 6 sheets), tiled 10x10
  into `sheet-<gen>-NNN.jpg`, in appdata (`data/recording-thumbs/rec-<id>/`, never the share) with `manifest.json`
  (version 2) written last.
- **Sampling and count**: `fps=1/I:round=up:eof_action=pass:start_time=0`: a key frame at t goes to the first slot at or
  after t, a later one in the same slot replaces it, and an empty slot repeats the one before, so thumbnail k is the last
  key frame at or before `k * I` (round=down, the first version, put a later key frame in an earlier cell). Slots count
  from the file's time zero (ffmpeg's timeline starts at the earliest stream, as playback's does): without
  `start_time=0`, video starting 0.08 s after the audio began at slot 1 (every picture a slot early, and a short clip
  had none); a slot before the first key frame shows that first key frame. One filter graph for the whole run
  (`-reinit_filter 0`, scaling first, so any input size or pixel format is fitted, and `pad` with `eval=frame`, so a
  changed aspect is centred again; the fit takes each frame's pixel aspect straight into the cell (`reset_sar=1`; an aspect outside 1/4..4 is taken as square; both fitted sides come from the display aspect and are at least 2 px, so no aspect or coded size fits a side to 0 px), so anamorphic SD,
  720x576 at SAR 64:45, fills a 16:9 cell): a resolution change
  mid-recording (ads, channel switch) otherwise rebuilt the graph, restarting the sampler at slot 0 and the tiles on an
  empty sheet (tested with TS and MP4: 24 s red at 640x360, then 24 s blue at another size). Known gap: a switch *to a
  different aspect* mid-file keeps the first one, because the ffmpeg command line gives each frame its stream's aspect
  (the first SPS's), rebuilding on or off. Slots run up to the
  last at or before the last key frame (a 14 s clip at 10 s: two). Proven by a real-ffmpeg test with coloured key
  frames at 0, 9, 13 and 22 s of 24.5 s (cells red, green, blue). `count` is the pictures counted from `showinfo`'s
  lines in ffmpeg's stderr (never kept or logged), not what the duration promises: no blank cell is advertised, and
  sheet files past the count are dropped.
- **Generations**: `<gen>` (random, per run) is in every sheet's file name and URL (`/:id/thumbnails/<gen>/<n>.jpg`), so a
  URL is only ever one generation's bytes. The route opens the file before sending headers; only that 200 carries the
  day-long cache header, every 404 (stale generation, file gone mid-request) is `no-store`.
- **Runs**: made in a partial folder of its own and swapped in whole; one at a time across the server (a second ask joins
  it). Deadlines: ffmpeg max(10 min, a quarter of the duration), ffprobe (no stored duration) 60 s. A child still alive
  5 s after SIGKILL (a read stuck on the share) is abandoned: the queue goes on, its partial stays reserved (not swept,
  never published) until it really ends, then is removed; while 2 such are alive no run starts or queues (503,
  `Retry-After: 10`). Each run is a writer of its recording (`recordingOwners.write`): a deletion kills it, a run whose
  recording is no longer owned publishes nothing, and the folder goes with the recording. The manifest keeps the
  source's path and `version` (shareFs: device, inode, size, times and change time, as downloads' ETags). On the share
  it is read by a child of the run's own (the share worker's call, 5 s, then SIGKILL), never by the shared share helper
  that playback's protect/version calls wait on, so a stuck read can neither block nor kill that helper; in appdata it
  is read in process. A slot is taken before each such child and given back when it exits: at most 4 alive, stalled
  ones included (beyond that a manifest or sheet ask is a 503 `busy`); asks for the same file share one child, and while
  a child for a file has not exited (stalled past its deadline too) no other is started for it: asks and runs for it
  are a 503 `busy` (a recording with nothing made yet too, never a 202 that cannot start). Source-check children count
  under these limits only, never toward the 2 abandoned encoder/probe children that stop new runs. A run's own snapshot
  first makes the file read-only (the shareFs `protect` the first byte-range request does), so that request does not
  change the change time afterwards and the previews and their URLs stay valid; its version comes from the very stat
  that shows the write bits clear (share and appdata alike), and a file not confirmed read-only is not snapshotted
  (retryable, no try spent). Any other file or version since (prepared, replaced with the same size
  and mtime) makes them stale, made again on the next ask. Just before publication the version and the row's path are
  read again: a source changed during the run publishes nothing, and is not remembered as a failure. A share that does
  not answer is a 503 and tried again on the next ask; any other failure is remembered 10 minutes.
- **When** (Mark): on completion, never holding back playback. Each scheduler tick (15 s) `processCompleted()`
  (async, off the request path) remembers the recordings it sees capturing; once one has completed it is wanted (in
  memory: after a restart the first-play start covers it). A tick looks at no more than 8 wanted recordings (those it
  looked at go to the back), skips on the row alone any whose own work is still ahead, and only then reads a manifest;
  it queues at most one automatic run, no sooner than a minute after the recording ended (the post-processing queues
  claim it first; a recording that carries on after a failover is not taken for finished), and never while any
  recording is in progress (between captures too) or a schedule is due within 5 minutes. Own work ahead: a segmented recording not yet in its final place
  (`segment_state` finishing or moving: its MP4 waits in appdata for the share), break detection running, or pending
  while detection is on (a segmented completion marks every recording pending, and with detection off, the default,
  nothing clears it), preparation running, or pending while the preparation queue is
  on. So the run reads the final file, no double work. Recordings this server run did not see capturing (made before
  this build, or finished across a restart) keep the first-play start: no backfill. A refusal (admission, at any of its
  checks) spends nothing and the recording stays wanted; a share that does not answer is tried again 60 s later; only a
  run past every admission check (ffmpeg started) that fails counts, at most 3, each after its 10 minutes. So a
  completion during post-processing gets its run once that ends; a file changed later
  is made again once, on the next ask or play, by the version check. Instant play and play-while-recording
  are untouched: a recording still capturing has no run and its manifest is a 409; the player shows the paused picture
  until sheets exist.
- **Giving way** (Codex round 2): a completion run (only those; the first-play fallback and asked-for runs keep the
  rules below) yields to the foreground. Any playback request of any recording (`/playback`, `/watch`, `/stream`,
  `/media.mp4`, a watch playlist or segment) SIGKILLs its child at once, without the request waiting for it; a capture
  starting, or a schedule coming due, does within 250 ms (checked while the child runs). Its partial is discarded; it
  is not a failure, spends no try, and the recording stays wanted. No completion run starts or goes on within 10 minutes
  of the last playback request. That admission (automatic admission, the quiet period, a recording in progress, a
  schedule due within 5 minutes) is checked when the tick queues it, when it leaves the queue, after each await, before
  each child (source check and ffmpeg), before each eviction of a budget pass and after it, and right before the swap;
  after the last budget pass the source's version and row are read again. A budget pass that did not fit is a failure
  only if admission still holds after it. Refused anywhere: the partial is discarded,
  nothing more is evicted, nothing is published, no try is spent and it stays wanted.
- **Admission**: never while a capture runs (an ask then is a 503 `busy`). Resolving `/:id/playback` (the fallback for
  older recordings) starts a run 60 s later (the first pictures of playback are not contended), and only if no capture,
  preparation or break detection runs then; otherwise the next ask starts it. A queued run keeps its mode (automatic or asked for; an ask
  joining an automatic one, or a manifest ask answered "preparing" while it waits, makes it asked for), and admission is
  checked again when it leaves the queue, before it makes room in the budget (so a refused run removes no cached
  previews), and right before each child (ffprobe, ffmpeg): an asked-for one refused then ends retryable (the next ask is a 503 `busy`), an
  automatic one is dropped (the next ask starts it). An ask starts one at once. The cost beside a playing recording on
  the host is still to be measured on the device.
- **Budget** `PIGTV_THUMBS_MAX_MB` (default 2048) over all folders, partials counted: room for a run's estimate is made
  before it starts, least recently used first (manifest mtime, touched at most hourly when read), and only a removal
  that took counts. The estimate is the sheets the stored duration allows × 5 MB (an estimate above the worst measured
  sheet, 4.5 MB of pure noise; broadcast pictures are far smaller), and the encoder stops at those sheets
  (`-frames:v`), so a file far longer than its stored duration cannot write more. A run whose partial still outgrows
  the estimate is stopped (a backstop); a result that cannot fit is not published. At start, after the sweep of
  partials and of folders of recordings gone or unfinished (also run after each run), the folders are brought down to
  the budget. Accounting, eviction and the sweep use async fs (appdata), so none of it holds the event loop; a folder
  replaced by a new generation is moved aside and removed after the swap.

## Advert breaks

`recordingPost.mts` runs one detection at a time over finished recordings (setting `adDetectionEnabled`, or somebody asked).
`adDetect.mts` asks two detectors in turn, each at the lowest priority (`nice`) and in a process group of its own:

1. **Our own look** (`adBreaksChild.mts` runs one ffmpeg over the file, `adBreaks.mts` decides; its header has the method). It reads
   key frames only, so 4K takes minutes, where Comskip decodes every frame and ran out of time.
2. **Comskip**, when the first found none, had nothing to go by (too short to learn the channel's marks, a mark that never goes) or
   failed. Our "none" stands if Comskip then fails. Markers carry who found them (`source`: `pigtv` or `comskip`); a new run replaces all of them,
   but without a verdict of our own Comskip never replaces ours: they stay, and the status is `failed`. So it is, and tried again, when our look broke off and Comskip found none.

- **A capture outranks it:** a run is stopped within a second of one starting (not waited for: the worker ends its ffmpeg, then itself, so
  that no dead process is left to the server, which is process 1; killed after 5 s; no other starts while anything of it still runs, as a read stuck on the share may: after a minute the waiting recording and the log say so), goes back to `pending` with no try
  spent, and starts from the beginning when nothing records.
- **Failures:** three tries, 15 minutes and then 2 hours apart (`ad_detect_tries`, a table of its own so that no client row changes); the
  status stays `failed` in between. A Comskip that ran out of time on a file our look could not judge is not tried
  again (a file that seems missing is: the share may be back); a share that does not answer costs no try. A try is counted before it runs, so a run that brings the server down ends too.
- **Going back to an older server** (before D-99) leaves the `pigtv` markers: it removes only its own when it looks again, so a recording looked
  at anew there may have both.
- **What it cannot tell:** a studio without the logo whose sound goes altogether every 40 s or less, or once within 65 s of an advert, looks like
  adverts; it takes that much programme with it. Breaks with fewer than 3 full silences are missed.
  Six or more old clips of 1 to 11 minutes with sides as narrow as shrunk adverts have (5 to 16 of 384 columns, even on both sides), three full silences in each and full
  screens between them, look like shrunk adverts too.
  Two shrunk breaks with more than 30 s between them that is dark or an old clip are both left unmarked, and so is one with fewer than two full silences.
  Shrunk breaks count only once 6 in the recording have three silences each: in 217 that takes over 2 hours, so a shorter recording of such a channel gets none.
  On a channel that shrinks its adverts, an interview or clip with even narrow sides and two full silences of 0.2 s looks like a break. A split screen beside or inside
  a break is known by a sharp edge that stays or moves slowly; one too dark for that is marked with the break, up to 30 s of it.
- **Limits:** the thresholds were set on six recordings (24 Dec 2026), nearly all sport. Ordinary television is barely tried.

## Ownership and cleanup

Durable facts from the 22–26 Oct repair batches (0227–0280):

- A segmented recording whose MP4 could not be fully checked keeps its segments as its own published "<name>.ts" (or
  "<name> (original N).ts"), recorded in `recordings.segment_original`; the row stays `moving` until that copy is
  published (0242/0243). Deletion removes only `segment_original`, never a file found at "<name>.ts" (0251). A pathless
  kept original from 0227–0242 is claimed only by its bytes (segments still in appdata), else re-published under its
  own name, or (segments gone) left in place and logged (0256). A deletion retires the recording before it awaits, and
  every publication (MP4, kept original, fallback .ts, share move) removes its own output if it is no longer owned (0257);
  `recordingOwners` holds that retirement for every job, including the native remux and preparation (0261),
  and every step writing a file for a recording runs as one of its writers: a deletion stops them (ffmpeg killed, a stream
  destroyed, a copy awaited) and waits until each has removed what it made, before it removes the files and the row (0264),
  at most 30 s (0270). Every file a writer makes has a name of its own and is journalled in `recording_cleanup` until it
  is published or removed; the start-up sweep removes what a crash or an abandoned writer left (0273).
  A recording's MP4 is published with `link()`, never by rename over an existing name. The later jobs (remux for native playback, adopting the
  MP4) also go through shareFs, with `rename()` into place. That rename runs inside the job's writer (a
  deletion waits for it): its final name is journalled with the file's identity before it, ownership is asked again after
  it, and a rename that misses its deadline keeps the writer until it can no longer land. A call the share does not answer
  deletes nothing and leaves the job pending for a later pass, which first takes back what the missed call may have left.
- A schedule with a stable channel identity never falls back to its stored position (resolve, guide-follow, blockers) (0228).
