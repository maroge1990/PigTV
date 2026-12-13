# SPEC 1.8.0: iPad parity, part 1 (app-wide standards, Sport home, sport pages)

Design agreed with Mark on 14 Dec 2026 in the iPad parity thread. The boards and generators are in `round1/` here, and every
answer is recorded in `round1/README.md`. The audit that found the gaps is `docs/PARITY.md`, under "iPad audit" (PigTV-Swift
main 2a4807b); the bugs are in #387. Check every file name below against main when the build starts: 1.7.0 lands first.

Scope: iPad only (`userInterfaceIdiom == .pad`), in both orientations, on the 13-inch (1376×1032 pt) and the 11-inch
(1180×820 pt). The Apple TV and the iPhone must not change: test that they don't. The Guide (1.9.0), players (1.10.0) and
Recordings, Search and Settings (1.11.0) are later builds, but the standards in part A apply to them when they come.

## A. App-wide iPad standards (every iPad screen, now and later)

- **A1 One screen.** No part of a page sits below or beside the screen: nothing scrolls to reach a part. Spare height goes
  first to more content, then parts grow up to their cap, then the gaps even out. Empty space is fine when there is little
  content (Mark, 9:51 am).
- **A2 Pop-ups, not pages.** What opened a new page (programme, channel, schedule, sport event, Choose a channel, Jump to,
  recording page, Scheduled) opens a **centred card** over the dimmed page. Cards come in three widths, hug their content,
  never stack (a second card replaces the first), split into columns before they would scroll, and close on a tap outside.
  The iPad Record card already does this: it is the model. In 1.8.0 only the Sport ones move (sport event, Choose a channel).
- **A3 Apple TV structure.** No header row. The pig sits top-left on the tab line (x = page margin, y 28, 36 pt). Five tabs:
  Sport, TV Guide, Recordings, **Search**, Settings. Tab bar at y 24, 44 pt high, centred.
- **A4 Touch translations.** Tap = the TV's Select. Anything the TV shows only on focus is always shown on iPad (game tiles
  are always open). Touch and hold = the TV's long press.
- **A5 Pages reached from a tab** show **"‹ Sport"** (rose, 14 pt semibold) on its own line above the title, as the iPad does
  today (`SportPageView.swift`, B2). Mark picked A on 14 Dec 10:02 am. Tapping Sport in the tab bar and swiping from the left
  edge also go back.
- **A6 Metrics.** Page margin 24 pt (13-inch) and 20 pt (11-inch). Grid gaps 8 pt. 16 pt above a section label, 8 pt below it.
  Type is at least 12 pt. Touch targets are at least 44 pt (the visible pill may be 36 pt). The visual standards S1–S15 and
  N1–N12 apply as on the TV: red only while live, recording marks rose top-right, follows pink tint + ★, no hint text, buttons
  in a group the same size and text only.

## B. Sport home (`SportFrontView` → one iPad page in both orientations)

Today: landscape draws `SportFrontTVPage`, and portrait draws `SportFrontPhonePage` widened. In 1.8.0 one iPad page
draws both orientations. Boards: `IP7SportHomeSpacing.png` (landscape), `IP9PortraitHome.png` (portrait), `IP8QuietDay.png`.

| Part | 13-inch L | 11-inch L | 13-inch P | 11-inch P |
|---|---|---|---|---|
| Banner (size never changes) | y 80, 220 high | y 80, 196 high | y 80, 220 high | y 80, 196 high |
| Live count label ("● 10 live", red) | 12 below the banner | same | same | same |
| Game tiles across | 4 | 4 | 3 | 3 |
| Tile height (hug, then grow to cap 108) | 90 | 95 | grows | grows |
| Games on a busy day (24) | 24 | 16 | 24 | 21 |
| Sport buttons (48 high, 6 across, foot) | H − 68 | H − 68 | H − 68 | H − 68 |

