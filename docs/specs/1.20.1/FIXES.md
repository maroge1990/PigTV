# 1.20.1 fixes build: Mark's findings on TestFlight 1.20.0 (430) and 1.19.0 (429), iPad + Apple TV, 20 Dec 2026

Code read (read-only): PigTV-Swift main 5bfa35b (= 1.20.0, tf/729), PigTV server main 2cd5e51 (3.14.0). Mark froze this list as the
scope of **app 1.20.1** (20 Dec 02:24Z). Design boards in `mocks/E`, `mocks/F`, `mocks/G` (Fable drew; Claude reviewed). Decisions in
`DECISIONS-1.20.1.md` once Mark has answered. Mark's observations are mostly on iPad; check each on Apple TV too unless marked.

| # | Finding | Kind | Issue |
|---|---|---|---|
| 1 | Settings › Sport (iPad): can't scroll when the finger starts on a sport tile | bug | #447 |
| 2 | Settings › Sport (iPad landscape): page doesn't use the screen's width | bug | #447 |
| 3 | No team logo (F1 driver/race): show the sport's/competition's logo | bug | #448 |
| 4 | Scores section moves to the bottom, below My sports and My favourites | change | #447 |
| 5 | Settings › TV Guide (iPad): a black box appears on a category being moved | bug | #449 |
| 6 | Recording (Catch up) cards don't use team colours | bug | #448 |
| 7 | Arizona Cardinals rule says "No upcoming games" with a game within 12 h | bug | #450 |
| 8 | Logo sizing consistent on all cards; upcoming time/date to the top right | DESIGN (Board E) | #448 |
| 9 | Logo contrast check too aggressive: nearly every team has a backing disc | bug | #448 |
| 10 | No line art on recording (Catch up) cards | bug | #448 |
| 11 | Recording cards: top left shows the match-up; should show the sport | bug | #448 |
| 12 | Coming up: a booked row's record ring pushes the competition name left | bug | #451 |
| 13 | Record (and Live) closes the Coming up / Live now pop-up; should open on top | bug | #452 |
| 14 | Following/All events toggle much larger than the filter pills | DESIGN (Board G) | #451 |
| 15 | Dark → light: Live now and Coming up stay dark until the next refresh | bug | #453 |
| 16 | Grey top bar under pop-ups (iPad) still there | bug | #402 |
| 17 | Apple TV: Coming up filter pills (All sports/leagues/teams) unreadable | bug | #451 |
| 18 | Sport home cards: one card family, sport top left, time/start/length top right, bar only | DESIGN (Board E) | #448 |
| 19 | iPad Live now pop-up: names hard to read, lots of unused space; Apple TV is the model | DESIGN (Board F) | #454 |

## 1. Can't scroll Settings › Sport when the press starts on a sport tile (iPad)
- Cause: each touch tile (`SettingsSportHomeView.sportTile`, `#else` branch) carries `.gesture(liftDrag)` =
  `LongPressGesture(0.5 s).sequenced(before: DragGesture(minimumDistance: 0))` plus `.onTapGesture`, inside the page's `Form`.
  On iOS 18+ a non-simultaneous SwiftUI gesture whose sequence ends in a zero-distance drag claims the touch from the Form's pan,
  so a swipe that begins on a tile (most of the page is tiles) never scrolls.
- Fix: the drag only exists once a tile is lifted. Hold = `onLongPressGesture(minimumDuration:)` (lifts); the move is a
  `DragGesture` attached only to the lifted tile (`.gesture(reorder != nil ? drag : nil)` style, or `simultaneousGesture` with
  `minimumDistance > 0` and the scroll disabled only while lifted). Test: iPad UI test, swipe up starting on a tile moves
  "My favourites" up; hold-then-drag still reorders (existing #438 tests).

## 2. Settings › Sport doesn't use the landscape width (iPad)
- Cause: every iPad Settings page is capped at `SettingsMetrics.pageWidth = 680` (`SettingsView.swift`, `SettingsPageBody`
  and the step view). On a 13" landscape the detail column is ~1060 pt, so a third is empty.
- Fix: Settings › Sport (tiles and favourites grids) fills the detail column (cap ~1040, side padding as today); tiles stay 4 per row
  (wider), My favourites 3 → 4 per row when the width allows. Text-row pages (toggles) keep 680. T3: 13"/11" landscape shots.

## 3. No team logo: use the sport's logo (e.g. F1)
- Cause: My favourites (`favouriteCard`) draws nothing when `favourite.logo` is nil (a driver, a player); Sport cards' `SportBadge`
  falls back to a monogram disc.
- Fix: one fallback chain everywhere a team/person badge is drawn: team logo → the competition's logo (F1, UFC, a tour, from the
  catalogue's `cachedCompetitionLogo` for the follow's league) → our sport line-art icon (14-sport set) → never initials on Sport home
  cards. Board E draws it (F1 logo; golf line art).

