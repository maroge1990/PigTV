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
  holding `GET /api/settings` back 0.8 s: an older fault, not fixed here.

## Tests

All 1,032 web tests pass. Full suite in a cloud container: 3,780 pass, 20 fail, none in web code: four speed budgets (the
container is slower than the Mac they are set for), `recording-prepare` I1 and K, and `recording-thumbnails`, which fail there
without this change too. The Mac gate has not run.
