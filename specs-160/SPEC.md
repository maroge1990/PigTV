# Sport home open game tile: B + records (Mark agreed 13 Dec 2026, 07:30Z)

Board: `GC2OpenTileB2.png` (round 1 options are in `GC1OpenTile.png`). To regenerate: `python3 gen.py OUT && node shootall.js OUT/GC2OpenTileB2.html`.
This replaces the focused layout in 1.4.0 spec D1 (testflight-110/SPEC-1.4.0.md). The rest tile is unchanged. Apple TV first; iPad landscape follows
because it uses the TV Sport page. Log iPhone and web in PARITY.md. This is a design change, so it ships as a minor version.

## O1 · Open tile layout (580 wide, same height as the rest tile)
- No side column and no divider rule.
- **Rows 1–2:** logo, full team name, and at the right edge what a score would show: the **score** when live or finished, otherwise the
  team's **win-loss record** ("7-6", "3-10"; football leagues "W-D-L" as ESPN gives it). Records use the secondary colour and semibold
  weight. A name shortens before a score or record does.
- **Row 3:** "**stadium · channel**" in the secondary colour, one line, cut at the end if too long. With no stadium, show the channel
  alone.
- **Bottom line:** exactly the rest tile's. The clock (red dot + clock) or the start time sits bottom-left and the **competition badge**
  bottom-right. Both stay at the same offsets from the bottom-left and bottom-right corners as at rest.
- **The time never changes on open:** no day is added ("5 am" at rest = "5 am" open). The day still appears only on the midnight
  divider.
- No competition words anywhere on the tile.

## O2 · Badge flicker (Mark: the badge appears and disappears while flicking along the row)
- Likely cause, to confirm in the code: the 1.4.0 open layout has no badge but the rest layout does. Moving focus therefore removes one
  tile's badge and brings another's back.
- Fix: one badge view (and one time view) shared by both states, pinned to the corners and moving with the width animation. There is no
  if/else branch that rebuilds or crossfades it. Only the names, the records and row 3 change on open, and they stay clipped to the tile
  (D1's "must fix" still holds).
- Test (fails on today's code): the badge, and the time, exist with the same identity at rest and open, and stay at the same offsets
  from the tile's corners.

## O3 · Records and spoilers
- Hide the records while a game is live, break or finished (the score takes their place), and whenever **Avoid spoilers** is on (a
  record gives away past results).
- With no record from ESPN (cricket, AFL, F1, many cups), the space stays empty. Never show "0-0".

## O4 · Server (additive, CLIENT-CONTRACT C-O/C-R + golden)
- Cards gain `venue`: `{ name, city }` or null, taken from the ESPN scoreboard's `competitions[].venue` (`fullName`,
  `address.city`). This is in `sportsScoresEspn.js`, beside `circuit`, which is F1-only today. Team games carry no venue now.
- Each competitor gains `record`: ESPN's overall `records[]` summary (the `type: "total"` entry, else the first one), or absent.
  Today's code reads no records.
- Spoiler rule on the server too: leave `record` out when the asking account has Avoid spoilers on, so no client has to remember.

## Device steps for Mark (T5)
1. Sport home: flick along the game row. The NFL badge and the time stay put on every tile. Only the focused tile widens, with full
   names and records.
2. The open tile shows "Bank of America Stadium · CBS (Charlotte)" in grey, and "5 am" with no day.
3. On a live game, the open tile shows scores, not records. With Avoid spoilers on, no records appear anywhere.
