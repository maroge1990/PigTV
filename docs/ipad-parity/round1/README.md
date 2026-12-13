# iPad parity, design round 1 (14 Dec 2026)

Initial mocks for the first iPad build (1.8.0: app-wide standards, Sport home, sport pages) and the pop-up pattern
every later area uses. Mark's iPad rules: one screen (nothing below or beside), pop-ups in place of new pages,
landscape is not the TV (each size checked). Each board has three options labelled closest to the brand, the Fable
review's pick and Claude's pick. The questions go to Mark one at a time, in order.

| Board | Question | Brand | Fable | Claude |
|---|---|---|---|---|
| IP1Structure.png | What sits at the top of each tab (header row / TV structure / no header + Search button) | A | B | B |
| IP2Tiles.png | Game tiles with no focus (touch and hold / always open / tap opens a card) | B | B | B |
| IP3Popups.png | What replaces a new page (centred card / card beside the tap / side card) | A | A | A |
| IP4OneScreen.png | Using the whole screen at both sizes (even gaps / larger / more content first) | A | C | C |

Answers: Q1 = B, Apple TV structure (Mark, 14 Dec 8:49 am). Q2 = B, tiles always open (8:52 am). Q3 = A, centred card (9:00 am). Q4 = C, more content first, but far more games (9:03 am): IP5Density.png round 2 (A 4-across, B banner slims on busy days, C compact rows; brand A, Fable B, Claude B). Mark 9:34 am: A, banner size never changes, and "All N games" is a link at the bottom right between the games and the sports, not a tile (IP6SportHomeAgreed.png: tiles hug their content: 20 games on 13", 16 on 11"). Fable spacing review applied: IP7SportHomeSpacing.png (8 pt gaps, 24 games on 13", 16 on 11"; fable-review-2-spacing.md). Quiet day (IP8QuietDay.png): Mark 9:51 am keeps the rule as designed: tiles grow to their cap, empty space is fine with few games, no Tomorrow row. Portrait home IP9PortraitHome.png and Football page IP10FootballPage.png (all 4 sizes, Also today fills spare height); back-to-Sport question IP11BackOptions.png (A ‹ Sport link, B nothing, C Sport button on the title line; brand A, Fable C, Claude C). Mark 10:02 am: A, ‹ Sport link above the title; IP10 redrawn with it. 10:06 am: Also today on non-cricket pages was new (not agreed TV design); removed, spare height stays empty. 10:11 am Mark approved sport pages aligned to TV; any "All N games ›" on sport pages uses the home link style (spec C8). fable-review-3-portrait.md.

Files: `ilib.py` (mock parts), `gen1.py` (boards), `fable-review-1.md` (the review). Render with
`python3 gen1.py` then Playwright (`node shoot.js <html>…`, the sport-open-tile shooter).
