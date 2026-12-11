# Build 2: main pages without header rows (spec, 11 Dec 2026)

Mark's design build after TestFlight 510 (build 1). Apple TV first; iPad landscape uses the Apple TV Sport page, so it follows.
iPhone and web are unchanged unless an item says so. Ships as app version **1.1.0** (release rules in project memory: raise
x.y.z on the release commit, push the tf tag alone about 1 min after main, start Xcode Cloud through the App Store
Connect API if no run appears within 5 min, Mac testflight.sh last). Build on DESKTOP's local PigTV-Swift commits
(on e3389c8) that carry those rules. Follow AGENTS.md in both repos (failing-before tests, build numbers, `Refs #n`,
CLIENT-CONTRACT for anything the client sees, Mac gate, one thread on the Mac, Codex rule in project memory).

Boards (all in this folder): Q1Order.png, Q3Rows.png, Q4Scores.png (superseded), Q5Search.png; generators gen-q*.py + lib.py.
Motion boards (video + still + HTML with the exact timings in its script): motion/M1Nav, M2Banner, M3Tiles, M4Reorder.

## Mark's decisions

| # | Decision | Source |
|---|---|---|
| D1 | Sport home sections (rule 48 rewritten): sports with live games first, then the other qualifying sports (live or within 12 h) in his priority order; nothing live or soon goes to More sports with its next date; at most 4; never fill with an empty section. All platforms (server `sportFront` order + every client that renders sections). | Q1 = C, 11 Dec 10:10 am |
| D2 | No page header row on any Apple TV main page (Sport, TV Guide, Recordings, Settings, Search). Content starts at y 140 under the tab bar. No page title (the selected tab already names the page, N12). | Mark, 10:18 am |
| D3 | The pig moves to the top-left corner, in line with the tab bar. | same |
| D4 | The splash pig flies to the new corner pig. | same |
| D5 | Search is its own tab in the top nav: Sport · TV Guide · Recordings · Search · Settings. | same |
| D6 | Apple TV Sport home games: ONE taller row. Every live game first (any sport, most recent start first), a divider, then starting soon (next 12 h, by start). Tiles 170 high. Sport buttons 90 high below it. | Q3 = B, 10:24 am |
| D7 | The Scores control is removed from Sport home entirely. Scores on/off lives only in Settings › Sport › Scores (the scores being visible or not shows the state). No toggle-from-the-pill feature. Drops 504 items 17/18. | Mark, 7:06 pm |
| D8 | Search tab: system keyboard on top, filter pills (All · Teams · Games · Recordings · Channels, each with a count), then one ranked list of 84-high rows. | Q5 = C, 7:18 pm |
| D9 | Banner carousel moves like a Rolodex of solid cards: neighbours slide in whole, the focused card moves out whole; no part of a card moves at a different speed. | 504 item 16 |
| D10 | Apple TV Settings can reorder sports. | 504 item 35 |
| D11 | Tab switches: full-page push in the direction of the tab order (0.5 s); pig, tab bar and pink background stay still. | M1 = C, 7:51 pm |
| D12 | Banners: one strip of solid cards moved as a single piece (this is D9's form). | M2 = A, 8:15 pm |
| D13 | Game tiles on focus: lift in place (8 %, soft shadow), channel line fades in inside the tile; no resize, neighbours never move. | M3 = A, 8:16 pm |
| D14 | Sport reorder: hold Select, then Up/Down, Select drops, Menu cancels. | M4 = A, 8:18 pm |

## What to build

### 1. Page frame without a header (D2, D3, D4)
- One `PigCornerMark` view owned by the tab container (not by each page): pig 66 high, x 80, vertically centred on
  the system tab bar. Because it is outside the pages, it does not move during tab transitions (helps 504 item 34).
  It shows and hides with the tab bar (when focus moves down and tvOS hides the bar, the pig goes with it).
- Remove `PigPageHeader` from every Apple TV tab root (title, date, Search pill, Scores pill). Pushed pages (a sport's
  page) keep their own sport title line (N1 change already agreed).
- `SplashFlight.landing` reads the frame `PigCornerMark` reports (same anchor mechanism as today, #342), so the flight
  ends top-left at 66 high. Test: the landing rect equals the corner mark's frame on every tab root.
- Spare height goes to content (S8 even gaps). Nothing but a hint below y 1020 (N1); the sport buttons must clear the
  bottom safe margin (504 item 24).

### 2. Sport home on Apple TV (D6, D7, D1, D9)
Layout top to bottom: banner (from y 140, full width 80–1840) · one game row (label "● N live · then starting soon",
tiles 170) · sport buttons (90). See Q3Rows.png option B.
- Live tiles: teams, score (or hidden per Settings), red dot + clock + competition. Soon tiles: teams, time, competition.
  A 4-pt divider between the last live tile and the first soon tile. Nothing live: the row is "Starting soon" only.
  Nothing live or soon: the row is the N11 state card.
- Follow star sits beside the followed name, vertically centred on that line; times sit on the tile's bottom line
  inside the padding (504 item 14 carries over to the 170 tile).
- **Focus on a tile (D13, fixes 504 item 36):** drop the miniWidth -> miniOpenWidth widening and the `if open` side
  column. Focus = scale 1.08 + soft shadow (PigFocus lift; only focus draws a ring, S7); the channel line is always laid
  out in every tile and only its opacity changes, so the tile's layout size never changes. Pad the row so the lift of
  the first and last tile isn't clipped. Test: focusing a tile changes no tile's layout frame, and no subview's frame
  exceeds its tile.
- Remove the Scores pill and its view model wiring from Sport home (all platforms that show it); Settings keeps the
  switch. Remove the Search pill (Search is a tab).
- Sections below (if any are shown on TV) follow D1's order.
- **Banner carousel (D9/D12, M2 option A):** the banners are one horizontal strip of whole cards (card 1712 wide,
  pitch 1740) moved by a single offset with one spring (0.6 s, ease-out); every subview is fixed inside its card
  (no per-part matchedGeometry, no separate fades or offsets). Neighbours peek at the edges, dimmed with an opaque
  treatment (brightness/scrim, never opacity, so cards stay solid). The event tiles inside a card stay clipped to the
  card's right column (504 item 15). Test: mid-transition each card's contents keep the same offset as their card.
  iPad keeps swipe between banners (504 item 27).

### 2b. Tab switches (D11, M1 option C)
Only page content moves: the outgoing page slides fully off and the incoming page slides fully in, in the direction
of the tab order (right tab = from the right), 0.5 s, cubic-bezier(.3,.7,.2,1). The corner pig, the tab bar and the
pink background are outside the moving content and never move (fixes 504 item 34). Fast hops across several tabs
must be interruptible: retarget from the current position, never stack pushes or show several pages at once
(Fable's high on M1). Test: two tab changes within 0.2 s end with exactly one page on screen.

### 3. Search tab (D5, D8)
- A real tvOS tab (use `Tab(role: .search)` if the deployment target allows, else a normal tab labelled "Search").
  System search field and keyboard (`.searchable`), so dictation and the Remote app work.
- Under the keyboard: filter pills All · Teams · Games · Recordings · Channels with counts; All selected on arrival.
  Kinds with 0 results stay as pills with "· 0" and are not focusable.
- One ranked list, 84-high rows (N3): name (+ ★ for follows, tint for followed, S4) · grey detail (kind, time, league,
  channel) · action word right (Follow / Following, Watch, Record, Play). Select does the action; long press opens the
  existing row menu.
- Before typing: recent searches as 64-high rows (kept per device, like web C-Y).
- Same server search as web (D-66); no new endpoint expected. If one is added, CLIENT-CONTRACT + `APPLE_CLIENT_ROUTES`.
- Arrival focus: the search field (N4 exception: this page's content is the field).
- Web keeps its top-bar search; optional later: the same filter pills on the web results list.

### 4. TV Guide, Recordings, Settings without headers (D2)
- TV Guide: the category pills move up to y 140 as ONE line that scrolls left/right, no More menu (504 item 17 / A17
  if build 1 didn't finish it). Day strip and details panel follow directly below; the grid gains the freed height
  (more channel rows).
- Recordings: the hero starts at y 140; lists gain the freed height.
- Settings: the menu and the right-hand page start at y 140. Settings › Sport keeps the Scores section (Hide scores,
  Score delay) as the only scores control (D7).

### 5. Reorder sports in Apple TV Settings (D10/D14, M4 option A)
In Settings › Sport › Your sport (numbered rows): press and hold Select on a sport → the row lifts (rose ring, shadow,
scale 1.03). Up/Down moves it; the other rows slide (0.3 s) and renumber live. Select drops it and saves. Menu cancels
and restores the original order (it does not leave Settings). Releasing the hold is not the drop. A grey hint line
under the list: "Hold Select to move a sport · Menu cancels". Saved through the same sport-order API the iPhone uses
(no new endpoint). Test: hold, move, Menu restores the old order; hold, move, Select saves it.

## Out of scope / still open
- Whether Sport may use hidden PPV/event channels (504 item 11): not decided; don't change.
- Player: quick scrubbing in recordings, other-games transition: parked for the player redesign.
- iPhone and web layouts: unchanged except D1 (section order) and D7 (no Scores pill on Sport home, if they have one).

## Device steps for Mark (T5, after TestFlight)
1. Launch on Apple TV: the splash pig lands in the top-left corner, no header row on any tab.
2. Sport home: banner reaches the top; live games first in one row, then starting soon; no Scores or Search pill.
3. Move through banners: the cards slide as one solid strip; tab changes push whole pages.
4. Focus game tiles: they lift in place, nothing resizes or draws outside a tile.
5. Search tab: type "arsenal", switch filters, Follow / Record / Play from the list.
6. Guide: categories on one scrolling line; Recordings and Settings start right under the tab bar.
7. Settings › Sport: hold a sport, Move it, and see Sport home's order follow.
