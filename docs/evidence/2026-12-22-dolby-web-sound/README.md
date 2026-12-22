# Dolby recordings: a stereo track for browsers (#514), 22 Dec 2026

Generated clips: H.264, E-AC-3 5.1 (440 Hz tone) and AAC stereo (1000 Hz tone), so what plays can be told apart.

**Edge 159 (Linux, headless), `<video>`:** bytes of sound decoded after 2.5 s, and the tone heard.

| File | Sound |
|---|---|
| E-AC-3 alone (as today) | 0 bytes, silent |
| E-AC-3 enabled, AAC disabled | 0 bytes, silent |
| E-AC-3 then AAC, both enabled | plays the AAC |
| Made by the server's `makeMp4` with ffmpeg 9.0.2 | plays the AAC, also after a seek |

A recording watched while it records (hls.js, E-AC-3 or AC-3): `bufferAddCodecError`, nothing plays, not even the picture.

**AVPlayer, macOS 27.3:** a muted player with an audio tap on each track; the track's samples arrive only if it is played.

| Layout | Played | Choices shown |
|---|---|---|
| E-AC-3 + AAC, both enabled, groups 1 and 2 (ffmpeg's own) | **both at once** | 1 |
| both enabled, one group | E-AC-3 | 2 |
| AAC enabled, E-AC-3 disabled, one group | AAC (Dolby lost) | 2 |
| the same, E-AC-3 naming the AAC as its fallback | E-AC-3 | 1 |

The shipped layout (both enabled, one group, fallback) on macOS, tvOS, iPhone and iPad simulators: to be added before release.

ffmpeg's grouping is `per_stream_grouping` in `libavformat/movenc.c`, set when more than one track of a kind is enabled.
