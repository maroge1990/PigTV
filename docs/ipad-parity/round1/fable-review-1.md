# Fable review: iPad parity, round 1 (14 Dec 2026)

Inputs: docs/PARITY.md, docs/DESIGN.md, the iPad contact sheets (ipad-parity/sheets/) and the agreed TV boards.

## Picks
- **Q1 Structure: the TV's build 2 structure, drawn for touch.** No header row, the pig top-left on the tab-bar line,
  and Search as the fifth tab (the system TabView search role). Closest to the brand: the header row (what ships
  today); build 2 is closest to the TV boards. Risks: the corner pig must clear the status bar and the tab bar on 11"
  portrait; sport pages need a 44 pt Back control.
- **Q2 Game tiles on touch: tiles always open.** The agreed open tile is the resting tile on iPad landscape, in a grid
  (about 3 per row, 2 rows on 13", 1 row on 11", last cell "All N games"). Tap plays; touch-and-hold opens the menu.
  Long-press-to-open was rejected because hold is already the card menu and invisible. Closest to the brand: always open.
- **Q3 Pop-ups: one centred card in three widths** (small about 360, medium about 560, large about 720-900 pt) over
  the dimmed page. Rules: never stack cards (a card that leads on swaps its content); never taller than the screen
  minus 44 pt; split before scrolling (tables in two columns, day chips for a schedule), then scroll inside the card;
  height hugs the content; tap outside closes, and cards that commit something keep Cancel. Closest to the brand: the
  centred card.
- **Q4 One screen: lay out from a height budget.** Spend spare height on more content first, then growth up to a cap,
  then even gaps (S8). When short, shrink and fold (tables to two columns or a slice around the followed team).
  Closest to the brand: S8 even gaps only.

## Gaps the ledger misses (from the shots)
1. Red used for things that aren't live (Delete, Sign out, "Failed", the red-dot "Recording" badge).
2. A ring at rest (the selected tab pill outline, borders on light tiles).
3. More hint text: "Choose a programme", Labs descriptions, "Recommended", "No programme information — watch live",
   the server address, Jump to's long date line.
4. More icons in button groups: the Guide toolbar, Show guide, Try again, alarm buttons, cricket's mixed link row.
5. Two different Back controls ("‹ Sport" text link and Scheduled's round chevron).
6. The recording page has no visible way to close.
7. "Mon, 14 Dec" against the house date "Mon 14 Dec".
8. Table columns truncate on 13" too.
9. Portrait banner: full-width rose Watch bar, empty dark last-five boxes, page dots.
10. The Watch button floats top-right on UFC, Golf and Tennis but sits inline on Cricket.
11. The NFL "NFC" heading over an "AFC ›" row reads as navigation.
12. Capture gaps: settings-sport showed Account; tab bars with one or three tabs in some fixtures.
