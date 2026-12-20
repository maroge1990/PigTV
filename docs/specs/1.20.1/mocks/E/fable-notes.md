# Board E: the Sport home card family. Fable's notes, 20 Dec 2026

Mark on TestFlight 1.20.0: the iPad 13 Live now card is "closest to what good looks like"; team names, sport name and logos should be
consistent across all cards on a device; top left the sport, top right the game time, the start or the recording's length; recordings keep the
pink bar with no words, and get team colours and line art. Mocks only.

Files: `EBoard.png`; `E1` `E2` `E3` × `-AppleTV.png` (1920 × 1080, @1x), `-iPad13.png` (1376 × 1032 pt, @2x), `-iPad11.png` (1210 × 834 pt, @2x).
Generators: `gen_e.py`, `board_e.py`, and in the folder above `common.py` (the card), `board.py`, `shoot.js`, `assets/`.
Rebuild: `python3 gen_e.py <work>` → `NODE_PATH=$(npm root -g) node ../shoot.js <work> .` → `python3 board_e.py . <work>` → `node ../shoot.js <work> . EBoard`.

## The rule shared by all three options
One card, three kinds. Only the top-right corner and the foot differ.
- **Top left:** the sport's label, the one the Live now card shows today (Premier League, NFL, AFL, Cricket, Formula 1). Never the match-up.
- **Top right:** live = red dot + red status (600); coming up = day in grey + time in white bold, a rose ring before it when it will record;
  recording = its total length in white (600), e.g. "2 h 40 min". The ring sits in the right group, so it never moves the left label.
- **Two rows:** badge, name (700), rose star after a followed side; on a live card the score at the right (cricket: overs beside it).
  Badge, name and row positions are the same on all three kinds of a device (the bar is laid over the foot, it takes no height from the rows).
- **Foot:** no words on any card. A recording has the pink bar only (track white 20 %, fill rose). Not started = empty track; watched = full.
- **Surface:** T4 (`common.tint`, the 1160 rule unchanged) on every two-sided card, recordings included; single events keep the muted
  competition gradient. Our line art lower right at full card height on every card.
- **Badges:** no backing disc, except behind a crest that would vanish: of the 16 badges drawn only Tottenham (one-colour navy on its own navy
  tint). Cowboys, Collingwood, Rams (ESPN's dark-background file) need none.
- **No team logo:** the competition's logo in the badge slot, as tall as a badge and up to 1.6 badges wide (Formula 1); no logo at all → our
  line art for the sport as the badge (Golf: the drawing's own corner at 80 %, stroke 5). Title at the name size (two lines allowed), the
  session under it in grey; a followed driver gets the star there ("Qualifying · Oscar Piastri ★").
- Home chrome unchanged: Apple TV A2 (cards 575 × 236), iPad 13 B2 four rows (419 × 188), iPad 11 three rows (370 × 198).

## The options (points; badge · name · score · corner text)
| | Apple TV | iPad 13 | iPad 11 | Bar |
|---|---|---|---|---|
| **E1** Today's Live now card, for all three | 46 · 26 · 36 · 23 | 50 · 26 · 40 · 15 | 42 · 23 · 33 · 14.5 | 5 / 4 / 4 high, inset to the padding, 12 / 9 / 8 above the foot |
| **E2** Bigger rows, bar on the card's foot | 60 · 31 · 44 · 23 | 56 · 28 · 40 · 16.5 | 48 · 25 · 34 · 15.5 | 7 / 6 / 5 high, edge to edge on the card's foot, square ends |
| **E3** A header strip for the two corners | 52 · 28 · 40 · 25 (600), strip 48 | 52 · 27 · 40 · 18 (600), strip 36 | 46 · 24 · 34 · 17 (600), strip 34 | 8 / 6 / 5 high, inset, 12 / 9 / 8 above the foot |

Padding top / sides / bottom: E1 18/22/16, 13/18/12, 12/16/11; E2 18/22/18, 12/18/12, 11/16/11; E3 strip then 22/20, 18/14, 16/13.
Overs 18 / 15 / 14 (E1), 20 / 14 / 13 (E2), 19 / 15 / 14 (E3). Session line 23 / 16 / 15, 24 / 17.5 / 16.5, 23 / 17 / 16. Strip: black-plum at 30 %.

- **E1 cost:** the height the foot line gave back stays empty, and the iPad corners stay 15 pt, small beside 26-pt names.
- **E2 cost:** on iPad "Australian Grand Prix" takes two lines beside the F1 logo; the iPad sizes are capped by the cricket
  row ("Australia 84.2 ov 287/5"), so they are only a step above today's Live now card there. The Apple TV gains most.
- **E3 cost:** the strip cuts the top off the team colours and the line art, and the card reads as two parts; the rows are smaller than E2's.
  Gain: red live time never sits on a red team half (Board T's weakest spot).

## Pick: E2. Closest to today: E1
E2 spends the freed height on what Mark praised (large logos and names), makes the three lanes one family at the largest size that survives a
cricket score, and the edge bar reads as "progress" without stealing row height. E1 is the 1.20.0 Live now card copied across, so it is the
smallest build. E3 is the answer only if the corners are found too quiet on the device.

## Seen on the renders
- `shoot.js` reports nothing clipped, squeezed, overlapping or missing in the nine renders (after E2's iPad sizes came down from 58 · 29 · 42,
  where "Australia" was cut by the cricket score).
- Event cards: the wide logo moves the title right of the other cards' name column. Kept: a square slot makes the F1 logo 12 pt high.
- Golf's line-art badge is thin beside real crests; a heavier purpose-drawn icon per sport would be better than the scene's corner.
- Rams' standard logo (royal blue) all but vanishes on its navy tint; the mock uses ESPN's dark-background file. The app needs that rule
  (prefer the dark variant on a tinted card) or Rams becomes a second disc.

## Open points
1. "The sport" top left: drawn as today's Live now label (competition where a sport has several). If Mark means the sport itself
   ("Football", "American football"), only the words change.
2. Unwatched: an empty track replaces the word "Unwatched". If that is too quiet, the alternative inside the rule is a rose dot before the length.
3. E1's Apple TV sizes are the A2 mock's (46 · 26 · 36); the 1.20.0 code derives them from the card and may draw a little smaller.
4. Team colours are typed by hand, as on Board T. Not drawn: light appearance, iPad portrait, focus on a recording or coming-up card.
5. The lead adds Claude's pick: put `CL` in an option's `tags` in `board_e.py` (the dashed slot is the place).
