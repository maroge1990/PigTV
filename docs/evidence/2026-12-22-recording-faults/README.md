# Recordings that could be lost: builds 1138–1142 (server 3.16.2, #377)

Each fix has a test that fails on the build before it (`test/recording-stable-channel`, `recording-rules-team`,
`sport-front-banners`).

## Codex round 1 (on 1138–1141): 2 high, 4 medium

| Finding | Outcome |
|---|---|
| High: a postponement heard while a due recording got ready still let it start | Fixed in 1142: asked again at the start's last guard |
| High: rolling back below 3.16.2 drops a postponed game's rule | Accepted: the older build does what it always did, for as long as it runs. `docs/OPERATIONS.md` lists the query to run first, as for 3.8.0 |
| Medium: a restart between a cancel and its clean-up left what reads as a viewer's no | Fixed in 1142: one transaction |
| Medium: postponed and given a new date between two rule passes, the old recording held the new date back | Fixed in 1142: the recorder's tick (15 s) notes it, not only the 15-minute pass |
| Medium: a cached schedule past its time stood in for a failed read, so the game was refused | Fixed in 1142: it can find a game, never refuse one |
| Medium: a team rule's booking made before build 1121 (no made-by entry) is not cancelled | Accepted: a rule books at most 72 h ahead, so none is left three days after 1121 is installed; which of those are a viewer's cannot be told |
