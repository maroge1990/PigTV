# The web tidied after the split (#64)

On top of the split (`f77869a`): `66aacfe` unused styles, `5d5945d` handling for older servers, `81343b9` every request a
named call in `api.js`, `eebe28f` each Settings panel a class. No server code. Nothing a person sees should change.

## Old against new

`node scripts/web-compare.js --ref f77869a --cand .`: 547 steps (journeys, every kind of control pressed, a channel and a
recording played, the upgrade over held files). 543 the same. The four that differed:

- **Two steps of playing from the Guide** failed alike on both sides: the presses before them had left one channel in the
  Guide. Run alone (`--only "play "`): 34 steps, 0 differ.
- **"Please fill out this field"** is the browser's own bubble, caught part-way through its fade. The script now keeps it
  away; run again: 17 steps, 0 differ.
- **"Sync channels and guide every"** showed 24 hours on the old side and Manual only (the saved value) on the new. The page
  reads the player's copy once as it opens, so it shows the default if the settings arrive later. Shown on `f77869a` by
  holding `GET /api/settings` back 0.8 s: an older fault (#488).

## Tests

All 1,032 web tests pass. Full suite in a cloud container: 3,780 pass, 20 fail, none in web code: four speed budgets (the
container is slower than the Mac they are set for), `recording-prepare` I1 and K, and `recording-thumbnails`, which fail there
without this change too. The Mac gate has not run.

## After Codex (one round on the split, one on this)

- **High, fixed:** a script that did not arrive left the splash up for good. The app now says so, with Reload.
- **Medium, fixed:** the comparison did not write down playback requests, cut bodies at 300 characters, counted repeats once and
  took a step that failed on both sides as a match. **Low, fixed:** a missing browser notice was hidden, a link in a comment
  counted, and nothing held the delete of a booking to one call.
- **Medium, left:** a stylesheet can miss while the server is updated; a reload fixes it. The Sport front page needs a server of
  build 1017 or later (`sections`, `more`), and the version badge one that sends `display`: 3.16.3 and 4.0.0 do.
- **Low, filed:** #500 (the unused-styles test), #501 (Settings › Recording loading twice).

The 34 steps that had found nothing to press: the phone's channel list was closed, "Expand all" had folded every group, Search was
looked for on a blank page, and a viewer has no Settings. The first three now run; what a viewer or a size lacks is left out by name.

The stricter comparison, run again:

| Versions | Steps | Differences |
|---|---|---|
| Before the split and after it (`ce3b2874`, `f77869a`) | 542, then 177 | 0, see below |
| The split and this tidy-up with the fixes (`f77869a`, branch head) | 540 | 0 |

The first run of the stricter script on the split had 21 steps that differed or failed, all from the script or the sync interval
(#488): logos asked for again, a reload that cut the first load short, nothing left to play, a control looked for where there is
none. The script was corrected and every part they were in run again: the 177.
