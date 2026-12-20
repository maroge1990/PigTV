# Board F: the iPad "All live games" pop-up, up to the Apple TV's readability. Fable's notes, 20 Dec 2026

Mark on TestFlight 1.20.0: "the Apple TV is closest to what good looks like: you can clearly see the whole team name and the score, and it
uses a sizeable amount of the screen. On iPad you can barely see the team name and there is a lot of unused space." Mocks only.

Files: `FBoard.png`; `F1` `F2` `F3` × `-iPad13.png` (1376 × 1032 pt) and `-iPad11.png` (1210 × 834 pt), @2x. Generators: `gen_f.py`, `board_f.py`
(+ `../common.py`, `../board.py`, `../shoot.js`). Backdrop: Board E's pick under a 6-pt blur and 15 % scrim. Sample: Board L's 15 games, first
game Arsenal v Man United. Rebuild as Board E (`gen_f.py`, `board_f.py`, `FBoard`).

## The rule shared by all three options
- **The pop-up grows** from L2b's 1240 × 900 (iPad 11: 1094 × 730) to the screen less 24 pt a side: 1328 × 984 (1162 × 786). Corner 32 / 28,
  padding 28 / 24, header as L2b (title 36 / 32, count 22 / 20, pills 46 / 39 high with 20 / 18 words; Board G may change the pills).
- **The card is Board E's** (top left the label, red dot + red status top right, badge, name, star, score, T4, line art, no discs but Tottenham).
- **Sizes are fixed numbers**, never derived from the card or the pop-up (L2b builder note 2). The list scrolls under the bottom edge; the cut
  row is the only scroll cue.
- Baseline, L2b as built in 1.20.0: iPad 13 badge · name · score 46 · 25 · 36, card 387 × 172; iPad 11 40 · 22 · 32, card 341 × 180.

## The options (points)
| | iPad 13 | iPad 11 |
|---|---|---|
| **F1** Three across, the home card | card 416 × 190, gap 12; 50 · 26 · 40; top line 17, overs 15; padding 13/18/12; 12 whole + 84 of the next row | card 364 × 186, gap 11; 42 · 23 · 33; top 15.5, overs 13.5; 12/16/11; 9 whole + 118 |
| **F2** Two across, the Apple TV's proportions | card 629 × 188, gap 14; 58 · 33 · 48; top 20, overs 19; padding 14/22/13; corner 20; 8 whole + 84 | card 551 × 196, gap 12; 58 · 31 · 46; top 18, overs 17; 13/20/12; corner 18; 6 whole + 85 |
| **F3** One game a row, sides facing | row 1272 × 84, gap 8; 52 · 30 · 40; side columns 210, score column 270; 9 whole + 64 | row 1114 × 76, gap 8; 44 · 26 · 32; columns 180 / 250; 8 whole + 37 |

- **F1 cost:** only 4 · 1 · 4 pt more than today. Three columns cannot take much more with "Australia 84.2 ov 287/5" in a row.
  It does make the pop-up card and the home card one metric set.
- **F2 cost:** 8 games at once instead of 12 (6 instead of 9 on iPad 11). Names are 33 pt against the Apple TV pop-up's 29.
- **F3 cost:** it is not the home card (a second layout to build and keep), which bends the "same family" brief; the line art is a sliver;
  the overs move into the red status; cricket scores ("142/4 168/6") touch the badges; the first side reads right to left.

## Pick: F2. Closest to today: F1
The complaint is the name and the score, and only fewer columns buy real size: F2 takes the name from 25 to 33 and the score from 36 to 48
with every name whole and room to spare ("Brisbane Roar", "Commanders"), still as the home card. F1 is the honest "same grid, bigger frame":
if the device still reads small after it, the cause is not the design (see open point 1).

## Seen on the renders
- `shoot.js`: nothing clipped, squeezed or missing in the six renders. F2's first cut of iPad 13 had 62-pt badges touching the top line: now 58.
- Without discs, Cowboys' star and the NBA Spurs' spur stay readable on their tints; Tottenham keeps its disc.
- F2 iPad 13: the cut row shows the top line and half of the first badge; iPad 11 shows the first row of names almost whole.

## Open points for the builder
1. **Check the real frame first.** Mark saw "a lot of unused space" on a design whose mock fills 1240 × 900. If iPadOS presents the pop-up as a
   form sheet, it is smaller than any of these mocks and every option will again draw small. Measure the pop-up on a device screenshot
   (I had none; the baseline here is the L2b mock and `L2b-sizes.json`).
2. Fewer than five games: keep the card height, let the pop-up get shorter (L2b open point 4). Not drawn.
3. Apple TV pop-up unchanged (Mark: good). If F2 is built, the iPad and Apple TV differ in column count on purpose.
4. Single events live (Formula 1): Board E's event card at the same height. Not in the sample. Not drawn: portrait, open filter menu.
5. Claude's pick: `CL` in an option's `tags` in `board_f.py`.