- **B1 Tiles are always open** (`SportFrontLiveRow.swift`: today `let open = focus == game.id`, so a tile never opens on
  touch). Content: both teams with disc, name and score (live) or W-L record (not live), venue · channel (the venue
  truncates first, the channel stays whole), then time or live status bottom-left and the competition badge bottom-right.
  Padding 8/12, discs 16, names 14. Followed teams get the pink tint and ★. Tap = Watch, and touch and hold = the card menu.
- **B2 Order:** live games first, then starting soon, as on the TV (rule 48).
- **B3 Rows:** as many rows as fit between the label and the link (A1). Tiles hug their content. If every game fits, tiles grow
  up to 108 pt, and the rest of the space stays empty (quiet day).
- **B4 "All N games ›"** is a rose 14 pt semibold link, right-aligned, between the grid and the sport buttons, shown only when
  some games don't fit. Tap opens the full list as a centred card (A2), split into columns before it would scroll.
- **B5 The banner** keeps the TV content (title 30 pt, or 26 pt on the 11-inch; sessions; last-result strip 56 high). It never
  slims on busy days (Mark, 9:34 am).
- **B6 Sport buttons:** six across, 48 pt, league colours. In portrait the subline drops "Next" so each fits on one line.

## C. Sport pages (`SportPageView` and the per-sport skeletons)

Board: `IP10FootballPage.png` (all four sizes). Mark approved the sport pages aligned to the Apple TV (14 Dec 10:11 am). Today the landscape table runs off the bottom (row 20 is cut), and
portrait already splits the table but the page runs long.

- **C1 Title block:** "‹ Sport" (A5), then the title (30 pt) with the league pills (36 pt, the current one tinted) on the
  same line.
- **C2 Week or round strip:** five equal cells, 48 pt, 12 below the title line. The current one is tinted, and a live week
  shows "● 1 live" in red.
- **C3 Games:** this week's games in two columns of five, 72 pt rows, with an 8 pt gap. Finished games grey out the loser.
  Live status is red, the recording mark is a rose ring top-right, and a followed team gets a tint + ★.
- **C4 Table, landscape:** the full table beside the games (400 pt wide on the 13-inch, 340 pt on the 11-inch, 24 pt gap). Row
  height is set so the table ends on the same line as the left column. All 20 rows always show, and nothing scrolls.
- **C5 Table, portrait:** below the games, in two columns of 10 (1–10 and 11–20), with no "Table" heading (the header row
  is enough).
- **C6 Spare height stays empty.** Nothing new is added to fill it, following the quiet-day rule (A1). Cricket keeps its agreed "Also today"
  (other matches of the same sport today, round 50), as on the TV.
- **C7 Other sports** keep their own skeleton (F1, cricket, golf, tennis, combat, AFL, NFL) but follow C1, C2 and A1.
  Their tables or standings split into columns before they would scroll (fixes the cut tables in #387).
- **C8 "All N games ›" on sport pages** (for example Cricket's "All 6 games today ›", which is a tile slot today) uses the
  Sport home link style (B4): a rose 14 pt semibold link, right-aligned below the section it belongs to, never a tile or row
  slot. Tap opens the full list as a centred card (A2). Mark, 14 Dec 10:11 am.
- **C9 The sport event page** becomes a centred card (A2).

## D. Bugs to fix in this build

- #387: the Recordings hero buttons collapse on the 11-inch in portrait. This is fixed with the A6 metrics, even though
  Recordings is in 1.11.0, because it is a bug. Sport tables are cut off, which C4, C5 and C7 fix.

## E. Tests (T1–T3, per docs/TESTING.md)

- Unit: the iPad layout maths (tile count, tile height, whether the link shows, table row height) for all four sizes, a busy
  day (24) and a quiet day (7). Each test must fail on the old code.
- UI: iPad simulator screenshots of Sport home and each sport page at all four sizes, against the fake provider (reuse
  `IPadParityShotsUITests.swift` from this folder, which has not been committed). The checks: no scroll view on the page,
  the last table row is on screen, and the link appears only when games are hidden.
- Apple TV and iPhone UI suites unchanged and green.
- Update `docs/PARITY.md` (the iPad column for every element touched) and `docs/DESIGN.md` (the A1–A6 standards) in the
  same commits.
