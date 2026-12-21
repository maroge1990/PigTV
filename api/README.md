# api/: the client contract

| File | What it is |
|---|---|
| `openapi.yaml` | OpenAPI 3.1: every route the server answers, who calls it, its parameters, bodies and answers. The Swift client (`PigAPI`) and the web's TypeScript declarations are generated from it (restructure plan 3.1, decision 2). |
| `client-inventory.json` | The hand-kept part of the client request inventory: web calls the scan cannot see (a method or path in a variable or ternary) and what it ignores. |
| `prep/client-inventory-web.json` | Every request `public/` makes, found by `node api/prep/web-inventory.js` (must stay current: the test reruns it). |
| `prep/client-inventory-apple.json` | Every request the Apple app makes, read from PigTV-Swift (`prep/README.md` says which commit and how). |

`test/helpers/apple-client-routes.js` (every route a shipped Apple build calls, legacy ones included) completes the
inventory. `docs/CLIENT-CONTRACT.md` keeps the meaning, rules and error texts; the spec keeps the shapes.

## What `test/openapi-contract.test.js` checks

1. The spec is valid OpenAPI 3.1; every operation has a unique `operationId`, its clients (`x-pigtv-clients`), its
   path parameters and a 2xx answer.
2. Spec and server agree: every Express route is an operation and every operation a route (read from the real routers).
3. Both directions against the clients: every request in the inventories is an operation naming that client, with its
   query parameters declared; every operation naming `web`, `apple` or `apple-legacy` is a request that client makes.
4. Every golden (`test/golden`) and real-shaped fixture (`test/fixtures/real-shaped`) validates against its
   operation's answer schema.
5. Every JSON answer today's Apple app reads has a typed schema.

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
  Components marked `x-pigtv-shape: observed` are as the stored answers show them: a field never seen as `null` there is
  not nullable here unless `CLIENT-CONTRACT.md` says so, and the real-shaped fixtures keep only keys the goldens have.
  Before the app adopts an operation (plan 3.1, transport check), its schema is compared with the app's own type.
- Answers only the web reads (admin: sources, links, EPG, lineup, users, status) are declared but untyped (`schema: {}`);
  they are typed when the web's declarations are generated.
- `additionalProperties` is left open: the server may add fields at any time (CLIENT-CONTRACT: changes are additive).
