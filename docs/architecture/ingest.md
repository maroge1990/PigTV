# Shared ingest

One provider connection per stream, shared by everyone who wants that stream (Plan B3: R2, then R7). Native
implementation of the idea in [`../archive/DISPATCHARR-REVIEW.md`](../archive/DISPATCHARR-REVIEW.md) §5 R2/R7
(Dispatcharr is AGPL: read, never copied). Always on (D-92: `sharedIngestEnabled` in `server/fixedSettings.mts`;
a stored opt-out no longer counts). The design history and phase status are in
[`../archive/SHARED-INGEST.md`](../archive/SHARED-INGEST.md).

## Why

Today every consumer opens its own provider connection: the resolve probe (ffprobe), each HLS session's ffmpeg
(`-i <url>`), each recording's ffmpeg, a relay's standby, a warm channel. Most of Mark's providers allow **one**. So:

- watching a channel while it records needs two connections: the viewer is refused or the recording waits (bug 8's
  family; the 0158 prompt);
- the probe and the session's ffmpeg open two connections in a row for one play, and a provider slow to release the first
  refuses the second (0143's refusal retries);
- the provider cuts some plays ~38 s in (blueprint §2) and every consumer meets that on its own.

One reader per provider stream, shared by everyone who wants that stream, removes the first two outright and gives one
place to handle the third.

## How the shared ingest works

**Shared ingest** (Wave 5, 0223–0225, `ingest.mts`; `sharedIngestEnabled`, **always on**, D-92; design and evidence gates: [`docs/architecture/ingest.md`](#)). One plain HTTP(S) reader
per (pool, URL), not an ffmpeg remux, so consumers get the provider's own bytes; MPEG-TS only, and a response with a
Content-Length (a file) is refused. Ring buffer ≤ 48 MB / 20 s; a new reader is handed the PAT and PMT, then the stream from the
newest video key frame of the last 6 s (#3), else joins at the last PAT in the final 2 s (the opener at its first); > 16 MB behind = evicted; a lost connection is retried 10 s, then every reader ends `upstream-lost`
(a provider reason for the existing failover); 10 s linger. Recordings, live plays (`-i pipe:0`) and their probe (ffprobe
on stdin) read it; every other ffmpeg argument is today's. **0305 (FR-22):** a successful reconnect emits
`reconnected { forLag, gapSec }` to every subscription and clears the old connection's join buffer. Only a viewer leg
owned by a relay stops before the new bytes, without `lost` or quarantine. The relay keeps its old leg registered for
  admission and pins the same ingest. When the new experimental Settings option is enabled, it settles for **6 live seconds**
  after the latest reconnect, then adopts that slot for a fresh leg on the exact same candidate behind
  `EXT-X-DISCONTINUITY`; a forced renewal begins after 8 s and the whole attempt is capped at 20 s. The option defaults on
  since 0924 (D-81; off before). A reconnect during startup
discards the unpublished attempt and settles again; only the finished renewal is a switch. A ready standby stays standby.
Since **0311**, only a planned replacement opts into pre-ready EOF; ordinary cold failover enables renewal after ready.
At most three renewals start within a rolling minute. Exhaustion disables renewal for the rest of that play and runs
normal provider failover (`renewal-budget`). Follow-on operations after short startup epochs count toward the same
budget. Since **0314**, budget exhaustion quarantines only the channel and does not trip the provider-wide breaker.
If no backup is admitted/started, one ordinary restart on the pinned primary is attempted with renewal disabled;
normal admission/takeover/deadline checks remain. Rejected queued switches release their pin.
Planned renewals are recorded as relay reason `reconnected`, omitted from `playbackInterruptions` (including recovered counts).
Recordings, probe/warm/standby readers and sessions without a relay retain their existing behaviour. A promoted standby
becomes a managed viewer. 0191's direct-read protection is unchanged. The coordinator counts **one connection per ingest**
(`streamsInPool` groups; a lingering ingest is the first thing reclaimed); joining a live ingest needs no connection or
lease. Relay legs and standbys also use the ingest (0282); warm channels and direct plays keep their own connections. `stream-doctor bench
--via-ingest <sample>` compares the session's output from the URL and through the ingest (SAME expected).

**A start whose connection is taken.** A warm or standby start (or a viewer's, forced out) holds only a lease while it probes. Giving
the lease up cancels the probe (`beginReading`, `probedOnLease`): ffprobe is killed, a wait on the shared feed is dropped, and a
feed only that probe read closes without its linger. The lease **counts until that is done**, and `releaseStream` waits for it (5 s
at most, logged), so the newcomer never opens a second connection beside it. The start then ends as superseded, never as a provider
failure. A lease that expires cancels its probe too; one bound to its session meanwhile is released as that session.

**A viewer let in to join a feed** holds no lease, so it reads that very feed (`Verdict.joinId`, passed on as `joinOnly`) or nothing:
if the feed has gone, or would not take it, the start fails with `ingestJoinGone`, which is no provider failure, and the same
candidate is asked about again (`startOnFirstFree`, and the play route's forced start): a connection of its own, on a lease, or the
ordinary refusal. The third ask no longer offers the join. `joinId` is null while a recording is named on the feed but the feed is
between two: nothing is opened, and the viewer is asked about again after 250 ms, when it may be back.

**A feed being taken over** is marked `retiring` in the tick of the decision, before its readers are ended one after the other: nobody
is let in to join it, and a start with its own lease waits for it to close before opening one. A recording let in just before stays on
it and it is left open, unless recordings were given up too: the release then answers that no connection came free (`releaseAll`), the
newcomer's lease goes back, and it is asked about again (a viewer, now about that recording) or waits (a recording, a standby). A
recording counts from the moment it asks for a feed (`recordingStarts`), not only once it is listed, and one let in without a lease
reads that very feed (`joinId`) or waits for the next tick. The marks go when the takeover ends, also when a release throws. A lease's probe takes its feed with it in the same way, unless a reader
that counts for itself is on it (`feedGoingWith`); a viewer who joined it and is still probing is asked about again.

**The ingest in detail**

An **ingest** reads one provider stream once and hands the bytes to any number of **subscribers**.

| | |
|---|---|
| Key | `(pool, upstream URL)`: the coordinator's pool (0173/0181: the provider *account*) and the exact stream URL that pool was given. Two sources on one account share a pool, so they share an ingest of the same URL. The key is stored and logged only as a hash; the URL is never logged (`redact`). |
| Reader | A plain HTTP(S) GET in Node (redirects followed, at most 5; the configured user agent), **not** an ffmpeg remux: the bytes subscribers get are the provider's own, so every timestamp quirk the existing classifiers handle (0085/0088, 0191: an ffmpeg copy hides them) reaches the consumers unchanged. |
| What it accepts | MPEG-TS only: the first bytes must show the 0x47 sync byte at 188-byte steps. Anything else (an HLS playlist, an MP4 file, an HTML error page) is refused at start, and the caller uses today's path. A source the probe calls finite (`info.finite`) never uses an ingest: it is paced and seekable, a different problem. |
| Buffer | A ring of chunks with their arrival time, capped by **both** bytes and seconds: 48 MB and 20 s by default (`PIGTV_INGEST_BUFFER_MB`, `PIGTV_INGEST_BUFFER_SEC`). 20 s at 25 Mb/s is ~60 MB, so a UHD feed is held by the byte cap (~15 s), an HD one by the time cap. Per ingest, not per subscriber. |
| Subscribers | Each gets a Node `Readable`. A new one starts at a **join point** (#3, `tsKeyframes.mts`): the newest video key frame in the last `PIGTV_INGEST_JOIN_LOOKBACK_SEC` (6 s; the ring keeps that much unless its byte cap is reached first, above ~64 Mb/s), found via PAT → PMT → the video PID, read from whole tables in stream order (a key frame counts only on the video PID of the PMT in force where it lies, and none while a different PMT is part-way) (random-access indicator, else IDR/SPS, IRAP/VPS/SPS, MPEG-2 sequence header). It is handed the packets of the newest complete PAT and PMT before that key frame (as found, continuity counters and all; a table's packets are followed by their continuity counter, a repeated packet skipped and a gap dropping the part-collected table), then the stream from the key frame's first packet: nothing between them, since a PAT need not sit at a key frame. A copy session copies audio from its first packet and video from the first key frame, so a join at any PAT started with up to a GOP of sound and no picture, which AVPlayer never brought back in step (measured: 1.1 s on production; 0.08 s after, on a capture). What remains is the muxer's: an audio PES that began before the key frame but is written after it (ffmpeg's default ~0.24 s of AAC per PES; the real feed's 0.17 s). ffmpeg skips the audio packets that continue a PES begun before the cut without a word, and needs no PCR to start. Nothing found (no PMT, no video, no key frame, no PAT and PMT before it), or a backlog over the slow-consumer limit: the last PAT in the final 2 s, logged once per feed for each of the two reasons. That backlog has the same budget: over it (sparse PATs, a burst) the reader is handed nothing and starts at the next whole PAT the feed sends (logged once per feed; none within the look-back ends it with `no-pat`, logged once), so a join never ends a reader before its consumer listens. Known limits, all ending in that fallback or an older key frame: the first program and its first video stream are used (an MPTS may differ from ffmpeg's choice); an IDR is looked for in the PES's first packet only; scrambling is not checked. The opener starts at its connection's first PAT (the real feed's new connection starts on a key frame), within the same budget; over it, it joins like any other reader. |
| Slow consumer | A subscriber whose unread backlog passes 16 MB (`PIGTV_INGEST_SLOW_MB`) is **evicted**: its stream ends with `slow-consumer`, which its consumer treats as a lost stream, and the log says so. It is evicted only when it stays over the limit for 15 s (`slowMs`) or once the readers over it hold 128 MB together (`burstBytes`; recordings share one allowance, all other readers another): a provider can send half a minute of video at once as it connects, faster than ffmpeg starts (#568, #585). With the viewers' allowance used up, the one over the limit the longest goes. What an evicted reader had not read is let go at once; a recording still writes its own out, and holds its share until then. A reader under 16 MB is not counted, so the allowances bound the stuck ones, not every byte. A joiner's backlog (at most the limit) is handed over before it can read, so it is not counted: only what is queued beyond its unread part is (a joiner may hold up to twice the limit while it reads its backlog). The reader is never slowed for one subscriber (no backpressure to the provider: that would stall everyone). |
| Upstream loss | On a socket error, an HTTP error or EOF the reader reconnects (0.5, 1, 2, 4 s; from 0.5 s again once a connection has brought 5 minutes of programme, by its clock (PCR) where it has one and by a real flow of bytes (over 64 kbps), #588: a feed that keeps dropping still slows down) for up to 10 s (`PIGTV_INGEST_RECONNECT_MS`). Subscribers keep their streams open meanwhile. Since **0305**, each receives `reconnected { forLag, gapSec }` before the new bytes, and the ring drops the old connection's tail. Recordings, probes, warm/standby readers and sessions without a relay continue reading through the break. Since **0307**, a relay viewer renews only when the `ingestReconnectRenewal` setting is on (default on since 0924, D-81). It settles for 6 live seconds after the last reconnect, forces an attempt after 8 s and caps total renewal at 20 s. It joins the same ingest on the same candidate with a fresh leg behind `EXT-X-DISCONTINUITY`; reconnects are coalesced, and a startup epoch closed for renewal ends with EOF. The old leg remains registered for admission until handoff and a draining subscription pins the ingest, including with zero linger. No standby promotion, new provider connection, quarantine or lost-play count for a planned renewal; Status records relay reason `reconnected`. After that the ingest **fails**: every subscriber's stream ends with `upstream-lost` and a provider-reason flag, which drives the consumers' existing failover (recordings: 0177; sessions: the relay or the client's re-resolve). |
| Teardown | The last subscriber leaving starts a 10 s linger (`PIGTV_INGEST_LINGER_MS`): a channel change back, or the recording's next part, rejoins without a new connection. Then the reader closes and the lease is released. A reclaim by the coordinator (a viewer took the connection) closes it at once. |
| Stall | **R7 (5c):** a feed behind real time by its own clock (PCR) counts as upstream loss at a stored per-channel/provider limit: default 24 s, up 2 s on each lag reconnect, ceiling 28 s (0292). After 3 measured reading hours with worst lag ≥4 s under the level it drops 2 s; lag or marginal headroom resets that window. Provider source + stable channel key (else item id) is the identity, names are only labels. Progress is saved each minute and on close; downtime and no-PCR reads earn none. Since 0298, different ingest URLs of one provider/channel share their active limit state, overlapping reading intervals count once, and the last reader releases it; Status reads do not retain state. Status Feed lag shows the current level. The default is `PIGTV_INGEST_BEHIND_SEC`; `feedPace.mts` measures `deficit` = the most it was ahead since connecting (decaying 1 s a minute) minus how far ahead it is now. A pause the provider catches up from is not a loss; a feed that trickles below real time is. Until a PCR is seen, seconds since the last byte. Readers on the ingest (a session's watchdog, the relay) excuse ffmpeg's silence only while it has been handed less than their limit's worth of media since its last output (0283: measured in media, so recurring bursts cannot hide a frozen ffmpeg; 0284: once handed that much it has the limit again in time, once, so a catch-up burst after a long pause is not charged to it; a feed with no PCR excuses nothing), and the PCR is followed to another PID if the upstream moves it. Was: no bytes for 15 s, which called the 16 s pauses of healthy bursty feeds a loss (FINDINGS FR-8). Every ingest's worst lag (over all its connections) is kept in `feed_lag` (0287). |
| Looping feed | **#324:** a provider that sends the same clip again and again with fresh timestamps (FOX Footy on Strong8K, 14 Nov: a 36.22 s clip, every payload equal to the one a period earlier, timestamps rising; every other check took it as healthy). `feedLoop.mts` hashes each video access unit and each audio frame on the bytes as they arrive (payload only, never the timestamps; video sampled: the first 256 bytes, then every 8th), and calls it a loop when consecutive units each equal the unit exactly P units earlier for one whole period plus max(10 s, P/4) (the content seen ~2.25 times: one clip aired twice in a row, an ad, a promo or a replay, never fires; three airings back to back can, which no channel does), with P spanning 5–120 s of media, ≥80 % of one period distinct and ≥3 key frames in it (a still slate repeats every group of pictures or two), the clock even across the run, and the sound known and confirming it: declared by a PMT read whole and intact (CRC-32, every length; a PAT moving the PMT forgets the old one; a different PMT on its way makes the sound ineligible until a whole valid one is accepted), arriving now (within 1 s of the picture), and repeating with the same period, or silent. Live sound (a looping picture over it) is never a loop; sound not known (none in the programme, a PMT unread, damaged or changing, declared sound sending nothing) is never a verdict, so **feeds without sound are not checked** (Mark's choice); DVB subtitles and teletext are never taken for sound; sound alone never counts. Found two periods plus max(10 s, P/4) in (82.5 s on the capture). A new connection starts it afresh, so a reconnect's resend is never compared with what came before. When the channel has somewhere to go (`providerRouting.otherFeedFor`: another feed of it in its plan, not quarantined, that the coordinator would admit for every viewer on the feed without disturbing anybody, a standby included, and that every reader on the feed would really use: not a provider the relay found unusable for this stream, and for a recording only its own route's candidates with a connection for it) the feed then ends at once, without a reconnect (the same clip would come back): every subscriber ends `repeating` with a provider reason, which takes the dead-feed failover (the relay's standby or next provider, else the client's re-resolve; the channel is quarantined there, channel only, never counted toward the provider's breaker; recordings fail over to their backup). A (provider, channel) found repeating is not somewhere to go for 60 min (two looping providers never trade the play). With nowhere to go it plays on (D-60's spirit): viewers and recordings carry on, nothing is quarantined, it is logged once and shown on Status (Recent plays "Feed repeating the same clip: …", and the shared connection's row: `repeatingNote`, "Strong8K is repeating the same 36 s clip; no other provider for this channel", cleared and logged when the loop stops), and it is asked again each further period while the loop goes on. Logged by provider name; an ended one shows under the ingest's "Last closed", the relay's reason `repeating` and the interruption's. Cost on the capture (4.7 Mb/s): ~0.4 ms CPU per second of media (about feedPace's) and 0.4 MB per feed (at most 1.4 MB: two rings of 8,192 units and their hash index). `PIGTV_INGEST_LOOP_CHECK=0` turns it off; `scripts/feed-loop-check.js <sample>` runs it over a capture. |
| Placeholder feed | **#332:** a provider with nothing on a stream sends its placeholder: one still picture (1920x1080 at 30 fps, ~193 kbps with its sound) on a connection it closes within about a second, and again on every reconnect (#331's audit: blanks at most 435 kbps, the lowest real channel 448 kbps; median held 1 s). Each reconnect delivers MPEG-TS, so the 10 s reconnect failure never fired. `feedPlaceholder.mts` holds the rule: a connection that delivered and ended within 15 s (`SHORT_CONNECTION_MS`) at an average rate under the blank threshold (`connectionLimitKbps`: 500 kbps for a picture of 720p or more, else 250, and 250 when no reader told the ingest the height, as a recording-only feed: a real 448 kbps 400p channel with short drops is never taken for the slate; `PIGTV_BLANK_KBPS` overrides; the rate is the bytes over the longer of the connection's wall time and the media time its PCR covered) is *short and low-rate*; two in a row (`PLACEHOLDER_RUN`) are the placeholder; any other connection starts the count again. A session's 20 s blank-picture check on the feed (`transcodeSession.checkPicture`, 0191) is the placeholder too when the feed has had a short low-rate connection or the picture is 1920x1080 at 30 fps (`ingest.noteBlank`). Then the feed ends at once, without a reconnect: every subscriber ends `placeholder` with a provider reason, and the (provider, channel) is held back 3 min (`providerRouting.PLACEHOLDER_MS`: the slate comes and goes), never counted toward the provider's breaker. It ends whether or not the channel has somewhere else to go (a still slate is not the channel): a viewer's re-resolve goes to the next candidate, or, with none, the resolve answers C-B's "This channel is not available right now: nothing is on this stream at the moment." (503) without opening the provider while the hold lasts; a recording keeps trying ([`recording.md`](recording.md)). A real low-bitrate channel is never one: its connections last. Logged by provider name ("Strong8K is sending a placeholder on …"), shown under the ingest's "Last closed", in Recent plays ("Provider placeholder: …"), as the interruption's and relay's reason `placeholder`, and on the attempt's health row ("Provider placeholder"). `PIGTV_INGEST_PLACEHOLDER_CHECK=0` turns it off. |

## Admission: one connection per ingest

The connection is the **ingest's**, so the lease (R11) is the ingest's: it takes one when it starts (`purpose` of its
first subscriber) and binds it to the ingest id. Subscribers hold no connection of their own.

- `getOrJoin(pool, url)` is synchronous up to the registry insert, so two plays of the same channel in the same tick find
  one ingest (the second joins the first while it is still connecting). This is the "single-connection admission under
  concurrency" case.
- Counting per pool: legacy sessions and recordings (no ingest) count as today; everything on an ingest counts **once
  per ingest**. A viewer or recording asking for a stream that already has a live ingest in that pool is admitted with
  no prompt and no new connection, whatever the limit (it costs nothing).
- Reclaim rules are unchanged in spirit: an ingest whose subscribers are all abandoned (idle viewers, a standby, a warm
  channel) is reclaimable; one with a recording or a live viewer is not. Reclaiming an ingest ends every subscriber on it.
- A *different* channel still needs a connection and still meets the limit: the tests prove both halves.
- **Phase 5a** keeps the leases where they are (a recording's lease binds to its recording, as today) and has the pool
  count recordings on one ingest **once** (`streamCoordinator.recordingsInPool` dedupes by `ingestKey`); a recording
  whose stream already has a live ingest is a free candidate. Since D-93 a recording also
  counts against another that asks for a connection of its pool, backups or not (`leftByRecordings`). Phase 5b moves the lease to the ingest when sessions join it.

## Consumers

The switch is `sharedIngestEnabled` (`server/fixedSettings.mts`: always on, D-92), read when a consumer starts. The code for "off"
is still there, reached by tests only.

1. **Recordings (phase 5a).** The recording ffmpeg reads `-i pipe:0` from its subscription; its output arguments are
   unchanged (TS file, or 0218's segments). It is stopped with SIGINT instead of `q` on stdin (stdin is the data).
   Input-side reconnect flags go (the ingest reconnects). A recording of a channel already being watched or recorded
   joins that ingest.
2. **HLS sessions and the probe (phase 5b).** The session's ffmpeg reads `-i pipe:0`; every other argument is today's
   (`buildSourceArgs` keeps the classification flags: `igndts` for uneven feeds, `-dts_delta_threshold`, the probe sizes).
   The resolve probe reads the ingest's buffered tail through ffprobe on stdin instead of opening the provider, so a cold
   play is one connection, not two. Watch + record and two viewers of one channel then share one connection.
3. **R7 inside the ingest (phase 5c).** Health from the reader's byte rate rather than ffmpeg's `speed=`: below the
   feed's own rate for 15 s while connected = buffering; reconnect the same URL if it had been stable ≥ 30 s, else switch
   to the next candidate in `providerRouting`'s order (a source swap keeps the subscribers; they see a discontinuity).
   A swap is only taken when the new feed's codec, resolution, frame rate, audio and HDR match the probe's fingerprint
   (correction 4: the relay's `unusable` check, kept); otherwise the subscribers end and today's failover runs.
4. **B4 retirements** only on the evidence in §6.

Not consumers: direct plays (the client fetches `/api/proxy/stream` itself) and finite sources.

## What stays the same

- Every ffmpeg output argument and the master playlist remain unchanged. Since 0305, a successful shared-ingest reconnect gives relay viewers a fresh leg and a discontinuity (CLIENT-CONTRACT §2).
- K1–K15 (`DISPATCHARR-REVIEW.md` §9) and the viewer/recording policy (ask once, the 3-minute hand-over, partial
  recordings): the coordinator still decides *who* gets a connection; only *what holds it* changes.
- With the switch off, every path is byte for byte today's (a test per consumer).

## Evidence gates

| Gate | Before | How |
|---|---|---|
| 5a ships (off) | the recording through the ingest equals today's | Tests: a fake TS provider over HTTP; the recording file is the provider's bytes from the join point (byte comparison), reconnect, eviction, linger, stop by SIGINT, switch off = today's arguments. |
| 5b ships (off) | an HLS session fed through a pipe produces what `-i <url>` produces | **`stream-doctor bench --via-ingest <sample>`**: the server's own argument builders run twice on a reference sample served over local HTTP, once `-i <url>`, once through an ingest into `pipe:0`, compared per segment (count, durations, first PTS, A/V start skew, timestamp warnings). Run locally on synthetic HEVC HDR10/50 fps/HE-AAC samples, and by Mark (or a session with server access) on the five reference samples. |
| 5b on for Mark | watch + record share one connection; a different channel still meets the limit; HDR/50 Hz/HE-AAC unchanged on the Apple TV | Mark's device test: record a channel, watch it on the TV and the phone, try a second channel (refused/prompted as today), check Stream info and the HDR/50 Hz switch. |
| 5c | R7's thresholds come from data | Real reader byte rates from production logs (logged by 5a/5b), as R7 always required. |
| B4 | no slot leaks, arbitration, cancellation, crash cleanup, bounded memory, HDR/50 Hz/HE-AAC, rollback | A week on with the switch on, the Status page's ingest panel showing no leaked leases, then one retirement per commit. |

Memory bound: ingests are at most one per (pool, channel) and pools are bounded by the providers' limits, so with Mark's
setup (a few connections) the worst case is a few × 48 MB plus 16 MB per subscriber backlog. The Status page shows each
ingest's buffer bytes, subscribers, byte rate and reconnects.

## Risks

- **A provider that serves HLS, not TS**, or redirects to one: refused at start, legacy path. Logged once per URL hash.
- **Pipe input and ffmpeg's probing**: ffmpeg cannot seek a pipe. Live TS is never seeked, and finite sources are excluded.
  The bench in §6 is the check.
- **The 38 s cut** still happens; the ingest only makes one reconnect serve everyone. The resend of old content remains
  ffmpeg's to rebase, as today.
- **Production's ffmpeg 6.x vs 9.0**: the bench must run on the server.

## Known limitations

- First usable bytes and a reconnect each have an absolute deadline (`firstBytesMs`, `reconnectMs`); closing a connecting
  ingest rejects its waiters as a cancellation (`ingestCancelled`, never answered with a direct connection) (0230).
- Relay legs and standbys read through it (0282); warm channels and direct plays still open their own connections.
- A measured feed reconnects at its stored channel/provider limit (0292: 24 s by default, up 2 s on lag, at most 28 s).
  A clean 3 hours of reading ≥4 s under the level lowers it 2 s; progress is saved each minute and on close. Daily
  Provider pauses can change; device acceptance of adaptive limits remains outstanding.
- A standby only helps when the backup's feed matches (codec, size, frame rate, audio): TNT Sports 4 has none (FR-14).
- Benched SAME on seven real samples with production ffmpeg (18 Oct); no current feed is uneven, so the `igndts` path is
  covered by unit tests only.

- **Incompatible media during a same-provider renewal ends the relay** (finding FR-27, answered, no code change): the
  candidate is marked unusable for that relay because splicing changed media contracts is unsafe; the relay ends without
  provider-wide quarantine or a `providerReason` event. Reproduce with a new epoch that changes codec, resolution or audio
  layout and check the relay-local teardown.