## 4. Scores to the bottom
- Change: Settings › Sport order becomes My sports, My favourites, Scores (TV `content` VStack and iPad `Section`s). Focus arrival
  stays on the first tile. Update the UI tests that assume Scores first.

## 5. TV Guide category move: black box on the row (iPad)
- Cause: the ≡ handle's `UIDragInteraction` (`GuidePadViews.swift`, `CategoryDragController`) gives no
  `previewForLifting`, so UIKit lifts a snapshot of the handle view itself: a clear 44 × 52 view, drawn on the default
  (dark) drag platter = the black box.
- Fix: `dragInteraction(_:previewForLifting:session:)` returns a `UITargetedDragPreview` of the whole row with
  `UIDragPreviewParameters` (`backgroundColor = .clear`, `visiblePath` = the row's rounded rect), and the row shows the app's lift
  (rose ring, shadow, 1.03, as `SportReorderLift`) while dragged. T3: mid-drag screenshot on iPad.

## 6, 10, 11. Recording (Catch up) cards: no team colours, no line art, match-up top left
- Cause: `SportHomeCatchUpCard` draws `SportHomeCardSurface(league:)` with the default `.league` fill (only `SportHomeGameCard`
  got #421's `.sides`). And `SportHomeRules.catchUpCard` takes league, competition and stage from the front page's game only: once the
  game has left the front (anything not in the near window), `league` is nil (so no line art, no league tint) and the top left falls back
  to `recording.title` (the match-up). The recording rows (C-M `teams`) carry each side's name and logo only: no league, no colours.
- Fix (server, additive, CLIENT-CONTRACT): recordings rows gain `league` (and `sport`) for a row with a `gameId`, and each `teams[]`
  side gains `color`/`alternateColor`, saved in `sport_game_teams` with the badges so they outlive the catalogue. Client: Catch up
  cards use `.sides` (T4) when both colours are known, line art from the league, and the top left from the league/sport, never the
  title. Older servers: unchanged look. Tests: server recordings route test; `SportHomeRulesTests.catchUpCard` without a front game.

## 7. Arizona Cardinals: "No upcoming games" with a game inside 12 hours
- Where: Recordings › Recurring, the team rule's Next column (`ScheduledRules.nextWords`): it shows the rule's soonest booking, and
  "No upcoming games" when the rule has none.
- Likely cause (not confirmed; needs a read-only production check): a team rule books a game only once the guide has a matched airing
  for it (`recordingRules.teamCandidates`: "a game without a matched airing yet is left for a later evaluation"). With the NFL game not
  matched to a listing (no listing yet, a title the classifier misses, or a channel outside the guide), there is no booking, so the row
  says "No upcoming games" although the team schedule (#437) knows the game. Also possible: the rule is dormant (its maker no longer
  follows NFL) or its chosen ESPN id doesn't match the catalogue's side.
- Fix: (a) the build's first step is a read-only check on production (the Cardinals rule row, `dormant`, the game in the catalogue,
  the guide's listings for it) to name the real cause, and fix that; (b) the Next column shows the team's next scheduled game from the
  team schedule when nothing is booked yet: its date/time without the rose ring (ring = booked), so "not booked yet" is a visual cue,
  not words. Test: `ScheduledRulesTests` (no booking + known next game).

## 8, 18. DESIGN: one Sport home card family (Board E)
- Mark: iPad 13" Live now is "good"; badges, names and sport consistent on every card of a device; top left = sport, top right = live
  time / start / recording length; recording keeps the pink bar, no text above/below; upcoming date/time moves top right.
- Board `mocks/E/EBoard.png`: E1 today's Live now card for all three (closest to today), E2 bigger rows + bar on the card's foot
  (Fable + Claude), E3 header strip. Decision card posted 20 Dec. Unwatched = empty bar (the word goes).

## 9. Logo contrast backing too aggressive
- Cause: `PigLogoContrast.backing` compares the AVERAGE colour of all the crest's opaque pixels with the card at WCAG 3:1. A crest of
  two or more colours averages to a mid tone, and the T4 team tints are mid-dark, so nearly every crest lands under 3:1 although its
  outline or white parts stand out clearly.
- Fix: judge the crest's best-contrast part: back it only when less than ~25 % of its opaque pixels reach 2:1 against the card (one
  pass over the same 24 × 24 sample). Tune on the real set (Arsenal, Man United, Cardinals, Collingwood, Swansea, Tottenham, Spurs):
  only genuinely vanishing crests (Swansea black on near-black, Tottenham navy) keep a disc. Pure test with those samples.

## 12. Coming up: booked row's record ring pushes the competition left
- Cause: `SportScheduleRowView` puts the mark in `Group { if let mark { PigRecordingMark } }.frame(width: M.markWidth)`. A `Group`
  passes its modifiers to its children; with no mark it has none, so the frame (22 pt iPad / 36 pt TV) and its HStack spacing vanish.
  Unbooked rows are wider on the right, booked rows keep the slot, so their competition sits ~38 pt (iPad) / ~60 pt (TV) further left.
- Fix: a slot that always exists (`ZStack { Color.clear; if let mark { … } }.frame(width:)`). Test: a layout test (or UI probe) that the
  competition's x is equal on a booked and an unbooked row. Board G shows the fixed column.

## 13. Record opens on top of the Coming up / Live now pop-up
- Cause: by design since 1.11.1: the iPad pop-up host has one slot ("A second pop-up closes the first, then opens (never stacked)",
  `PigPopUpHost.swift`), and #429 reopens the list after; on the Apple TV the list's cover is replaced the same way.
- Fix: one level of stacking for the list pop-ups (All live games, Coming up): Record, Choose quality and the game card open OVER the
  list, which stays under the S16 backdrop; closing returns focus to the row (TV) / the list unchanged (iPad). iPad: the host keeps a
  parent entry under the top one; TV: the list's cover presents Record as its own cover. Watch/Play still closes the list (the player
  replaces everything). UI tests: Record from a Coming up row then Cancel leaves Coming up open on the same row (TV + iPad).

