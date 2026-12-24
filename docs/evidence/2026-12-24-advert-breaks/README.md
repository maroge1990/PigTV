# Advert breaks: our own look against the breaks read by eye (24 Dec 2026)

Six recordings, at full size (c7026beb; 212, 218 and 219 on 0c67c7f3, before a change to the shrunk rule only; ffmpeg 8.0.1). No pictures here: they are broadcasts. Edges by eye are good to about 10 s.

| Recording | By eye | Comskip | Ours |
|---|---|---|---|
| 212 football, 4K HEVC, 3 h 31 | 8 | 0 (out of time) | 8 |
| 214 football, 1080p50, 2 h 06 | 4 | 4 | 4 |
| 216 football, 1080p60, 2 h 02 | 4 | 4 | 4 |
| 217 sports talk, 720p30, 3 h 14 (logo stays, picture shrinks) | 16 | 0 | 13 |
| 218 cricket, 4K, 7 min | 1 | 1 | not judged, so Comskip |
| 219 quiz, 720p, 4 min | 1 | 1 | not judged, so Comskip |

- No mark covers live play, and none starts more than 10 s early. The first of 214 also covers the sponsor and titles after its adverts
  (36 s). Several start late or end early, the last of 216 by 103 s: those leave some adverts in.
- The limits were set on these files, so this says little about new ones.
- The first rule for a mark that stays on in adverts failed when the mark was learned twice (212: no break found), and its first repair
  dropped the logo of 214. The rule now asks whether a mark ever goes for adverts itself; both have a test.
- Full size, first try (b82af207): 212 lost 6 of its 8 breaks and ffmpeg took 2.7 GB. ffmpeg starts its sound filters again where the sound's
  format changes, and `aresample=first_pts=0` then wrote silence from 0 each time: 32 hours of sound for 3.5. The small copies had one
  format throughout and hid it. Sound is now placed by its own times; a test changes between stereo and 5.1 and starts it late.
- Full size, second try (8ce33706): every break came too early, by up to 5 minutes. The sound's times came on ffmpeg's log beside the
  pictures', and lines from two threads mixed. Sound now comes with its times inside (FLV), and a run whose pictures and times do not
  match up fails. Small copies did not show this one either: only a full-size run counts as proof.
- Full size, third try (d0b7eb32): all 32 found, the same twice. One began 33 s early, over studio talk without the logo (216). A break
  now begins and ends only where the sound goes altogether or the picture is black, not at a pause in talk.
- Full size, fourth run (50df9769), one ffmpeg thread on a Ryzen 9600X: 212 took 301 s, the HD ones 46 to 79 s; ffmpeg took up to 367 MB and
  node up to 570 MB. Not measured on the server's slower processor.
- An independent check then made two wrong breaks from made-up pictures: 4:3 film between black sides, and half-time talk under a logo that
  never goes. A shrunk picture then counted only with
  narrow sides of one width (217: 11 or 12 of 384 columns).
- A second check joined two breaks over the studio between them. Each run of full silences at the spacing of adverts is now a break of its own,
  pauses in talk count for nothing, and shrunk adverts must come at least 4 times. The third of 216 is now two,
  without the match clip inside it; the first still covers the scoreboard page (about 30 s) between two runs of adverts. Made-up half-times, innings breaks, rain, pre-game and post-match give none.
- Full size on that last rule (3453a1d9), once each: all 32 breaks found, none new; 212 took 301 s, the HD ones 45 to 78 s, ffmpeg up to 366 MB,
  node up to 564 MB.
- Two Codex rounds and a check of the fixes: a split screen, a clip or an interview counted as shrunk adverts; missing sound taken for silence; marks lost when a
  second look failed; a dead ffmpeg left behind; a search beside one that hangs. Each has a test. The shrunk rule is now stricter: 6 breaks
  with three silences inside, and two inside each one marked. In 217, 9 have three; 642, 8986 and 10422 have fewer than two and are missed
  (6.7 minutes). A break split by a 10 s channel card counts as two marks.
