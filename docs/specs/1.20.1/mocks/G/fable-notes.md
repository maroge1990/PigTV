# Board G: Coming up pop-up, header controls at one size. Fable's notes, 20 Dec 2026

Mark on TestFlight 1.20.0: "the Following / All events toggle is much larger than the All sports / All leagues / All teams filters (iPad
especially, slightly larger on Apple TV)"; on Apple TV "you can't read the filters". Mocks only.

Files: `GBoard.png`; `G1` `G2` `G3` × `-iPad13.png` (1376 × 1032 pt, @2x), `-AppleTV.png` (first row in focus), `-AppleTV-pillfocus.png`
(a pill in focus). Generators: `gen_g.py`, `board_g.py` (+ `../common.py`, `../board.py`, `../shoot.js`). Rebuild as Board E.

## Today (from the 1.20.0 Swift code)
| | iPad | Apple TV |
|---|---|---|
| Toggle (`PigChoiceMetrics`) | words 19, half padding 19 × 10, track inset 4 → about 51 high | words 24, 24 × 12, inset 4 → about 61 high |
| Filter pill (`SportUpcomingMetrics`) | words 14 (600), 32 high, inset 12, raised capsule | words 23 (600), 52 high, **no fill at rest** (bare Menu label) |

## The rule shared by all three options
- **One height, one type size:** the toggle's track (outer edge) and each pill are the same height; all words the same size. The chosen
  half is 8 less high than the track (inset 4), words semibold; pills semibold with the small chevron.
- **Toggle look unchanged** (#405): track white 8 % with a 1-pt white 16 % edge, chosen half #F5F1F4 with dark words, never rose.
- **Apple TV pills at rest (S5):** translucent white 10 % capsule, white words. In focus: rose fill, dark words, ring 3 with a 4 offset, lift
  1.05. Only focus draws a ring. iPad pills: the raised capsule as today.
- Text only, no capitals. Gaps between controls 8 (iPad) / 14 (Apple TV). Controls stay on the title's line.
- **The record ring has its own fixed column** at the row's right end (22 / 36 wide), so a row that will record never moves the competition.
- Frame and rows are today's: iPad 1240 × 900, padding 28, title 30, range 14, rows 60 high (date and start 15, title 17, detail 13, badge 28);
  Apple TV 1680 × 900, padding 40, title 46, range 26, rows 86 (text 23, title 26, badge 44). No logo → the competition's logo (Formula 1 row).

## The options (control height · words · side padding, points)
| | iPad 13 | Apple TV | Measured on iPad (header is 1184 wide) |
|---|---|---|---|
| **G1** Pills grow to the toggle | 50 · 19 · 19 | 60 · 24 · 24 | toggle 265, "All sports" pill 145 |
| **G2** Toggle shrinks to the pills | 32 · 14 · 12 | 52 · 23 · 22 | toggle 191, pill 103 |
| **G3** Both meet in the middle | 40 · 17 · 16 | 56 · 24 · 23 | toggle 234, pill 128 |

- **G1 cost:** the header becomes the heaviest thing on the iPad pop-up (19-pt words over 15-pt rows), and a long chosen value
  ("Premier League", "Arizona Cardinals") pushes the controls under the title soonest. Only the pills change.
- **G2 cost:** 32 pt is under the 44-pt touch size (needs a larger invisible tap area) and 14-pt words are the small text Mark keeps flagging.
  Only the toggle changes.
- **G3 cost:** both components change, so both are re-tested. On Apple TV the three options differ by 4 pt steps; the visible change there is
  the fill at rest, which all three share.

## Pick: G3. Closest to today / brand: G1
17 pt is the row title's size, so the controls read as part of the list; 40 high is a comfortable target with the usual hit slop, and the
header keeps room for long chosen names. G1 keeps the toggle Mark designed (#405) untouched, so it is the nearest to the approved brand.

## Seen on the renders
- `shoot.js`: no header overflow in the nine renders; measured toggle and pill heights equal in each (50 / 32 / 40; 60 / 52 / 56).
- Apple TV: the pills are now as legible at rest as the toggle's unchosen half; the rose pill in focus is unmistakable beside the white chosen half.
- Followed rows keep today's faint rose fill with the star; Tottenham keeps its disc on the plain row; no other badge has one.
- Apple TV: the ninth row is cut by the pop-up's bottom edge (the scroll cue, as today).

## Open points
1. All live games uses the same pill (`SportListFilterPill`): the chosen size applies there too (Board F is drawn with L2b's 46 / 39).
2. Not drawn: a chosen long value, the open menu, iPad 11, the wrapped header (`ViewThatFits` fallbacks keep working at any of the sizes).
3. Claude's pick: `CL` in an option's `tags` in `board_g.py`.