## 14, 17. DESIGN: toggle vs filter size (Board G) + Apple TV filters unreadable
- Cause 14: `PigTwoWayChoice` (`PigChoiceMetrics`: iPad 19 pt words, 10 pt vertical + 4 pt track ≈ 51 pt; TV 24 pt ≈ 61 pt) vs
  `SportListFilterPill` (iPad 14-15 pt, 32 pt high; TV 23 pt, 52 pt).
- Cause 17: on tvOS the pill has no style (`#if !os(tvOS)` skips its colours and capsule), so it is the bare system `Menu` label:
  dim grey words on nothing at rest.
- Fix: one control height and type size for the toggle and pills (Board G: G1 pills grow / G2 toggle shrinks / G3 meet in the middle,
  Fable + Claude = G3: iPad 40 high, 17 pt; TV 56 high, 24 pt); TV pills get the S5 look (translucent white at rest, rose + ring when
  focused). Same pill on All live games.

## 15. Dark → light: Live now and Coming up stay dark until a refresh
- Part by design: since #421 a two-sided (team-tinted) card is always drawn dark with white words (`SportHomeGameCard` forces
  `.dark` on tinted cards), in light mode too, as the banners' team tops are. That part won't change without a decision.
- The "until a refresh" part: not found by reading. Suspects: the iPad pop-up host keeps the site's `EnvironmentValues` in
  `PigPopUpEntry.environment` (stale colour scheme until the site draws again), and the Apple TV cover's backdrop is a capture of the
  page taken before the change. Fix: repro on the simulator first (switch appearance with Sport home and the pop-ups open), then
  take the scheme from the host's live environment / recapture on a trait change. UI test with `simctl ui appearance` is unsupported
  here: drive it through the app's own Appearance setting (as `PigTVApp` does for tests).

## 16. Grey top bar under pop-ups (iPad), #402: why the simulator didn't show it
- What you see now is the known unfixed state, not a new miss: 1.19.0 took out 1.18.1's stand-in picture (it drew a squared block and
  a black strip on your iPad), and the real fix was held out of 1.20.0 because it needs a real-iPad check. So today the UIKit floating
  tab bar stays sharp and the 15 % scrim just greys it. The simulator shows that grey bar too.
- Why the simulator passed 1.18.1's fix: the iPadOS 26+ floating tab bar is Liquid Glass, drawn by the GPU compositor (backdrop/glass
  layers). `drawHierarchy`/snapshot APIs can't capture those layers on a device, they come out black or empty; the simulator renders
  them through a software path where the capture looks right. And the UI tests checked structure (bar hidden, picture present) and
  simulator pixels, never a device frame. Any fix that photographs the bar will pass the simulator and can fail on the iPad.
- Fix (no photograph): while a hosted pop-up is up, hide the real tab bar with the system's own animation
  (`UITabBarController.setTabBarHidden(true, animated:)`, iPadOS 18+) and show it again as the pop-up closes, so only the blurred page
  is under the pop-up; unchanged under Reduce Transparency. Acceptance: a TestFlight device check by Mark (the simulator can't prove it),
  plus a UI test that the bar is hidden while a pop-up is up and back after.

## 19. DESIGN: iPad All live games pop-up (Board F)
- Mark: on iPad you can barely read team names and there's unused space; the Apple TV pop-up is the model.
- Cause: L2b (1.20.0) kept three columns of the compact card (46 · 25 · 36) in a 1240 × 900 pop-up.
- Board `mocks/F/FBoard.png`: F1 three across, home card (closest to today), F2 two across at Apple TV proportions (58 · 33 · 48, pop-up
  grows to 1328 × 984; Fable + Claude), F3 one game per row (scoreboard). Asked after Board E. Board F's baseline is the L2b mock, not a
  device screenshot: the build measures the real pop-up first.
