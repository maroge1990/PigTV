# Dolby recordings: a stereo track for browsers (#514), 22 Dec 2026

Generated clips: H.264, E-AC-3 5.1 (440 Hz tone) and AAC stereo (1000 Hz tone), so what plays can be told apart.

**Edge 159 (Linux, headless), `<video>`:** bytes of sound decoded after 2.5 s, and the tone heard.

| File | Sound |
|---|---|
| E-AC-3 alone (as today) | 0 bytes, silent |
| E-AC-3 enabled, AAC disabled | 0 bytes, silent |
| E-AC-3 then AAC, both enabled | plays the AAC |
| `stereo.mp4`, from the server's `makeMp4` (ffmpeg 9.0.2) and `serveWithRangeSupport` | plays the AAC, also after a seek |
| `media.mp4`, the same file | 0 bytes, silent |

A recording watched while it records (hls.js, E-AC-3 or AC-3): `bufferAddCodecError`, nothing plays, not even the picture.

**AVPlayer:** a muted player with an audio tap on each track; a track's samples arrive only if it is played. macOS 27.3, and the
Apple TV 4K (tvOS 27.0), iPhone 18 Pro Max and iPad Pro 13-inch (iOS 27.0) simulators. In brackets: choices of sound shown.

| Both tracks visible | macOS | tvOS | iPhone | iPad |
|---|---|---|---|---|
| both enabled, groups 1 and 2 (ffmpeg's own) | **both at once** (1) | **both at once** (1) | **both at once** (1) | **both at once** (1) |
| both enabled, one group | E-AC-3 (2) | **AAC** (1) | E-AC-3 (2) | E-AC-3 (2) |
| both enabled, one group, E-AC-3 naming the AAC as its fallback | E-AC-3 (1) | **AAC** (1) | **AAC** (1) | **AAC** (1) |
| AAC enabled, E-AC-3 disabled, one group, the same fallback | E-AC-3 (1) | **AAC** (1) | **AAC** (1) | **AAC** (1) |
| E-AC-3 alone | E-AC-3 (1) | E-AC-3 (1) | E-AC-3 (1) | E-AC-3 (1) |

So no layout with two visible tracks keeps Dolby everywhere (a real device may choose otherwise than its simulator; not measured).
What ships hides the AAC track: its box is named `free`, and only `stereo.mp4` names it `trak` again.

**What ships, on the same four:** made by the server's own `makeMp4` (e01f890c; its output is unchanged since).

| File | macOS | tvOS | iPhone | iPad |
|---|---|---|---|---|
| as it is on disk (`media.mp4`) | E-AC-3 (1) | E-AC-3 (1) | E-AC-3 (1) | E-AC-3 (1) |
| with the two names switched (`stereo.mp4`) | AAC (1) | AAC (1) | AAC (1) | AAC (1) |

The first has one sound track to AVPlayer, as the E-AC-3-only file does. Simulators, not devices, except macOS.

ffmpeg's grouping is `per_stream_grouping` in `libavformat/movenc.c`, set when more than one track of a kind is enabled.
