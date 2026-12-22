# api/: the client contract

| File | What it is |
|---|---|
| `openapi.yaml` | OpenAPI 3.1: every route the server answers, who calls it, its parameters, bodies and answers. The Swift client (`PigAPI`) and the web's TypeScript declarations are generated from it (restructure plan 3.1, decision 2). |
| `generated/pigtv-api.d.ts` | The web's TypeScript declarations, generated from the spec by `npm run api:types` (openapi-typescript, pinned); committed, and checked current by the test. |
| `client-inventory.json` | The hand-kept part of the client request inventory: web calls the scan cannot see (a method or path in a variable or ternary) and what it ignores, query names built at run time (`webQueries`), Apple statuses only older servers send (`appleStatusNotes`) and which success statuses the Apple app decodes (`appleDecodes`). |
| `prep/client-inventory-web.json` | Every request `public/` makes, found by `node api/prep/web-inventory.js` (must stay current: the test reruns it). |
| `prep/client-inventory-apple.json` | Every request the Apple app makes, read from PigTV-Swift (`prep/README.md` says which commit and how). |

`test/helpers/apple-client-routes.js` (every route a shipped Apple build calls, legacy ones included) completes the
inventory. `docs/CLIENT-CONTRACT.md` keeps the meaning, rules and error texts; the spec keeps the shapes.

## What `test/openapi-contract.test.js` checks

1. The spec is valid OpenAPI 3.1; every operation has a unique `operationId`, its clients (`x-pigtv-clients`), its
   path parameters and a 2xx answer.
2. Spec and server agree: every route on the real app (server/index.mts loaded with listen() stubbed, its stack walked
   in order by `test/helpers/route-lister.js`) is an operation and every operation a route; each operation's path,
   requested from the running app with every route's handlers swapped for a marker, reaches its own route (a literal
   route shadowed by a parameter route, or middleware that ends a method ahead of it, fails). A literal path segment never stands for a parameter, except the
   sample ids the route lists and stored answers use.
3. Both directions against the clients, with exact methods: every request in the inventories is an operation naming
   that client, with its query parameters declared (a query built at run time, `?${params...}`, has a `webQueries` entry per builder: site, builder text, and
   exactly the `name=` pieces its function writes, after a quote or an `&`); every
   operation naming `web`, `apple` or `apple-legacy` is a request that client makes.
4. Every golden (`test/golden`) and real-shaped fixture (`test/fixtures/real-shaped`) validates against its
   operation's answer schema, and so do answers from branches no stored answer covers (direct play, a favourites row,
   an unnumbered guide row, a fractional position, duplicate schedule and rule, the resolve 409).
5. Every JSON answer today's Apple app reads has a typed schema; observed shapes require nothing and allow null.
6. Each 401 is declared as its middleware sends it: `requireAuth` plain text, `streamAuth` JSON, either behind both;
   HEAD answers declare no body.
7. What the Apple inventory says about each call, independently of the spec: each way it authenticates is a security
   requirement on its own, it sends a JSON body, an operation is open only if the app also calls it with no token, each status it decodes answers
   typed JSON only and each it expects empty has no body (where the inventory names a success status, `appleDecodes`
   in `client-inventory.json` lists which), and every status it handles (one only older servers send is noted in
   `client-inventory.json` `appleStatusNotes`).

## Changing an endpoint

- New or changed route: edit `openapi.yaml` in the same commit (the test fails until the spec and the router agree), and
  `CLIENT-CONTRACT.md` for its meaning.
- New web call: rerun `node api/prep/web-inventory.js > api/prep/client-inventory-web.json`; if the scan cannot see it,
  add it to `client-inventory.json` with its call site and why.
- New Apple call: add it to `test/helpers/apple-client-routes.js` and the spec with `apple` in `x-pigtv-clients`;
  re-extract `prep/client-inventory-apple.json` when the app's calls change.

## How far the shapes go (21 Dec 2026)

- The first draft was generated from the routers, the goldens and the real-shaped fixtures, then written by hand where
  no stored answer exists (pairing, favourites, playback control, recording actions, thumbnails, preferences, media).
  Shapes marked `x-pigtv-shape: observed` come from the stored answers, which cover only some branches, so they
  require nothing and allow `null` everywhere (the keys every stored answer had are listed in `x-pigtv-seen-always`);
  a generated client decodes them leniently. Unmarked shapes were written from the server code (Channel,
  PlaybackDecision, ResolveConflict, RecordingPosition, the pairing, playback-control and recording-action answers).
  Before the app adopts an operation (plan 3.1, transport check), its shape is compared with the app's own type and
  written out in full.
- Answers only the web reads (admin: sources, links, EPG, lineup, users, status) are declared but untyped (`schema: {}`);
  they are typed when the web's declarations are generated.
- `additionalProperties` is left open: the server may add fields at any time (CLIENT-CONTRACT: changes are additive).
