# Type checks for the web app (on 4.3.0 at 1e8bb32a)

`tsc` now reads `public/js` (`tsconfig.web.json`; conventions in `docs/architecture/typescript.md`). No behaviour
change is intended: comments, casts in parentheses, `?v=`, and each part named before `Object.assign` adds it.

**Proof**
- `same-code.js <repo>` (needs `acorn`): the syntax tree of every changed file in `public/` equals 4.3.0's, allowing
  only for the named part. 41 files, 0 differ.
- `scripts/web-compare.js --ref 1e8bb32a`: 540 steps on the code before the API typing, 1 differed (computed styles
  of one element on Settings > Playback; same picture and markup). Settings run again later: 198 steps, 2 differed,
  both `#epg-refresh-interval` reading "0" or "24" by timing, once on each side (the race the web split recorded). The
  API typing that followed adds comments only, which `same-code.js` covers.
- `npm test`: the failures left are the cloud container's usual ones (recording-thumbnails, recording-prepare I1/K).

**Found by the check, not fixed**
- `public/js/pages/sport/RecordState.js` (record button's clash notice) and `RecordWindow.js` (same wording):
  `conflictsWith` is a list of schedule ids (`server/routes/recordings.mts`), so the notice reads "It clashes with 12."

**Gaps in `api/openapi.yaml`** (the web reads fields the spec does not name; typed loosely in `api.js`)
- `GET /api/settings` names two fields. `GET`/`PUT /api/sports/follows` disagree with what the page keeps.
- Many admin answers have no shape at all.
