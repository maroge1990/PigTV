# SPEC 1.12.0: Apple TV build (fixes + back-ports), decided 15 Dec 2026 (all questions answered 08:39Z)

Design agreed with Mark on 15 Dec 2026 (thread "Mock the Apple TV 1.12.0 build"). Boards in this folder: B0Decided.png
(decided items drawn for the TV), Q1Cards, Q2Recordings (withdrawn), Q3Lists, Q4JumpTo; Fable review fable-review-1.md.
Base code: PigTV-Swift main f788417 (1.11.0); 1.11.1 (iPad) ships first, so check names against main when the build starts.
Next after it: 1.12.1 = iPad record pop-up + Mark's 1.11.0 findings (testflight-171/FIXES.md). Design only: no Mac until the
coordinator's go.

## Scope
1. Fixes 1-6 in testflight-171/FIXES.md (Apple TV list): S16 backdrop on every pop-up; Recordings pills keep one width;
   cancel then Record inside the Undo window ends scheduled; Recordings tab returns to its home page; Sport tiles say "Half"
   at a break; Guide category chips must not pop in after the splash (confirm on a simulator first).
2. Record pop-up: games have no plan pills now (item 12); a show's three choices stay one row, never cut.
3. Pop-up motion: fade and grow (POPUP-MOTION-SPEC.md B) on every TV pop-up; Reduce Motion = plain fade.
4. Tuning card (T17): tuning-screen/SPEC.md option A, sport and non-sport contents. **No Close player button on the TV**
   (Mark 05:49Z): Menu/Back closes the player. iPad keeps a Close control (shared view, touch has no Menu).
5. Live sport player (T5, T6, T10-T12; Q9 C, Mark 09:22Z, board fable-round/Q9PlayerButtons.png): Favourite leaves the
   live sport info card; progress row = start time, bar, "● Live <clock>" at the right, no "Next". **Info card buttons:
   Pause · Record · Quality · Audio & subtitles · Last channel** (5 round buttons; team names keep 340 pt). The Quality
   disc shows the feed playing ("HD", "4K"); Select opens the Quality list rising above the button (tint = open), rows
   quality first ("4K · 50 fps", "HD 1080", "Quality unknown") with the channel name under, no channel numbers, ✓ on the
   playing feed, sub lines ≥ 23 pt on a darker row fill. **Up opens Live games only**: three game rows bottom-left, no
   pill row; the game being watched is not in the list (live-switcher-rows L-spec; the Q9 board drew it with a ✓). Nothing is reached two ways. (iPad keeps its Live games + Quality buttons.)
6. F1 page (T1): the weekend name leads the session strip's row in a fixed-width column (Fable: cells line up).
7. Split tables (T9): no "Table" heading.
8. **Programme card and channel card (T2, T3) = Q1 B**: the 1120 Record pop-up family. Programme card: art 384x216 left,
   channel · series line, title (46 heavy), live status; story under (max 3 lines, ~960 wide); Watch live · Record · Channel,
   one width, text only, centred; "Next on <channel>" 23 grey. Channel card: fixed height (~900), header logo + name +
   Watch live · Favourite (one width); tinted on-now block with progress; Later today rows (64 high, times in a fixed
   column, rose mark top-right) scrolling inside, day headings for the next days. Channel on the programme card swaps the
   card (never stack). Menu closes and returns focus to what opened it.
9. **Full sport lists (T8, part of T4) = Q3 A with Mark's change**: "All N" stays the TV's **full-size block tile / row
   slot** (NOT the iPad's rose text link; Apple TV keeps its full-block button standard). Selecting it opens the list as a
   centred card in columns: 1-2 columns at 1120, 3 columns at 1680; 116 pt Sport game rows, filled across the rows (live
   first); scrolls inside only past 3 x 5; arrival focus on the first live game, else the next to start; rose league kicker
   above the title. Lists over ~45 rows (golf field, squad) stay pages (Fable).
10. **Sport event details: REMOVED (Mark 07:07Z).** `SportEventDetails` / `SportPage.details` is opened by nothing in the app
    (only the UI-test screen "sport-event"); delete the page, its presentation case and that test screen, TV and iPad.
11. **TV Guide (T4) = Q4, narrowed by Mark (05:58Z): "just remove the jump to button, keep the remainder of tv-guide
    exactly as it is".** Only the Jump to… button goes (and the page's jump mode, `GuideRoute.search(jump: true)`). Now,
    Earlier, Later and Search stay, and the Guide's Search page stays a page, unchanged. No day buttons. 
12. **Quality, not channel (app-wide standard S17, Mark 06:08Z)** and the feed-choice round (boards fable-round/, drawn by
    Fable, reviewed by Claude): wherever a feed is chosen it reads quality first ("4K · 50 fps", "HD 1080", "HD 720", "SD",
    "Quality unknown") with the channel name under it, no channel numbers. Real channels that are not a choice keep the
    channel (Guide channel column, channel card, a recording's recorded-from line).
    - **Game record pop-up (Mark 06:04Z)**: no plan pills (no This game / Every <team> / Every <league>): header as it is,
      **Quality** row, Extra time, one Record button (focus opens on Record). Shows keep This programme / Every new
      episode / Every episode.
    - **Q6 = A (07:00Z)**: the Quality row (quality over channel, ›) opens the ✓ list inside the card, the same list as the
      player's; default = best feed airing; airing time only when it differs; a single feed shows its quality, no focus.
    - **Q7 = B (07:04Z)**: Select on a game plays the best feed at once (the tuning card); no "Choose a channel" pop-up on
      TV (`SportChannelCard` goes from the watch path). The player's Quality list is the only watch-side choice; a choice
      made there is kept for that game; if the best feed fails to start, step down to the next quietly.
    - **Q8 withdrawn**: the event page is removed (item 10).
    - **Q5 = A (06:58Z)**: "record every game of a followed team" lives only in Settings › Sport, made discreet beside the
      team name, Apple TV and iPad. **Q5b = C (Mark 08:39Z)**: the team row is the switch: disc + name, then the rose
      recording mark (filled = records every game, ring = not); Select (tap on iPad) toggles it; Unfollow moves to hold
      Select (touch and hold / swipe on iPad); no buttons on the row. **No ★ in Settings › Sport** (Mark: it's already the
      followed-teams list). Board fable-round/Q5bRecordMark.png.

## Out of 1.12.0 (Mark)
- **T7 Recordings home**: the TV Recordings page stays as it is (banner, Latest, Coming up) — Mark 05:54Z. Read as covering
  its pages too: the recording page and Scheduled stay pages (told Mark; he can correct).
- T11-T16 back-ports not in this scope beyond the player rows named above (T11, T12 ride with item 5).

## Tests (T1-T3)
Each item a failing-before test; T3 before/after simulator screenshots of: Guide top row, programme card, channel card,
sport full list card (1, 2 and 3 columns), event details card, record pop-up with 4 choices, tuning card (sport, non-sport),
live sport info card and Quality list, F1 strip, split table, Recordings pills.
