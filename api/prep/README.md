# Restructure phase 0 prep (api/prep)

Tooling for testing with real data without publishing it (RESTRUCTURE-PLAN section 6.1). Both repos are public.

- `web-inventory.js` writes `client-inventory-web.json`: every request `public/` can make (method, path, queries, call sites).
  A heuristic scan; phase 1 cross-checks it with a request trace on the fake-provider rig.
- `gen-fixtures.js` turns PRIVATE captures (`<name>.json` + `<name>.meta.json`, GET only, kept outside every git
  checkout) into public fixtures. Only keys found in `test/golden/` (or `allowed-extra-keys.json`) survive; free text is
  synthetic with the same shape (length, trailing space, accents, emoji); ids are remapped consistently; times move onto
  1 Nov 2026; arrays are capped but keep every distinct shape.
- `check-fixtures.js <dir> [--captures <private dir>]` refuses a set that is not in `MANIFEST.json` with a matching hash,
  carries a URL, LAN IP, email, JWT, credential key or filesystem path, or (with `--captures`, local only) repeats any
  real capture string.
- Workflow: capture, `gen-fixtures.js --strict`, `check-fixtures.js --captures`, READ every file (Claude plus an
  independent reviewer), then commit. Never commit captures.
- Tests: `test/prep-fixtures.test.js`.
