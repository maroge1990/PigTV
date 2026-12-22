# Playback

A client asks for a channel; the server picks a provider's copy, starts or joins ffmpeg, and answers with an HLS address.

| Looking for | File in `server/` |
|---|---|
| The request and its answer | `routes/playback.mts`, worked out in `services/playbackResolve.mts` |
| Copy, repackage or re-encode | `services/playbackStrategy.mts`, `services/streamProbe.mts`, `channelProfiles.mts` (saved probes), `adtsProfile.mts`, `hwDetect.mts` |
| Trying each provider in turn | `services/playbackStart.mts`, `services/providerRouting.mts` |
| Who owns a stream, connection counts, takeover | `services/streamCoordinator.mts` (one set of locks: change with care) |
| The ffmpeg session and its command | `services/transcodeSession.mts`, `services/ffmpegArgs.mts`, `services/ffmpegFailure.mts` |
| Playlists | `services/hlsPlaylist.mts`, `services/masterPlaylist.mts`, `routes/transcode.mts` |
| One reader per provider stream | `services/ingest.mts`, `services/tsKeyframes.mts` |
| Recovery in the middle of a play, hot standby | `services/streamRelay.mts`, `services/stallWatchdog.mts` |
| Feed faults: loop, behind, placeholder | `services/feedLoop.mts`, `feedPace.mts`, `feedLag*.mts`, `feedPlaceholder.mts` |
| Error words the viewer sees | `services/playbackErrors.mts` |
| Warming the next channel; where a start's time goes | `services/channelWarming.mts`; `services/startPhases.mts` |

**Before a change:** capture first (AGENTS.md › Rules): `scripts/stream-doctor.js`; the steps are in
[`architecture/playback.md`](../architecture/playback.md) › Diagnosing playback. A real provider connection needs Mark's yes.

**Read as needed:** [`architecture/playback.md`](../architecture/playback.md) (HLS sessions; relay and its transition table) ·
[`architecture/ingest.md`](../architecture/ingest.md) · [`ARCHITECTURE.md`](../ARCHITECTURE.md) › Ownership, admission and accounting ·
[`CLIENT-CONTRACT.md`](../CLIENT-CONTRACT.md) §2, C-B, C-C, C-D, C-J, C-W.

**Tests** (`node --test test/<name>`):
- Resolve and start: `native-playback*`, `playback-*`, `resolve-*`, `start-*`, `provider-failover*`
- Ownership and counts: `stream-coordinator*`, `coordinator-*`, `connection-*`, `shared-session-accounting*`, `session-*`
- ffmpeg and HLS: `ffmpeg-args-golden*`, `hls-*`, `transcode-*`, `hdr-*`, `frame-rate-*`, `heaac-*`, `audio-encode*`, `media-toolchain*`, `dts-classify*`, `analysis-window*`
- Ingest, relay and feeds: `ingest*`, `ts-keyframes*`, `stream-relay*`, `reconnect-recovery*`, `feed-*`, `placeholder-*`, `stall-*`

**Neighbours:** a recording reads the same shared stream (run `ingest-recordings*`, `feed-*-recording*`); the web player is in
[Web app](web.md). Playback always needs the Codex review (AGENTS.md › Reviews).
