# Advert breaks: our own look against the breaks read by eye (24 Dec 2026)

Six recordings, small copies (384x216, key frames and sound). No pictures here: they are broadcasts. Edges by eye are good to about 10 s.

| Recording | By eye | Comskip | Ours |
|---|---|---|---|
| 212 football, 4K HEVC, 3 h 31 | 8 | 0 (out of time) | 8 |
| 214 football, 1080p50, 2 h 06 | 4 | 4 | 4 |
| 216 football, 1080p60, 2 h 02 | 4 | 4 | 4 |
| 217 sports talk, 720p30, 3 h 14 (logo stays, picture shrinks) | 16 | 0 | 16 |
| 218 cricket, 4K, 7 min | 1 | 1 | not judged, so Comskip |
| 219 quiz, 720p, 4 min | 1 | 1 | not judged, so Comskip |

- No mark covers live play. One starts about 19 s early, over half-time studio talk (216). Several start late or end early (212 twice, 216
  twice): those leave some adverts in, and take nothing out.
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
