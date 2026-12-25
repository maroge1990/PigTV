# PigTV parity ledger: Apple TV first, then the other devices

Every design element that the Apple TV builds (1.1.0 onwards) changed or decided, and where each other platform stands
on it. The order in which the platforms catch up is in [`../ROADMAP.md`](../ROADMAP.md) › Parity; the rules behind the
elements are in [`DESIGN.md`](DESIGN.md) and [`DECISIONS.md`](DECISIONS.md) (D-85).

**Status words:** shipped / partly / not started / N/A (decided as not applying) / not mocked (needs a design pass
first). "Spec'd" = decided but unbuilt. **Boards** name the mock-up files in the project's shared design folder (not in
this repo); the specs there (`*/SPEC.md`) are the detail behind each row.
**Basis:** the specs and each build's shipping notes, moved here from the project ledger on 13 Dec 2026. Statuses for
iPhone and web are not checked against code: each device's parity audit (ROADMAP › Parity, step 1) confirms them.
The iPad column was checked against PigTV-Swift main 2a4807b on 14 Dec (code, then 164 simulator screenshots; see the iPad audit below); the 14 Dec screenshots settled most "check on screen" cells.
**iPad note:** iPad landscape reuses the Apple TV Sport page in code, but it is a different screen size: every area still gets a design check at iPad sizes, landscape included (Mark, 14 Dec), and may take its own approach.

## Rules for build threads
A build that ships a design change updates this file in its own commit: flip the status cells, add any element it
touched that is not listed, and append to the deviations log (bottom) anything that differs from its spec.

---

## A. App-wide standards (sport-pages-review/app-standards.md, N-RULES-VERDICT.md)

| # | Element | Source / build | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|---|
| S1 | Live = red dot + red text, no "LIVE" badges anywhere | round 49 | spec'd (Sport build, 504/510 era) | to audit: Sport rows' red LIVE, banner live tiles | shipped: no LIVE badges in the shots (14 Dec) | web search `.search-badge-live`; web Sport already complies | sport-pages-review/round49/ |
| S2 | Off-screen peeks narrow (28 px), dimmed 45 % | round 49 | spec'd | follow-card peeks: not started | not started: the next Sport banner peeks full height at the right edge, undimmed (both orientations) | N/A (no peeks) | round49/ |
| S3 | Sport chips keep league colours; red = live only | round 49 | kept | kept | kept | kept | round49/ |
| S4 | Follow = pink fill/tint + ★ after the name, no outline | round 49 | spec'd | cards and rows: not started (rows partly) | partly: Sport cards, rows, sport pages and portrait cards have tint + ★ (shared); follow cards: check | DESIGN.md D-43/D-84 still say outline: not started | round49/ |
| S5 | tvOS buttons translucent white at rest, rose only focused (PigPrimaryButtonStyle) | round 49 | spec'd | N/A (touch keeps one rose button) | N/A | N/A | round49/ |
| S6 | Text on coloured banners solid white | round 49 | spec'd | to audit | shipped (Sport banners) | to audit | round49/ |
| S7 | Only focus draws a ring; state via fill, dots, stars | round 49 | spec'd | iPad "pink outline selection" becomes rose tint: not started | complies in code: rings only on keyboard/pointer focus, selection is the rose tint | check hover outlines | round49/ |
| S8 | Spare height becomes even section gaps | round 49 | spec'd | N/A | shipped 1.8.0 for Sport (A1: spare height goes to more rows, then taller tiles up to 108, then stays empty on a quiet day); other tabs with their builds | not started | round49/ |
| S9 | Favourite channels wear tint + ★ | round 54 | spec'd | not started | Guide rows shipped (shared tint + ★); other channel lists: check | not started | N-RULES-VERDICT.md |
| S10 | TV player pills rose when focused | round 54 | shipped 1.3.0 | N/A | N/A | N/A | player-review/round2/PFinal.png |
| S11 | Nav rows show the open item with rose tint; list choices use ✓ | round 54 | spec'd | not started | partly: Settings rows tint when chosen; ✓ in lists not checked | not started | N-RULES-VERDICT.md |
| S12 | Translucent fill 10 % white dark / 6 % black light (player rest fill is 18 % today) | round 54 | spec'd; 1.3.0 uses 18 % in buttons: confirm | not started | not started (check fills on screen) | not started | — |
| S13 | Web Guide copies the TV: rose now-pill, darker elapsed part | round 54 | N/A (is the source) | N/A | N/A | not started | N-RULES-VERDICT.md |
| S14 | Any list of games (incl. the player's) uses the Sport game row | round 54 | shipped 1.3.0 (player) | not started | shipped: the touch player's Live games panel uses the shared `PlayerGameRow` | not started | player-review/round2/PAgreed2.png |
| S15 | Unavailable channel = grey dot + words | round 54 | spec'd | not started | not started: no grey-dot unavailable state in the iOS code | not started | N-RULES-VERDICT.md |
| S16 | Pop-up backdrop: the page behind blurred 6 pt under a 15 % scrim, no frost (Reduce Transparency: a solid dim); the card fades and grows 94 → 100 % (Reduce Motion: a fade only); never stacked | testflight-171 FIXES 1, POPUP-MOTION-SPEC B | shipped 1.12.0: the system full-screen cover kept, drawing a capture of the page; the Guide's long-press menu too | not started (keeps its own backdrop) | shipped 1.11.1 (its overlay host) | built, unreleased (Dec 2026 web design): every dialog; a sheet on a phone | POPUP-MOTION-SPEC.md |
| S17 | **Quality, not channel**: wherever a feed is chosen (to watch or record), the choice is labelled Quality and each option reads quality first ("4K · 50 fps", "HD 1080", "HD 720", "SD", "Quality unknown") with the channel name under it, no channel numbers. Areas: player Quality list (T10-T12); record pop-up Quality row and its Quality page (`RecordPage` "Channel" row/page); the Watch chooser (was "Choose a channel", `SportChannelPicker`/channel-chooser); sport event details ("Channels" section and the card's third button = Quality); any game card meta line that names the stream. Places that name a real channel and choose nothing keep the channel (Guide channel column and channel card, a recording's recorded-from line). | Mark 15 Dec 2026 (06:08Z) | shipped 1.12.0 (apple-tv-1120/SPEC-1.12.0.md item 12): the player's Quality list, the record pop-up's Quality row and ✓ list, the Guide's Watch on card; no chooser or event details on the TV (Select plays the best feed, Q7 B) | partly: the Guide's Watch on card (shared, 1.12.0); the rest not started | iPad: the Guide's Watch on card (shared, 1.12.0); record pop-up in 1.12.1; chooser: not started; the event card was removed in 1.12.0 | built, unreleased (Dec 2026 web design): the record pop-up, the picker, the player | apple-tv-1120/QEQuality.png |
| R | Recording dots rose (ring/filled/half), not red | consistency rules | spec'd | not started | shipped: shared `PigRecordingMark`; check each screen | web Sport `.rmark` + DESIGN.md say red: not started | consistency-rules.md |
| St | Standing rule: visual cues over words, no hint text (12 Dec) | Mark 12 Dec | applies to all new screens; BUILD2 §5 hint line "Hold Select…" is superseded | apply when each screen is mocked | not started: hint lines on empty/error states (F1 unavailable, Can't reach, Search's "Type two letters…") | same | — |

## B. TV Guide, Recordings, Settings rules N1–N12 (tv-pages-review/TV-TABS-DECISIONS.md)
Tentative rules; the Sport build's verdicts in sport-build/N-RULES-VERDICT.md win (N1, N3, N6, N9, N11, N12 changed; none dropped).

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| F1 | Header: pig 66 + Sport-style header on tab roots. **Superseded in 1.1.0 by D2/D3: no header row, pig in the corner.** | superseded | unchanged | unchanged | unchanged | tv-pages-review/round53/ |
| F2 | Guide: display-only details panel above the grid (x 1270–1840) | 1.2.0 restyles (C8/C10) | N/A (not mocked) | not started (details panel is tvOS only) | not mocked | round53/R53F2* |
| F3 | Guide time: day strip chips (Now, Tonight, Tomorrow…), rec dots (REMOVED 1.4.2: labels only) | 1.2.0 (C8: one-line chips 206x62) | not mocked | not started (day strip is tvOS only) | built, unreleased (Dec 2026 web design): Now, Tonight, Tomorrow, the next weekday | GC7Symmetry.png |
| F4 | Recordings: 116 pt two-line rows, 2 columns, status column, rec mark top-right, "All N ›", banner hero | shipped 1.1.0 (hero at y 140) | not mocked | shipped 1.11.0, without the banner (a full-width Continue row instead; T7) | not mocked | round53/R53F4* |
| F5 | Settings: summary on focus, Select opens | shipped | N/A | N/A | N/A | round53/R53F5* |
| F6 | Record page: centred card, rose-tint chosen option, no Cancel on TV | shipped | N/A (Cancel stays on touch) | N/A | N/A | round53/R53F6* |
| N2 | Sentence case, no tracking, no capital labels | spec'd | to audit | not started: shots show ON NOW, UP NEXT, CONTINUE · YESTERDAY, RECORD · NRL, COMING UP · 1, SERVER | to audit | — |
| N7 | Red only while on air; future "live" flag = grey, no dot | spec'd | to audit | partly: programme tags shared (grey words before air); rest: check | to audit | — |
| N9 | State in status column, never a pill after a title | spec'd | to audit | not started: Scheduled rows carry "Failed" and "Series" pills after the title | to audit | — |
| N10 | One TV button size: 26 semibold, 56 high | spec'd | N/A | N/A | N/A | — |
| N11 | Empty/error states = hero-slot card (title, one line, one button) | spec'd | not started | not started: full-page placeholders with hint text | not started | AgreedStTV*.png |
| N3/N4/N5/N8/N12 | Row heights, arrival focus, no drawn Back, one route per action, nothing twice | TV-specific | N/A mostly; N8/N12 check on touch | not started: channel, programme and schedule pages run below the screen; Football table on 11" too (#387) | check | — |
| UHD/SD | Badges neutral (white 10 % fill), not solid rose | spec'd | not started | partly: outline chips (HD, 4K); the picker's best quality is a rose chip | not started | TV-TABS-DECISIONS.md |

## C. 1.1.0 (build 2 design, shipped on Apple TV) — sport-504/build2/BUILD2-SPEC.md

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| D1 | Sport home sections rule 48: live sports first, then qualifying (live or within 12 h) in priority order, rest in More with next date, max 4. **All platforms.** | shipped (server `sportFront` order) | server order: done by server; client check not started | free from the server: landscape is the TV page; portrait phone page keeps server order | server order: web check not started | Q1Order.png |
| D2 | No page header row on main pages; content at y 140 | shipped | N/A (unchanged) | shipped 1.8.0 for Sport only (A3, Mark: "Sport only now"): no header row, the pig on the tab line (x margin, y 28, 36 pt), content at y 80; the other tabs keep their headers until their builds | N/A | — |
| D3/D4 | Pig in the top-left corner (PigCornerMark); splash lands on it | shipped | N/A | not started: corner pig is tvOS only; decide with D2 | N/A | — |
| D5 | Search is its own tab (Sport · Guide · Recordings · Search · Settings) | shipped | iPhone has its own search: N/A | shipped 1.11.0: five tabs, Search is the 5th (pills with counts, one action per row) | a page of its own, from the round button in the top bar (built, unreleased, Dec 2026 web design) | Q5Search.png |
| D6 | Sport home games: one taller row, live first, divider, then starting soon; tiles 170 | shipped | not started | landscape shipped (shared row, rest tiles); portrait = phone page (3 games, live first) | N/A | Q3Rows.png |
| D7 | Scores control removed from Sport home; Settings › Sport › Scores only | shipped | remove the Scores pill if present: not started | shipped (no Scores chip) | remove if present: not started | Q4Scores.png (superseded) |
| D8 | Search tab: keyboard, filter pills with counts, ranked 84 rows, recents | shipped | N/A | not started (with D5) | built, unreleased (Dec 2026 web design): rows 70 high | Q5Search.png |
| D9/D12 | Banner carousel = one strip of solid cards moved as one piece | shipped | not started | partly: swipe with a full-height peek of the next card | N/A | motion/M2Banner.* |
| D10/D14 | Reorder sports on TV Settings: hold Select, Up/Down, Select drops, Menu cancels | shipped (hint line superseded by standing rule) | iPhone already has sport-order API: N/A | N/A: iOS Settings › Sport reorders with drag handles | N/A | motion/M4Reorder.* |
| D11 | Tab switches: full-page push, 0.5 s; pig/bar/background still | shipped | N/A | N/A | N/A | motion/M1Nav.* |
| D13 | Tile focus lift in place — **replaced by 1.4.0 D1 on Sport home** | superseded | N/A | N/A | N/A | motion/M3Tiles.* |
| Srch | Search tab filter pills (All/Teams/Games/Recordings/Channels) | shipped | not started | not started (with D5) | built, unreleased (Dec 2026 web design) | Q5Search.png |

## D. 1.2.0 Guide categories — guide-categories/SPEC.md (shipped on Apple TV, TestFlight 1.2.0 (411) from tf/535, server 1025-1028)

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| C1 | Hide = hide from my Guide (Search/Sport/favourites/recordings ignore it) | shipped | menu picker reads hidden set: not started | shipped (1.9.0 G3: the iPad leaves hidden categories out, as the TV) | not started | round1/GC1Remove.png |
| C2 | Per-account, synced to all devices (server table + `PUT /api/me/guide-categories`) | shipped (server + TV) | server serves it; client not started | not started (server ready) | same | GC2Whose.png |
| C3 | TV only shows/hides; adding stays web admin Sources | shipped | same | same | admin unchanged | GC3Add.png |
| C4 | Category button + list card replaces the pill line | shipped | keeps Menu picker (+ "Edit categories…" at bottom): not mocked | shipped (1.9.0 G3: category button in the band, 420-wide list card under it) | built, unreleased (Dec 2026 web design) | GC4Look.png |
| C5 | Settings › TV Guide › Categories page; "Edit categories…" jumps to it | shipped | not mocked | shipped (1.9.0 touch page; 1.11.0: two columns, a switch and ≡ per category, edited in place inside Settings) | built, unreleased (Dec 2026 web design): Settings › TV Guide | GC5Where.png |
| C6 | Full reorder (hold Select); All and Favourites stay first | shipped | not mocked (touch drag) | shipped (1.9.0: drag handles on the Settings page; All and Favourites stay first) | built, unreleased: ≡ handle, drag or arrow keys | GC6Order.png |
| C8 | Top band: two equal halves, rows 62 high, grid from 374 | shipped | N/A | 1.9.0 G1 instead: one 44-pt band (category + four day chips) at 80, times at 140, grid from 168 | N/A | round2/GC7Symmetry.png |
| C10 | Details panel = artwork + story (16:9 fill, 3:4 poster over blurred copy, logo tile fallback) | shipped | not mocked | shipped (1.9.0 G1: no panel; the programme card carries art and story) | web Guide not mocked | round2/GC9Content.png, GCArtExamples.png |
| C9 | No hint text on these screens | shipped | — | — | — | — |
| Fil | Stored guide filter falls back to All when its category is hidden | shipped | on every device | shipped (1.9.0) | same | — |
| Dup | "Sport" chip: one row after Favourites, members not listed twice | shipped | check | check (1.9.0 keeps the iOS chip rule; see the deviations log) | check | — |
| Agreed | Agreed screens | — | — | — | — | guide-categories/agreed/GCBoardAgreed.png |

## E. 1.3.0 Players — player-review/SPEC.md (shipped on Apple TV, TestFlight 1.3.0 (412) from tf/536, server 1029)

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| P-D1 | Switcher: short stack bottom-left, ring + lift cursor, one peek each side (scores on game peeks if Scores on) | shipped | not mocked | shipped 1.10.0 (iPad touch translation): Live games, Quality and Channels lists open above their card button (cap 8, scroll bar); no side panel | built 23 Dec 2026: Live games, Quality and Channels lists open above their card button | round1/PQ1bSwitch.png |
| P-D2 | Sport player: only "Live games" + "This game"; Live TV: channel stack; Recordings: none | shipped; 1.12.0 (Q9 C): Live games only, "This game" became the card's Quality list | not mocked | partly: Sport plays already have Live games and Other channels (#334, #348) | built 23 Dec 2026: Live games and Quality for a game, Channels otherwise | round2/PAgreed2.png |
| P-D3 | 3 rows (open question: 5 when many live) — Mark: always 3 | shipped | — | — | — | — |
| P-D4 | Liquid Glass surfaces (regular/clear), no black fades | shipped (tvOS 26 `glassEffect`) | iOS 17 target: materials fallback via PigBackDeploy; not mocked | shipped 1.10.0: iOS 26 glass (regular card, clear pills/transport); materials before iOS 26 | built 23 Dec 2026: dark translucent plates (no glass effect in a browser) | round1/PQ2Glass.png |
| P-D5 | Info card sport/general/recordings versions, 290 high, shared grid | shipped | not mocked | shipped 1.10.0: card at the foot (sport, general, recordings), 192 high landscape / 280 portrait two-tier, 80 pt cells at 96 pt pitch | built 23 Dec 2026: the card at the foot (sport, general), and on recordings (no score there, both sides with "v") | round2/PFinal.png, FinalInfo*.png |
| P-D6 | Apple-style FF/RW + scrub thumbnails; extras: auto-skip, Go to live | shipped | iOS drags its own bar; gets thumbnails later: not started | shipped 1.10.0: drag bar kept; ±10 s glass circles mid-picture; scrub thumbnails on recordings | built 23 Dec 2026: ±10 s and Go to live; scrub thumbnails and Auto-skip on recordings | round1/PQ3Scrub.png |
| P-D7 | Switcher motion: rises from bottom; sections push sideways | shipped (one section since 1.12.0, so no push) | N/A | N/A | N/A | round2/PQ4Motion.png |
| Rem | Remote map: Down = info card (Mark's pick), Up = switcher | shipped | N/A | N/A | N/A | — |
| Thumb | Server recording thumbnail strips (made on finish; old ones on first play) + CLIENT-CONTRACT | shipped (server 1029) | consumes later | shipped 1.10.0: iPad requests strips (iPhone still does not) | consumes later | — |
| Rec | Recordings buttons/layout and spoiler "v" slot | shipped | not mocked | shipped 1.10.0: Auto-skip + Audio & subtitles; fixed slots for Skip break and Go to live; spoiler card shared | built 23 Dec 2026: Auto-skip + Audio & subtitles; Skip break and Go to live keep a place on the line | PFinal.png |

## F. 1.3.1 fixes — testflight-110/FIXES-1.3.1.md (shipped 13 Dec, app 551, server 1034; Apple TV unless noted)

| # | Fix | Apple TV | iPhone | iPad | Web |
|---|---|---|---|---|---|
| F1 | Recordings team-logo discs fit the 116 row (disc 44) | shipped | check Recordings rows | check | check |
| F2 | Recording `teams[{name,logo}]` from the server (missing Real Madrid logo) | shipped (server+client) | benefits via server: client use not started | not started (client use) | same |
| F3 | Sport buttons show "Next …" when sport is in `sections` | shipped | check the same chip logic | follows | check |
| F4 | Cricket live count uses same associates filter as the row (server predicate) | shipped (server) | gets it free | gets it free | gets it free |
| F5 | Scores shown on followed cricket game; current innings at rest | shipped | check `miniScores` equivalent | follows | check |
| F6 | "All games" columns evenly spaced (570·25·570·25·570) | shipped | N/A | padLandscape also | N/A |
| F7 | Search: Select on a team toggles follow; following a team follows its league | shipped | check behaviour | check | a press opens the team's pop-up (Following, Record every game); its league is followed with it (built, unreleased) |
| F8 | Top-nav ~0.5 s delay measured before fixing | shipped | N/A | N/A | N/A |
| F9 | Settings menu above top nav (reproduce first) | shipped | N/A | N/A | N/A |

## G. 1.4.0 Sport home design — testflight-110/SPEC-1.4.0.md (shipped 12 Dec: app 552, server 1039)

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| T1 | Game tiles open in place on focus (580 wide); at rest time/clock + coloured competition badge; day only via divider; replaces 1.1.0 D13 | shipped | not started | shipped 1.8.0 (A4, B1): tiles are always open on touch (both teams, scores or records, venue · channel, time and badge); tap = Watch, hold = the card menu | N/A (web unchanged) | testflight-110/T1Tiles.png |
| Badge | Competition badge 34 pt, 19 heavy, button colour | shipped (check on real TV) | not started | shipped at iOS size (22 pt) | N/A | T3Badge.png |
| D2 | Banner event wording: "v / at North Melbourne" over "when · where"; competition only if not the usual league | shipped | **decided: same wording on iPhone** | shipped (shared banner, 1.4.0) | **web unchanged** | T2Banner.png |
| D3 | Banner hero names the stage ("Round 20 · …"); cups/finals only on open tile | shipped | same wording on iPhone | shipped (shared banner, 1.4.0) | web unchanged | T2Banner.png |
| Srv | Banner events gain `opponent`, `homeAway`, `stage` (CLIENT-CONTRACT C-Z + golden) | shipped (server) | consumed by iPhone | consumed | web ignores | — |
| Clip | Open tile clipped; side column tied to width change (504 item 36) | shipped | N/A | N/A while tiles never open | N/A | — |

## H. 1.5.0 recording actions — recording-actions/SPEC.md (R1–R6; app 573, server 1042–1046)

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| R1 | One Watch button; asks Resume / Start again (centred card) only when partly watched | shipped | not started | not started: Play/Resume and Watch from start, with icons | not started | RQ1Ask.png |
| R2 | Watched / Unwatched on Recordings, the recording page and the Sport banner (flag only, server 1046) | shipped | not started | not started: lists show a "Watched" label only, no toggle | built 23 Dec 2026, on Recordings (the card's menu) | RFinal.png |
| R3 | Delete on the Sport banner; Find breaks removed | shipped | not started | not started | not started | RFinal.png |
| R4 | Record pop-up = today's card restyled as a centred pop-up | shipped | N/A (sheet) | partly: Record is already a centred card over the page (with Cancel); the card keeps a fixed tall height with an empty lower half | built, unreleased (Dec 2026 web design) | RQ2Record.png |
| R5 | Programme details buttons: Watch live · Record only (favourite stays on the channel page) | shipped | not started | not started | not started | RQ3Details.png |
| R6 | The verb is "Watch" everywhere ("Watch from live") | shipped | to audit | not started: iOS says Play/Resume | to audit | — |
| Btn | Buttons in a group are one size and carry no icons (Mark, 13 Dec) | shipped | to audit | not started: iOS action buttons carry icons | to audit | — |

## I. 1.6.0 Sport open tile, channel chooser and 1.4.3 fixes — sport-open-tile/SPEC.md, channel-chooser/SPEC.md (building)

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| O1 | Open game tile: full names, "stadium · channel" line, rest tile's bottom line kept | building | not started | waits on T1's touch translation (tile never opens) | N/A | GC2OpenTileB2.png |
| O2 | Competition badge and time stay in the same corners at rest and open (no flicker) | building | — | waits on T1 | N/A | — |
| O3 | W-L records where scores sit; hidden live, finished and under Avoid spoilers | building | not started | not started (open tile only) | not started | — |
| O4 | Server cards gain `venue` and competitor `record` (CLIENT-CONTRACT) | building (server 3.8.0) | consumes later | server ready | consumes later | — |
| CC | "Choose a channel" as a pop-up card: equal rows, word-only quality buttons in columns, recommended first with a rose tint | removed in 1.12.0 (Q7 B: Select plays the best feed; the player's Quality list is the choice) | N/A (sheet) | not started: Choose a channel is a full page with Done | not started | CC1Chooser.png |
| 16 | NFL ladder sorted by record, then seed, then name (server) | building | gets it free | gets it free | gets it free | — |
| 22 | No "All 0" rows; empty state instead | building | check | check | check | — |
| 23 | House date format "Mon 21 Dec" everywhere | building | to audit | partly: Recordings uses the house date; others: check | to audit | — |

## J. 1.6.2 (app 1.7.0, server 3.9.0): live switcher rows, recording card row, splash, 1.5.0/1.6.0 fixes — build-162 FIXES.md 26-31, LIVE-SWITCHER-SPEC.md, SPLASH.md (building)

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| L1 | Live games rows: logo + ESPN short name (server `competitors[].shortName`), peeks at ~70 % and dimmed, open row two lines with a possession dot (NFL), channel only under the clock | building | not mocked (list rows) | not mocked (panel) | not mocked | LS1Rows.png (B) |
| L2 | Every switcher row carries the competition badge at the right with the clock beside it, same width open or peek; breaks read "Half", "End Q1", "HT" (served `breakLabel`), never "Q2 0:00" | building | break words: gets it (shared list) | break words: gets it (shared list) | not started | LS1Rows.png |
| L3 | Stack stays 3 rows (10-row list looked at, not chosen) | building (unchanged) | — | — | — | LS2Ten.png |
| L4 | The game playing is not in Live games (its other channels stay under This game); the count is the other live games; opens on the next game | building; 1.12.0: no This game or count, the other feeds are the Quality list, and with no other game live Up opens nothing | not started | not started | not started | — |
| 30 | Recording card: one-line centred bar (232-1688); Skip break joins the round row at the left (amber, takes focus in a break), Go to live at the right in red glass, its cell held for a file still being made | building | N/A (touch transport) | N/A | not started | round4/PQ8Buttons.png (A) |
| 26 | Pop-ups (Watch card, Record, Choose a channel) over a light blur and a dark 40 % scrim, the page readable behind | replaced by S16 in 1.12.0 | check sheets | check | replaced by S16 | RQ1Ask.png |
| 27 | Unwatched puts a recording back at 0 min (sends position 0 with the flag; Watched stays flag-only) | building | not started | not started | not started | — |
| 28 | Watched / Unwatched moves nothing: the bar is always drawn (empty or full), the buttons keep the width of "Unwatched" | building | check header line | check | not started | — |
| 29 | Record on another channel or quality of a game already set to record moves it (nothing said when it works, #682), never "Already set"; can't move once recording | building | not started | not started | not reachable in the Dec 2026 web design: the move is in its record window, but nothing opens it for another channel ([#576](https://github.com/maroge1990/PigTV/issues/576)) | — |
| 31 | Recordings hero: one exact height for the banner, the empty pill and the empty tab | building | N/A | check | N/A | — |
| Spl | Splash: the still pig holds until start-up, the opening page and the first guide refresh are done (capped), then bloom, name and flight play whole on Core Animation; Home is never disabled under it; focus lands on the tab bar at the landing | building | building (same code) | building (same code) | N/A | — |

## K. 1.8.0 iPad parity, part 1 — ipad-parity/SPEC-1.8.0.md (app 1.8.0; iPad only, the Apple TV and iPhone unchanged)

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| A1 | One screen: nothing scrolls to reach a part; spare height to more content, then parts grow to their cap, then even gaps | the source | N/A | shipped for Sport (home and sport pages); other tabs with their builds | N/A | round1/IP7SportHomeSpacing.png |
| A2 | Pop-ups not pages: centred cards in three widths (420/640/960) over the dimmed page, never stacking, columns before scrolling, closed by a tap outside | partly 1.12.0: the full lists, programme and channel cards; T4 below for the rest | N/A | shipped for Sport: All N games, sport page full lists, event details (removed in 1.12.0), Choose a channel; a hold menu inside a list closes the list first | N/A | round1/IP6SportHomeAgreed.png |
| A3 | Apple TV structure: no header row, the pig on the tab line | the source | N/A | shipped for Sport only; four tabs until 1.11.0; 1.11.1 R1: the pig (44 pt, centred on the measured tab bar, y 31–75) on every tab | N/A | — |
| A4 | Touch translations: tap = Select, focus-only content always shown, hold = long press | the source | N/A | shipped for Sport | N/A | — |
| A5 | "‹ Sport" (rose, 14 pt semibold) above a page's title | N/A | N/A | shipped (kept from 1.0) | N/A | round1/IP11BackOptions.png |
| A6 | Metrics: margin 24/20, gaps 8, 16 above and 8 below a label, type ≥ 12 pt, targets ≥ 44 pt | N/A | N/A | shipped for Sport (`PadMetrics`, `PigPadType`) | N/A | — |
| B | Sport home on one screen: banner y 80 (220/196 high), "● N live", 4 (L) or 3 (P) tiles across growing to 108, sport buttons 48 pt at H − 68 | the source | N/A | shipped (`SportFrontPadPage`); 1.11.1 R1/R2: banner y 100, 264/240 high | N/A | IP7, IP8QuietDay, IP9PortraitHome |
| B4 | "All N games ›": rose link only when games are hidden, opening the full list as a wide card | shipped 1.12.0 (T8): the TV keeps its full-size All N slot, which opens the card | N/A | shipped | N/A | IP7 |
| C1–C2 | Sport page title with league pills; week or round strip of five 48 pt cells 12 below the title (F1: the weekend name at the strip row's left) | F1 weekend name shipped 1.12.0 (T1) | N/A | shipped | N/A | round1/IP10FootballPage.png |
| C3–C5 | Games in two columns of five at 72 pt; table beside (landscape, ending on the games' foot) or below in two columns of 10 (portrait), no "Table" heading | no "Table" heading shipped 1.12.0 (T9) | N/A | shipped | N/A | IP10 |
| C7 | Other sports' skeletons follow C1, C2 and A1; their tables split into columns before they would scroll | the source | N/A | shipped (F1, cricket, golf, tennis, combat, AFL, NFL) | N/A | — |
| C8 | "All N ›" on sport pages: a link below its section, never a slot, opening a centred card | shipped 1.12.0 (T8): a full-size slot on the TV, opening the card | N/A | shipped | N/A | — |
| C9 | The sport event page and Choose a channel as centred cards | N/A since 1.12.0: the event page is removed and the TV has no chooser (Q7 B) | N/A | Choose a channel shipped; the event page removed in 1.12.0 | N/A | — |
| #387 | Recordings hero buttons keep one line each (two rows, then a column, before a label wraps) | unchanged | unchanged | shipped | N/A | — |

## L. 1.9.0 iPad TV Guide — ipad-190/spec/SPEC-1.9.0.md (app 1.9.0, build 625; iPad only; the TV changes are T2/T3 below)

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| G1 | One screen: band (category + Now / Tonight-or-Tomorrow / two days) at 80, times at 140, grid from 168; cells 96 per half hour, rows 62; 2 h across in landscape, 90 min in portrait; channel column 102 | N/A (own layout) | N/A | shipped; 1.11.1 R1: band at 100, times at 160, grid from 188 | built, unreleased (Dec 2026 web design): 3 h across, tiles 132 × 70 | 190 board |
| G1 | Programme card (520 wide): art 200×112, status line, story, Watch live / Record / Channel, "Next on …"; tap a live cell plays, tap a later one or hold opens the card | shipped 1.12.0 (T2, Q1 B: a 1120 card in the Record family, art 384×216) | not mocked | shipped | built, unreleased (Dec 2026 web design): the clicks, and the programme and channel pop-ups | 190 board |
| G2 | Channel card (560 wide, ~70 % of the screen high): logo, Watch live, Favourite, on now with progress, then Later today / Tomorrow / days, scrolling inside | shipped 1.12.0 (T3: 900 high, rows 64) | not mocked | shipped | built, unreleased: Watch, Favourite and the programmes loaded | 190 board |
| G3 | Category list card (420 wide, rows 44, ✓ on the chosen one, "Edit categories…" pinned at the foot) and Settings › TV Guide › Categories on touch | shipped (C4/C5) | not mocked | shipped | built, unreleased (Dec 2026 web design) | 190 board |
| G4 | Search tab on the iPad (results open the cards; no Jump to); the header magnifier switches to it | shipped (D5) | N/A | shipped | N/A | 190 board |
| Now | Rose "now" pill on the time strip, the now line above the cells | shipped | — | shipped; 1.11.1 (item 12): the line moved from behind the cells to above them, as on the TV | built, unreleased (Dec 2026 web design) | — |
| Pig | The pig in the corner (1.8.0 A4) on the Guide and Search | N/A | N/A | shipped | N/A | — |

---

## M. Tuning card: the game, not the channel — tuning-screen/SPEC.md (decided 15 Dec 2026; Apple TV 1.12.0)

The card is one shared view (`TuningCard`), so the iPad and iPhone draw the same contents since 1.12.0; only the
Apple TV was reviewed on screen.

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| TC1 | One tuning card, rows in one order (identity, middle, timing, grey line, Tuning…); no "Next" / "Up next" | shipped 1.12.0 | shared card, not reviewed (iPhone parity review) | shipped 1.12.0 (shared card) | not mocked (spinner only today) | T2NonSport.png |
| TC2 | Sport play: competition badge + round, team logos and names with "v" (score only when Scores allows), red live state, channel only as the grey line; event name + session when there are no two teams | shipped 1.12.0 | shared card, not reviewed | shipped 1.12.0 (shared card) | not mocked | T1Tuning.png (A), T2NonSport.png |
| TC3 | Non-sport play (and a sport play with no cached game): channel badge + name, programme art + title, start · bar · end, episode as the grey line | shipped 1.12.0 | shared card, not reviewed | shipped 1.12.0 (shared card) | not mocked | T2NonSport.png |
| TC4 | Reconnecting uses the same card; Close player and Back unchanged | shipped 1.12.0, except no Close player on the TV: the card holds focus and Menu closes the player (Mark 05:49Z) | Close kept | shipped 1.12.0 (Close kept) | not mocked | — |

## N. 1.14.0 Sport home — sport-home/SPEC-sport-home.md (Apple TV + iPad, 18 Dec 2026)

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| H1 | Sport home: three columns Catch up / Live now / Coming up, 3 cards each, headings with a count and ›; no banners, no live row, no sport chips | shipped 1.14.0 | not started (keeps banners, live row and chips) | shipped 1.14.0 (portrait: the three sections stacked) | built, unreleased (Dec 2026 web design); on a phone Live now, Coming up, Catch up; no Remind me (#573) | mock4/ |
| H2 | Cards have no buttons: Select acts by context (play live, play the recording, or the Record pop-up), hold opens the card's menu | shipped 1.14.0 | not started | shipped 1.14.0 (tap; touch and hold for the menu) | built, unreleased (Dec 2026 web design); the menu is "⋯" or right-click | mock4/ |
| H3 | Live now = scoreboard rows; Catch up and Coming up = pack cards with a badge row; F1 and UFC show the competition logo (server `competitionLogo`) | shipped 1.14.0 | not started | shipped 1.14.0 | built, unreleased (Dec 2026 web design) | mock4/, f1.png, ufc.png |
| H4 | Catch up is built from the recordings list (unwatched sport recordings, newest first); its top line falls back to the recording's own title | shipped 1.14.0 | not started | shipped 1.14.0 | built, unreleased (Dec 2026 web design) | mock4/ |
| H5 | All live games: a centred pop-up (3 columns, scrolls), with the sport and order pills | shipped 1.14.0 | not started | shipped 1.14.0 | built, unreleased (Dec 2026 web design), a page of its own under 768 px wide | mock5/M5b* |
| H6 | Clock at the top right of every tab | shipped 1.14.0 | N/A | N/A (keeps the page header) | N/A | mock4/ |
| H7 | Marks: will-record = rose ring, unwatched = pink word, followed = ★ after the name, live = red dot + red text | shipped 1.14.0 (Sport home) | to audit | shipped 1.14.0 (Sport home) | built, unreleased (Dec 2026 web design) | SPEC Q1-Q5 |
| H8 | Upcoming: "Coming up N ›" opens a centred pop-up (real range + account zone, Following / All events, sport / league / team menus, rows with no status column and no buttons, rose ring when it will record) | 1.15.0 | not started | 1.15.0 | built, unreleased (Dec 2026 web design) | mock6/ |
| H9 | Sessions panel: a multi-session row (F1 weekend, a Test's days, tennis/UFC broadcasts) opens a right panel in the pop-up; press records that session, on a set one cancels with Undo | 1.15.0 | not started | 1.15.0 | built, unreleased (Dec 2026 web design); a Test's other days are "Record another day" in its menu | mock7/ |
| H10 | Search game results: the Upcoming row, no Watch/Record words or buttons (press acts, hold = menu); programme/channel rows unchanged | 1.15.0 | not started (phase 2) | 1.15.0 | built, unreleased (Dec 2026 web design): every row | review/Q3Board.png |
| H11 | Settings › Sport: one page of followed teams and people as cards (disc, name, the competitions, the rose ring when Record every game is on, Next recording); a sport's competitions pill; "+ Add favourite" | 1.16.0 | not started (keeps per-sport rows) | 1.16.0 | built, unreleased (Dec 2026 web design) | mock8 (text) |
| H12 | Team pop-up: Record every game (on/off), Next recording, Unfollow as act-then-Undo ("Unfollowed Arsenal · Undo") | 1.16.0 | not started (asks "Unfollow Arsenal?") | 1.16.0 | not started | mock9 (text) |
| H13 | Choose competitions pop-up: the sport's competitions as ✓ rows; the last one off stops following the sport (Undo) | 1.16.0 | not started | 1.16.0 | not started | mock10 (text) |
| H14 | Add favourite: one search across every sport (server names/search, teams before people), Follow from the result | 1.16.0 | not started (per-sport name picker) | 1.16.0 | built, unreleased (Dec 2026 web design) | mock11 (text) |
| H15 | ESPN team ids: follows and team rules hold the chosen team's id (Sydney FC in the A-League and the A-League Women are two teams; NBA 5 and WNBA 5 too); a name with two ids is two cards | 1.16.0 (server 1101) | partly: Record every game sends an id for a one-team name only; shows a one-id name rule as before | 1.16.0 | not started (server keeps names) | — |

## N. 1.12.0 Apple TV build — apple-tv-1120/SPEC-1.12.0.md (fixes and back-ports, decided 15 Dec 2026)

Elements of the build not listed above (S16, S17, TC1-TC4, the programme and channel cards and the full-list cards
are in their own rows).

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| Q5 | "Record every game" of a followed team lives only in Settings › Sport: the team's row is the switch (disc, name, rose mark filled or ring; Select toggles; hold Select unfollows; no buttons, no ★); no team rule in a game's hold menu or Record pop-up | shipped 1.12.0 | N/A (keeps its row and hold-menu rule) | partly 1.12.0: the row and the hold menu (tap toggles; context menu or swipe unfollows); the Record pop-up keeps a game's pills until 1.12.1 | built, unreleased (Dec 2026 web design): Settings › Sport; no plan choices in a game's pop-up | Q5bRecordMark.png |
| Rec | Record pop-up: a game has no plan pills (header, Quality, Extra time, one Record); a show's three choices stay one row, two per row only if a label would be cut; Quality opens the ✓ list in the card, default the best feed airing now | shipped 1.12.0 | not started | 1.12.1 | built, unreleased (Dec 2026 web design) | record-popup-compare/ |
| Q7 | Select on a game plays the best feed at once (no chooser); a feed picked in the player's Quality list is kept for that game; a feed that fails before the picture steps down quietly to the next | shipped 1.12.0 | not started | not started (keeps Choose a channel) | not started | — |
| P5 | Live sport info card: Pause · Record · Quality · Audio & subtitles · Last channel, no Favourite; progress row start · bar · "● Live <clock>", no Next; the Quality list rises above its button; Up opens Live games only | shipped 1.12.0 (T5, T6, T10, T12) | not mocked | shipped 1.10.0 (Live games and Quality as card buttons) | not mocked | Q9PlayerButtons.png |
| G11 | TV Guide: the Jump to chip is removed and nothing replaces it; no Search entry on the Guide (Mark, 15 Dec 10:50Z) | shipped 1.12.0 | N/A (keeps Jump to… sideways) | N/A (no Jump to since 1.9.0 G4) | N/A | Q4JumpTo.png |
| Ev | The sport event details page is removed (nothing opened it) | removed 1.12.0 | removed 1.12.0 | removed 1.12.0 | N/A | — |
| Fx | Fixes: Recordings pills keep one width; the Recordings tab returns to its home page; Sport tiles read "Half" / "End Q1" at a break; Record inside a cancel's Undo window ends scheduled | shipped 1.12.0 | break words and the Undo fix shared; the rest: check | break words and the Undo fix shared; the rest: check | N/A | testflight-171/FIXES.md |

## N. 1.11.1 iPad fixes — testflight-171/FIXES.md (1.11.1), RESPACE-SPEC.md, POPUP-MOTION-SPEC.md (app 1.11.1, build 628 from PigTV-Swift da26bce; iPad only, the Apple TV and iPhone unchanged)

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| R1 | Top band: system tab bar y 31–75 (centre 53); the pig 44×44 at x = margin (24/20), centred on the measured bar (fallback centre 53), on every tab; content from y 100 on every tab; cards at most the screen less 200 | the source (`PigCornerMarkLayout`) | N/A | shipped 1.11.1 | N/A | R1TopBand A |
| 1 | The splash pig lands on the corner pig | the source | unchanged (lands on the header mark) | shipped 1.11.1 | N/A | — |
| R2 | Sport banner: 264 (13-inch) / 240 (11-inch) high, bar 88; ladder 240 wide (180 under 900 pt), three 24 pt rows at 14 pt semibold, position column 20, full short names, highlight bleeding 6 pt left; bar tiles 64, logos 36, open tile 280 (200 narrow), one past game fewer when narrow; W/L chip 12 pt; banner recording mark 7 pt on a 16 pt disc; buttons 44 high, 12 above the head's foot | the source (bar scaled) | N/A | shipped 1.11.1 | N/A | R2Banner C |
| R2.7 | Game grid tiles without the venue/channel line (still in the tile's pop-up): hug 72 (13-inch) / 76 (11-inch), cap 108; 24/16 games landscape, 33/24 portrait | N/A | N/A | shipped 1.11.1 | N/A | R2Banner C |
| 2 | The banner pages with the finger (a paging scroll), settling on a team; the tile strip keeps its own scroll | own focus model | unchanged | shipped 1.11.1 | N/A | — |
| 5 | A game whose recording waits for the guide listing (no channel known yet, this device's own Record included) shows the scheduled mark on banner tiles and cards | unchanged | banner tile follows (shared); the phone row card unchanged | shipped 1.11.1 | N/A | — |
| 7 | International and Women's Cricket pages keep only the games the Sport row keeps (server inRow, else a followed side, else two ICC full members) | unchanged: every match the server names (question for Mark) | unchanged | shipped 1.11.1 | N/A | — |
| 8 | F1 page: Constructors heading level with Last race and Drivers | same structure (side column starts at the strip's top): question for Mark | N/A | shipped 1.11.1 (landscape) | N/A | — |
| 9 | Banner second button (From start): words solid white on the team colour (S6) | already white | follows (shared touch style) | shipped 1.11.1 | N/A | — |
| 11 | Guide day chip lights the day at the grid's left edge while scrolling | N/A (no chips) | N/A | shipped 1.11.1 | N/A | — |
| 15–16 | Player lists without channel numbers; Quality rows lead with the quality ("4K · 50 fps", else "Quality unknown"), the channel name below | Quality rows shipped 1.12.0 (T12); T11 for the other lists | not started | shipped 1.11.1 | N/A | — |
| 13–14 | Every centred pop-up in one root overlay (no sheets, nothing slides up): S16 backdrop and Fade and grow; Reduce Motion fades only; modal for VoiceOver; Escape / ⌘. close; a second pop-up replaces the first | shipped 1.12.0 (S16: a capture of the page under the system cover) | later | shipped 1.11.1 | N/A | — |

## iPad audit (code, 14 Dec 2026, PigTV-Swift main 2a4807b)

Step 1 of ROADMAP › Parity for the iPad, first half: read from the code. The second half (simulator screenshots of
every screen, portrait and landscape, against the fake provider) settles the "check on screen" cells.

**Retired in app 1.26.0:** the pages per sport and league on the Apple TV and iPad (Mark, 21 Dec); rows about them, such as
section K's C1-C8, F6 and the back-port table's T1, T8 and T9, are history there. The iPhone's go with its new Sport home.

**What the iPad draws today.** Sport home in landscape is the Apple TV page (`SportFrontTVPage`) at iOS sizes, under
the iOS header row; in portrait it is the iPhone page widened (`SportFrontPhonePage`). Sport pages are shared with the
TV. The Guide, Recordings, players, Settings and Search are the iOS (1.0-era) screens: every 1.2.0, 1.3.0 and 1.5.0
element is behind `#if os(tvOS)`. The shared models (programme tags, recording marks, `PlayerGameRow`, banner words,
recording actions' rules) already apply.

**Touch translations to settle once (one design round before the builds):**
1. Focus becomes touch: what replaces "opens on focus" (T1, O1-O3: the game tile never opens on the iPad, so full
   names, stadium and records never show): tap opens, long-press opens, or the tile is always open in landscape.
2. Structure: does the iPad take D2-D5 (no header row, pig in the corner, a Search tab with filter pills) or keep its
   header with the magnifier?
3. Centred pop-ups (R1 Resume/Start again, R4 record, CC chooser) versus iOS sheets and popovers.
4. Hold Select to reorder (C6, D10) becomes drag handles (Sport order already uses them).
5. The TV player's Down/Up (info card, switcher) becomes taps and swipes; glass falls back to materials on iOS 17.
6. Screen size: landscape is not the TV. Each area is mocked at iPad sizes (11" and 13", both orientations) and may
   need its own layout, even where the code reuses the TV page.

**Screenshots (14 Dec, 164 shots: iPad Pro 13" and iPad Air 11", both orientations, offline fixtures, main 2a4807b;
contact sheets in the project's `ipad-parity/` folder).** What the code read could not say:
- **Pages that should become pop-ups** (Mark, 14 Dec: one screen, pop-ups in place of new windows): programme,
  programme later, channel, channel schedule, the sport event, Choose a channel, Search and Jump to, the recording page
  and Scheduled are all full pages (Done or Back). Record is already a centred card.
- **Content past the screen:** channel, programme and schedule lists; the Football table on 11"; the Recordings row
  and the Sport banner peek past the right edge. 13" landscape leaves the lower third empty on Sport home and the sport
  pages (room the single-screen layouts can use).
- **Bugs:** #387 (Recordings hero buttons collapse on 11" portrait; tables cut at the foot or truncated).
- **Not captured:** the players (the fixture stays on Tuning without a media file) and the Live games panel; the
  next screenshot pass needs `PIGTV_UI_TEST_MEDIA`.

**Gaps by build** (each area is mocked at iPad sizes before its build; a straight translation is shown for a check, not
as a choice; the rest wait for the round above):
- **1.8.0 standards + Sport:** N2 capitals (many iOS kickers), S15 grey unavailable dot, S12 fills, S11 ✓, T1/O1-O3
  touch tile, D2-D4 structure, portrait Sport home against the landscape rules.
- **1.9.0 Guide:** C1-C10 (categories hidden per account, Category button + list, Settings page, reorder), F2/C10
  details panel, F3 day strip (labels only, 1.4.2).
- **1.10.0 players:** P-D1 switcher, P-D4 glass/materials, P-D5 info card, P-D6 scrub thumbnails (the iPad must start
  requesting strips), recording player buttons.
- **1.11.0 Recordings, Search, Settings:** F4 Recordings layout, R1-R6 and one-size text-only buttons, D5/D8 Search,
  C5 Settings › TV Guide, N11 empty states.

## Back-port to Apple TV (iPad and iPhone decisions the TV should adopt)

Mark (14 Dec 2026): when an iPad or iPhone design changes something the TV also draws, it goes on this list, and the TV is brought into
line in a later build. Each entry names the decision, where it was made, and what the TV changes. Remove an entry once its TV build has shipped.

| # | Change | Decided | What the TV changes |
|---|---|---|---|
| T1 | The F1 weekend name moves onto the session strip row | 1.8.0 C2, option A (built on the iPad F1 sport page strip; the iPad Sport home banner is unchanged) | The Sport banner, if the iPad banner later follows (the TV F1 page strip shipped in 1.12.0) |
| T4 | Other screens that still open as full pages become centred cards | [#389](https://github.com/maroge1990/PigTV/issues/389) | The recording page, Scheduled and the Guide's Search page (unreachable from the TV Guide in 1.12.0); 1.12.0 removed Jump to and the event details and made the full lists cards |
| T7 | Recordings has no Continue banner: a full-width Continue row of part-watched recordings (the TV recording rows, same width as Latest, with a progress bar) above Latest; Coming up level with Latest and ending on the same line; "All N recordings ›" and "All N scheduled ›" are the Sport pages' rose link; Unwatched moves a recording back to Latest | 1.11.0 (Mark 14 Dec 1:24-1:30 pm) | The TV Recordings home and its banner |
| T11 | Player lists (Quality, Live games, channels): no channel number in a row | iPad 1.11.1 (Mark 14 Dec, 1.9.0/1.10.0 feedback) | The TV player's switcher and channel rows drop the number too (its Quality rows have none since 1.12.0) |
| T13 | Red only for live and Recording: Delete, Failed, Sign out and Stop following are in the text colour | iPad 1.11.0 | The TV's Delete, Failed chip and confirmation buttons drop `pigDangerText` |
| T14 | Scheduled and Coming up strip a provider "LIVE:" prefix from titles and rule names; long rule names wrap to two lines | iPad 1.11.0 | The TV's Scheduled page and Coming up rows |
| T15 | Search: no hint before typing (recent searches instead) and no "nothing found" sentence; one action per row (Follow/Following, Record, Watch) | iPad 1.11.0 (R8) | The TV Search tab's hint and empty-result lines |
| T16 | Settings: TV Guide categories in two columns; Score delay edited in place; buttons text only, one width per group | iPad 1.11.0 (R9) | The TV Settings › TV Guide and Sport pages |

## Open parity gaps with no mock yet (need Mark's design pass before building)
1. iPhone/iPad/web Guide category management and picker (D: C4/C5/C6).
2. iPad/iPhone/web player redesign (E).
3. iPhone Recordings (round 53 F4); the web's is built, 23 Dec 2026.
4. Web Guide copying the TV (S13) and rose recording dots.
5. S1/S4/S7 audits on iPhone/iPad/web (search for "LIVE" strings, pink outlines).
6. iPhone/iPad/web recording actions (H) and the Sport open tile (I) on touch.
7. iPhone and web tuning card (M): reviewed in the iPhone parity build.

## Deviations log (build threads append here when they ship)
| Build | Date | Element | Spec said | Shipped | Platforms affected |
|---|---|---|---|---|---|
| 1.2.0 (535) | 12 Dec | C4/C10 card + artwork corner radii | 28 and 12 | 32 and 10 (brand scale; brand-rule tests require it) | Apple TV |
| 1.2.0 (535) | 12 Dec | C10 panel line with no episode title | grey line "title · channel" | channel only, so the title isn't repeated | Apple TV |
| 1.2.0 (535) | 12 Dec | Sport row | one row, members not listed twice | only categories the server marks sport are grouped; unmarked ones (NFL, NBA, MLB, EPL) stay own rows; Settings page lists every category | Apple TV |
| 1.2.0 (535) | 12 Dec | Day strip | not specified | "Jump to" stays as last chip | Apple TV |
| 1.2.0 (535) | 12 Dec | Settings TV Guide row | not specified | no subtitle | Apple TV |
| 1.2.0 (535) | 12 Dec | Show/hide move | not specified | moves to nearest place in its group (end of shown / top of hidden) | Apple TV |
| 1.2.0 (535) | 12 Dec | Cross-device refresh | revision bump | other devices refresh within ~1 min while Guide open, at once on reopen | Apple TV |

| 1.3.0 (536) | 12 Dec | Thumbnails timing | strips per recording (when not said) | made when a recording finishes (Mark 06:39Z); older recordings on first play; job yields to any play/capture, retries after 10 quiet min; never blocks instant play | server, all clients |
| 1.3.0 (536) | 12 Dec | Live buffer thumbnails | "and the live buffer, if feasible" | not built: recordings only; live scrub shows the paused picture | Apple TV |
| 1.3.0 (536) | 12 Dec | Who fetches thumbnails | not specified | only Apple TV requests them; iPhone/iPad don't yet | iPhone, iPad |
| 1.3.0 (536) | 12 Dec | Thumbnail shape | correct aspect | a recording that switches to anamorphic SD partway through gets side bars on later thumbnails (ffmpeg limit; pending test) | server |
| 1.3.0 (536) | 12 Dec | Live info card with Labs Sync marker on | 5 cells x 1168–1820 | six buttons; they overlap the text column (known issue) | Apple TV |
| 1.3.0 (536) | 12 Dec | Start over pill / switcher channel names | fit their slots | Start over may overflow the Live slot; long channel names nearly touch the row edge (known issues) | Apple TV |

| 1.4.0 (552) | 12 Dec | D3 stage on open tile | cup/final stage | shortened when no room ("UCL semi-final") | all Apple |
| 1.4.0 (552) | 12 Dec | Day divider | "Sun" divider where the row crosses midnight | when the first upcoming game is already tomorrow, the row heading says "Starting soon · Sun" (label would collide) | Apple TV, iPad L |
| 1.4.0 (552) | 12 Dec | iPhone banner boxes | when · where | narrow box: stage and time on separate lines, ground dropped; 4-5 boxes don't scale with text size; "Championship" may clip at narrowest width (Codex low) | iPhone |
| 1.4.0 (552) | 12 Dec | Older server | n/a | without the new fields, the tile falls back to opponent code, else "Next/Last/Live game"; never the followed team | all Apple |

| 1.9.0 (iPad) | 14 Dec | Day chips | rose recording marks "as on the TV" | labels only (the TV dropped the marks in 1.4.2) | iPad |
| 1.9.0 (iPad) | 14 Dec | Category button | name, flag and chevron | name and chevron (categories carry no flag) | iPad |
| 1.9.0 (iPad) | 14 Dec | Card on a later programme | first button not named | "Watch", greyed until it starts; Record beside it | iPad |
| 1.9.0 (iPad) | 14 Dec | Card widths | A2's three widths | 520 (programme) and 560 (channel), as the 1.9.0 spec gives them | iPad |
| 1.9.0 (iPad) | 14 Dec | Panning the grid | not specified | settles on the half hour when the pan ends (build 29 behaviour kept) | iPad |
| 1.9.0 (iPad) | 14 Dec | Category list width | TV card 640 | 420 on every iPad size | iPad |
| 1.9.0 (iPad) | 14 Dec | Search tab | 1.8.0 D5 spec'd it for the Sport screens only | added with 1.9.0; no Jump to in it (the band's day chips do that) | iPad |
| 1.9.0 (iPad) | 14 Dec | Settings › TV Guide › Categories | 1.11.0 | a plain touch page now (switches, drag handles), so "Edit categories…" has somewhere to go; restyled in 1.11.0 | iPad |
| 1.9.0 (iPad) | 14 Dec | Sport row in the category list | as the TV | the iOS chip rule kept (GuideChips unchanged); to check on screen at the Mac gate | iPad |
| 1.9.0 (iPad) | 14 Dec | Stale-guide notice | not specified | a line at the foot of the page | iPad |
| 1.9.0 (iPad) | 14 Dec | Narrow window (split, Slide Over) | not specified | the Category button shrinks to 140; past that the band keeps 88-wide day chips and scrolls sideways (a fade and a flashed indicator show more) | iPad |

### 1.4.1 and 1.4.2 notes (testflight-141/FIXES.md)
- Settings › TV Guide row: 1.2.0 shipped it with no summary line (C9 read too widely); 1.4.1 proposes "N categories shown" like the other rows. iPhone/iPad/web: apply when their Settings get the TV Guide page.
- Guide day strip focus room: 1.2.0 clips the focused chip's ring (clearance 6 < lift 6 + ring 4). Any platform with a focus lift in a scrolling strip must leave lift + ring + shadow room.
- 1.4.2 (logged 13 Dec): Guide day chips lose their recording marks (F3 "rec dots" reversed by Mark); any platform's day strip should carry labels only.


## 1.4.1 (Apple TV, shipped 13 Dec)
- Recording card opens on its progress bar; a swipe there scrubs during playback (Mark, 12 Dec), elsewhere only while paused (P-D6).
- Switcher: opens on the first row when that one is playing; a held arrow runs at most 5 rows ahead of the ring; Select takes the row coming into the ring, never one not shown yet.
- A break starting leaves focus on the bar (from the button row it still jumps to Skip break).
- Scan thumbnail sits fully above the card with the speed beside the time.
- Apple TV sport buttons are 264 pt wide (were 236); text stays at the 23 pt minimum.

## 1.4.2 (Apple TV + iPhone/iPad, shipped 13 Dec, TestFlight 417)
- Guide day chips (Now included) carry labels only; the F3 "rec dots" are reversed. Recording marks stay on programme cells.
- Coming up lists a game rule waiting for a listing as "Waiting for a channel" at the game's time (needs server 1042/1043+); web should do the same.
- Sport home row label is the live count alone; Sport page counts, summaries and hint lines removed (live counts, empty states, frozen labels stay).
- Recordings Latest lists every recording (the hero is a shortcut, not a replacement).
- Select on a future banner game opens Record even when the game isn't on the front page; the Sport front reloads at once after any schedule or rule change.

## 1.6.2 (app 1.7.0, building 14 Dec)
- Recorded sport card: the lead is packed from the left (badge, name, score, name, badge), as board A draws it, not centred between the badges.
- Go to live keeps its cell for the whole of a still-recording file, so Pause, Auto-skip and Audio never move during a play.
- The splash now waits for the first guide refresh as well as the opening page, so on a slow start the still pig holds longer before the animation; the categories load can still finish during it.
- Sport home tiles still read "Q2 0:00" at a break (they don't use the switcher's break words): next build.

## 1.8.0 (iPad parity part 1, 14 Dec): deviations from SPEC-1.8.0
| Build | Date | Element | Spec said | Shipped | Platforms affected |
|---|---|---|---|---|---|
| 1.8.0 | 14 Dec | B tile height, 13" landscape | 90 (board) | 96.7: A1 gives the spare height to taller tiles (six rows of four fill the screen) | iPad |
| 1.8.0 | 14 Dec | C4 landscape table rows | the board draws ~34 pt rows | rows sized so all 20 end on the games' foot (~21 pt on the 11-inch), per C4's text | iPad |
| 1.8.0 | 14 Dec | C9 event details card | a card that splits into columns before it would scroll | a 640 card the screen's height less its margins, scrolling inside itself, until the event page is split into columns | iPad |
| 1.8.0 | 14 Dec | Leagues without a skeleton | A1 one screen | still scroll (no skeleton to fit) | iPad |
| 1.8.0 | 14 Dec | A2 All games card, past 24 games | split into columns before it would scroll | up to four columns (each ≥ 200 pt), rows shrink to 72 pt, then the card scrolls | iPad |
| 1.8.0 | 14 Dec | Golf full field card | columns before scrolling | never narrower than a golf row (five scores): one 640 column that scrolls a full field | iPad |
| 1.8.0 | 14 Dec | A3 tabs | five tabs with Search | four tabs until 1.11.0 (Mark: "Sport only now") | iPad |
| 1.8.0 | 14 Dec | B5 banner result strip, 11-inch portrait | one screen (A1) | a banner with a standings column and eight or nine events scrolls its result strip sideways (Codex round 2; #377) | iPad |
| 1.8.0 | 14 Dec | NASCAR and IndyCar pages | one screen (A1) | still the scrolling page: the race skeleton has no iPad fit yet (Codex round 2; #377) | iPad |
| 1.8.0 | 14 Dec | Tennis All matches card | the card shows the round it was opened on | it closes if the page moves its selected round on while it is open (Codex fix check 2; #377) | iPad |

## 1.10.0 iPad players (shipped 14 Dec, TestFlight build 626 from PigTV-Swift 70dfe75)
- One player chrome for live sport, live TV and recordings on iPad (both size classes regular; a narrow split keeps the touch chrome). One tap shows the card, the top pills (Close, PiP) and the ±10 s / Pause transport; a second tap hides them.
- Live sport card: Audio & subtitles, Record, Last channel, Live games, Quality from x824; no Favourite, no Next; bar centred between the start time and Live + clock (T5, T6). Quality's circle shows the playing feed's quality (T10).
- Lists rise above their button with a caret over a light dim; rows fit between the card and the transport (5 on 13" landscape, 8 on 11" portrait, cap 8), scroll bar visible, one tap switches, rose ring on the playing row.
- Live TV general card (straight translation, Claude's call): Audio & subtitles, Favourite, Record, Last channel, Channels; Next stays on the progress row.
- Recordings card (straight translation, Claude's call): Auto-skip, Audio & subtitles; Skip break and Go to live keep fixed slots; the iPad now requests thumbnail strips for scrubbing.
- Removed on iPad: top-bar pills, side Channels panel, Go to number, chevrons, Start over, ±15 s.
- 11" landscape and 13" portrait: card pinned to the foot with the same margins, stretched to the width; portrait is two-tier (approved 14 Dec).

Deviations (1.10.0):

| Build | Date | Element | Spec said | Shipped | Platforms affected |
|---|---|---|---|---|---|
| 1.10.0 | 14 Dec | Grey line on the sport card | white 80% | solid media text (brand S6 bans translucent text over video; same as the TV) | iPad |
| 1.10.0 | 14 Dec | List corner radius | not specified | PigRadius.hero (22) | iPad |
| 1.10.0 | 14 Dec | Transport while a list is open | not specified | fades out, so the list can use the room down to the transport top (that rule gives the spec's 5 / 8 rows) | iPad |
| 1.10.0 | 14 Dec | Quality rows | how each feed differs (quality, commentary) | quality and frame rate only: the server does not say which feed has which commentary | iPad |
| 1.10.0 | 14 Dec | Quality with no other feeds | not specified | button stays; the playing channel is the only row | iPad |
| 1.10.0 | 14 Dec | Audio & subtitles, Last channel | always shown | shown only when there is a choice / a last channel | iPad |
| 1.10.0 | 14 Dec | Quality circle source | the playing quality | the decoded picture first, then the server's measure, then the channel name (Codex: a "4K" channel playing 720p says HD) | iPad |
| 1.10.0 | 14 Dec | Record while rewound | not specified | disabled while the card shows an earlier programme than the one on air (Record takes what is on air) | iPad |
| 1.10.0 | 14 Dec | Last channel from a play from Sport | not specified | puts back the game and its channels with the channel, so the card, Live games and Quality follow (iPad only; TV and iPhone unchanged) | iPad |
| 1.10.0 | 14 Dec | Live sport card's game | not specified | with the Sport event known, only that event is the game playing (never another game on the same channel) | iPad |

## 1.11.0 (iPad parity part 4, 15 Dec): deviations from SPEC-1.11.0
| Build | Date | Element | Spec said | Shipped | Platforms affected |
|---|---|---|---|---|---|
| 1.11.0 | 15 Dec | Downloads | not drawn on the boards | a rose "Downloads ›" link at the top right of Recordings, in every state | iPad |
| 1.11.0 | 15 Dec | Scheduled card at 11-inch portrait | three columns | the columns stack below 860 pt wide so titles are not cut | iPad |
| 1.11.0 | 15 Dec | Scheduled card actions | not specified | Cancel, Remove and Delete close the card so the Undo toast shows | iPad |
| 1.11.0 | 15 Dec | Settings › TV Guide | a step before the categories | the TV Guide step is the categories page itself; menu rows keep their icons and chevrons | iPad |
| 1.11.0 | 15 Dec | Search rows | one action per row | team and game rows open nothing on a tap (the action button is the only target) | iPad |

## 1.12.0 (Apple TV, 15 Dec): deviations from SPEC-1.12.0
| Build | Date | Element | Spec said | Shipped | Platforms affected |
|---|---|---|---|---|---|
| 1.12.0 | 15 Dec | Item 11, TV Guide | only Jump to… goes; Now, Earlier, Later and Search stay | the TV's band is the Category button and the day chips, as before; the Jump to chip goes with nothing in its place, so the TV Guide has no way into Search (Mark's decision, 15 Dec 10:50Z) | Apple TV |
| 1.12.0 | 15 Dec | S16 backdrop | the page behind blurred | a still capture of the page, taken as the pop-up opens, blurred (a full-screen cover cannot blur the live page); a video under a pop-up shows frozen | Apple TV |
| 1.12.0 | 15 Dec | The Guide's Watch on… | not specified | a pop-up card of the shared Quality rows (S17), the feed list scrolling inside, in place of a system dialog | Apple TV, iPad, iPhone |

## 1.13.0 (Apple TV + iPad, 17 Dec): deviations from team-recording/SPEC.md (B)
| Build | Date | Element | Spec said | Shipped | Platforms affected |
|---|---|---|---|---|---|
| 1.13.0 | 17 Dec | Item 5, no teams | "Follow a team in Settings > Sport to record all its games." | the same words with the app's › ("Settings › Sport"), as every other place the app names a Settings page | Apple TV, iPad |
| 1.13.0 | 17 Dec | Menu value line / TV summary | not specified | the menu row's line is the number of teams listed ("3 teams", "No teams"); the TV's summary beside the menu lists each sport with its teams (no ★) | Apple TV, iPad |
| 1.13.0 | 17 Dec | Sport with no teams | person sports are left out, with no empty heading | a team sport with no followed teams has no heading either | Apple TV, iPad |
| 1.13.0 | 17 Dec | Item 5, rules not loaded | the existing status/error line, rows without marks | the rules' own error line (the one Scheduled shows) above the rows; until the rules first answer, the rows have no mark and no line | Apple TV, iPad |

## 1.14.0 (Apple TV + iPad, 18 Dec): deviations from sport-home/SPEC-sport-home.md
| Build | Date | Element | Spec said | Shipped | Platforms affected |
|---|---|---|---|---|---|
| 1.14.0 | 18 Dec | Coming up › | the Upcoming page (1.15.0) | until 1.15.0, the same centred pop-up as All live games, listing the games to come | Apple TV, iPad |
| 1.14.0 | 18 Dec | Catch up › | not specified for 1.14.0 | opens the Recordings tab | Apple TV, iPad |
| 1.14.0 | 18 Dec | Empty column | not specified | one line: "Nothing to catch up on" / "Nothing live right now" / "Nothing coming up" | Apple TV, iPad |
| 1.14.0 | 18 Dec | Card tint | team colours | the league colour (the front page sends no team colours) | Apple TV, iPad |
| 1.14.0 | 18 Dec | Several sessions of one event | "N sessions" | each session is its own card until the sessions panel (1.15.0) | Apple TV, iPad |
| 1.14.0 | 18 Dec | In-progress recording, Select | not specified | plays from the start, as the Recordings banner does (no From start / Live ask) | Apple TV, iPad |

## 1.15.0 (Apple TV + iPad, 18 Dec): deviations from sport-home/SPEC-sport-home.md (maroge1990/PigTV#406)
| Build | Date | Element | Spec said | Shipped | Platforms affected |
|---|---|---|---|---|---|
| 1.15.0 | 18 Dec | Following scope | followed games | the front page's games to come (the household's sports), followed teams starred; the home's Coming up count stays the card count | Apple TV, iPad |
| 1.15.0 | 18 Dec | Session names (Test days, tennis/UFC broadcasts) | "Order of play" / "Prelims · Main card" | "Day N" when each airing is on its own day, else "Part N" (the feeds carry no session titles); panel heading "Days" (cricket) or "Coverage" | Apple TV, iPad |
| 1.15.0 | 18 Dec | Row sub-line | e.g. "Practice 1 · Oscar Piastri" | the stage and session only (no followed driver's name) | Apple TV, iPad |
| 1.15.0 | 18 Dec | Search hold menu (games) | Record, Choose quality | Watch (live) and Record, as Search's menu had | Apple TV, iPad |
| 1.15.0 | 18 Dec | Sessions panel, press on a set session | cancel with Undo inside the panel | Upcoming closes first, then the cancel starts with its 10 s Undo on the page (the Undo toast cannot show over the pop-up: Codex R1 high) | Apple TV, iPad |
| 1.15.0 | 18 Dec | iPad header | one line | the controls drop below the title when the card is too narrow (portrait) | iPad |

## 1.16.0 (Apple TV + iPad, 19 Dec): deviations from the mock 8–11 descriptions (maroge1990/PigTV#408)
The mock PNGs were not on the build machine: built and checked against the coordinator's written descriptions.
| Build | Date | Element | Spec said | Shipped | Platforms affected |
|---|---|---|---|---|---|
| 1.16.0 | 19 Dec | Stopping a sport (last competition off) | stops following and switches off its team rules, one Undo | stops following only: its team rules stay on but book nothing (dormant) until a competition of the sport is followed again; Undo restores the follow | Apple TV, iPad (server rule: every platform) |
| 1.16.0 | 19 Dec | iPhone "keep the rule after unfollow" | the rule keeps recording every competition | the kept rule is dormant while its maker follows none of the sport (server 1097, SPEC Q2) | iPhone, web |
| 1.16.0 | 19 Dec | Another account's dormant rule | not specified | shown as no rule; Record on takes it over, switched on | Apple TV, iPad |
| 1.16.0 | 19 Dec | Unfollow from the team pop-up | Undo toast in the pop-up | the pop-up closes first, then the 10 s Undo on the page (TV) | Apple TV |
| 1.16.0 | 19 Dec | Add favourite on an older server | one search | the per-sport name picker (no `sportTeamIds`) | Apple TV, iPad |
| 1.16.0 | 19 Dec | Last competition off on an older server | stops the sport | refused while its teams record ("Update the PigTV server…") | Apple TV, iPad |
| 1.16.0 | 19 Dec | A name rule shared by two cards (two ids) | not specified | one setting shown on both cards; Record off on either turns it off | Apple TV, iPad |

## 1.17.0 (Apple TV + iPad, 18 Dec): Recordings › Recorded, deviations from BRIEF-1.17.0 / Mocks 12-18
| Build | Date | Element | Spec said | Shipped | Platforms affected |
|---|---|---|---|---|---|
| 1.17.0 | 18 Dec | Grouping | event = one game or event's parts; series = a programme's episodes | event: same gameId, else (sport only) the same title without its session words ("Practice 1", "Day 2", "Prelims"…) on consecutive days; series: same title on the same channel (no series id in the rows) | Apple TV, iPad |
| 1.17.0 | 18 Dec | Part names | part name (Test days, GP sessions, prelims/main card) | the session words in the title when every part has distinct ones, else "Day N" by distinct days, else the channel, else "Part N" | Apple TV, iPad |
| 1.17.0 | 18 Dec | Series panel | episode title (from guide) or "Episode N"; meta channel · season · N episodes | "Episode N" (the recording rows carry no episode title) and "channel · N episodes" (no season) | Apple TV, iPad |
| 1.17.0 | 18 Dec | Hold menu on a group | Start again / Watched / Delete / Select several | no Start again; Watched / Unwatched and Delete act on every part (Delete with one Undo) | Apple TV, iPad |
| 1.17.0 | 18 Dec | Delete of a recording in progress (Codex R1) | Delete at once with Undo | a tile still recording (or a group with a part still recording) asks "Stop and delete …?" first, naming the capture, then deletes with Undo; Select several cannot choose it; a recording that starts again before the Undo ends is kept | Apple TV, iPad |
| 1.17.0 | 18 Dec | Grouping by title (Codex R1) | — | a recording the server links to a game (gameId) is never grouped by its title with another | Apple TV, iPad |
| 1.17.0 | 18 Dec | Delete of a group made from titles (Codex R2, fix check) | Delete at once with Undo | an event put together by title and days (no one game id) or a series asks first, listing each part (name · channel · day, "Recording now" for a live one), from the hold menu and from Select several's Delete N ("Delete these N recordings?", checked again on confirm: a refresh that changed what is chosen asks again); then deletes with Undo; one game's parts do not ask | Apple TV, iPad |
| 1.17.0 | 18 Dec | Delete on a recording's page or card (Codex R2) | — | one still recording asks "Stop and delete …?" first (the TV page and the iPad card), as the hold menu does | Apple TV, iPad |
| 1.17.0 | 18 Dec | Select several and the filter (Codex R2) | — | only chosen cards still on screen are deleted; a refresh that takes one out of the filtered view unchooses it | Apple TV, iPad |
| 1.17.0 | 18 Dec | Sign out during an Undo (Codex R2) | DESIGN: sent before sign-out | a delete waiting on its toast is committed (logged, then sent) at once, with no wait; one left with no answer stays in the removal log and the session signed in to that account sends it when that flight ends | Apple TV, iPad, iPhone |
| 1.17.0 | 18 Dec | Press with nothing to play yet | play by context | a recording still preparing (or recording with no start to play from) opens its page (TV) or card (iPad) | Apple TV, iPad |
| 1.17.0 | 18 Dec | Filter rows | row › value | a row opens its options in the panel, a choice applies at once and goes back to the rows; Sort: Newest first / Oldest first / A to Z; "In progress" includes recordings still being made; the filter lasts for the app session, also across the tab's home request | Apple TV, iPad |
| 1.17.0 | 18 Dec | Continue watching with a filter | — | hidden while a filter is active or Select several is on (the full grid shows the results) | Apple TV, iPad |
| 1.17.0 | 18 Dec | Hold on the remote | hold opens the menu | a Select release within 1.5 s of the hold is swallowed (the press does not also play) | Apple TV |
| 1.17.0 | 18 Dec | iPad header | today's PigPageHeader (Q5) | the iPad keeps today's top (pig on the tab line, no title row); the section strip and filter pill are the first content line; Downloads › stays at the right | iPad |
| 1.17.0 | 18 Dec | iPad hold menu | Start again / Watched / Delete / Select several | adds Download / Remove download for one finished recording (Remove acts at once with Undo, Q4) | iPad |
| 1.17.0 | 18 Dec | Coming up column | — | gone from the Recorded page; Scheduled N in the strip opens today's Scheduled page (TV) or card (iPad), Recurring N today's rules page | Apple TV, iPad |
| 1.17.0 | 18 Dec | Empty library | keep today's screen, drop the hint | the title and Open the TV Guide under the header; the iPhone keeps its hint line | Apple TV, iPad |

## 1.18.0 (Apple TV + iPad, 18 Dec): Recordings › Scheduled and Recurring, deviations from BRIEF-1.18.0 / Mocks 20-22 (maroge1990/PigTV#415)
| Build | Date | Element | Spec said | Shipped | Platforms affected |
|---|---|---|---|---|---|
| 1.18.0 | 18 Dec | Stop on a recording in progress | Stop keeps today's confirmation (Mark, SPEC Q4, 18 Dec: Stop in progress and Sign out keep a confirmation) | today's Stop on Scheduled had none, so one is added: the pop-up's "Stop recording" turns the card into "Stop recording X?" ("What it has recorded so far is kept.") with Stop recording (focused, as 1.17.0's Stop and delete) / Keep recording; Back or Keep recording changes nothing; once answered it stops at once, no Undo toast. Skip, Cancel and Recurring's Stop recording keep act + Undo. Other Stop places (the Guide's Record pop-up) are unchanged in this build | Apple TV, iPad |
| 1.18.0 | 18 Dec | Booking action words | team/rule booking "Skip this game", one-off "Cancel recording" | a series rule's booking "Skip this episode"; a rule this device can't read "Skip this recording"; a one-game rule's booking reads "One-off" and offers "Cancel recording"; a game waiting for a channel cancels its rule (today's behaviour) | Apple TV, iPad |
| 1.18.0 | 18 Dec | Clash choice | "Record X instead?" reachable from the row's press | the pop-up adds "Record this one instead" under its one action for a booking that loses its clash; it keeps today's "Record X instead?" confirmation | Apple TV, iPad |
| 1.18.0 | 18 Dec | Scheduled by | "Series · New episodes", "One-off", "Team · Arsenal" | adds "Series · Every episode", "Sport · X" (keyword rules) and "From a rule" (a rule this device can't read) | Apple TV, iPad |
| 1.18.0 | 18 Dec | Recurring rows | Sports teams + TV series | only rules that are on; off, dormant and one-game rules are not listed; keyword (sport) rules go under Sports teams with coverage "Every game"; a series recording every episode reads "Every episode" | Apple TV, iPad |
| 1.18.0 | 18 Dec | Next recording | the rule's next booking | the earliest booking it made that is still to come or recording ("Recording now", "Today 3:00 pm", "Tomorrow …", "Mon 14 Dec 3:00 pm"); none: "No upcoming games" / "No new episodes" | Apple TV, iPad |
| 1.18.0 | 18 Dec | Scheduled N | count of bookings | every row Scheduled shows (recording now and games waiting for a channel included). A booking's own action (Skip, Cancel, or Stop on one recording now) hides only that booking during its Undo. Recurring's "Stop recording X games / this series" hides that rule's bookings still to start (and drops them from Scheduled N) during its Undo and, once confirmed, until the schedules are read again; one recording now stays (Codex R1) | Apple TV, iPad |
| 1.18.0 | 18 Dec | Day headings | Today / Tomorrow / Weekday D Month | a booking that started before today (recording now) sits under Today | Apple TV, iPad |
| 1.18.0 | 18 Dec | Column heads | columns Start, art, Programme, Channel, Scheduled by (Recurring: Recording rule / Coverage / Next recording) | shown once above each list | Apple TV, iPad |
| 1.18.0 | 18 Dec | Needs attention | — (not in the mocks) | no longer shown on the TV and iPad (the old Scheduled page and card are retired); the iPhone keeps it; follow-up maroge1990/PigTV#416 | Apple TV, iPad |
| 1.18.0 | 18 Dec | iPad Scheduled | — | the section shows in the page's place, as on the TV; 1.17.0's Scheduled card is gone | iPad |
| 1.18.0 | 18 Dec | Cancel sent after its Undo (Codex R1, R2, fix checks; high) | DELETE /api/recordings/scheduled/:id | `POST /api/recordings/scheduled/:id/cancel` (server C-M "Cancel only", additive, flag `recordingCancelOnly`): one that failed or was missed during the Undo (or before a replay) answers 409 "That recording has already ended." and nothing is deleted; the row comes back with those words. A server without the route (older or rolled back) answers 404 and nothing changes: "Update PigTV on the server to cancel recordings from here." Needs attention's Delete keeps the DELETE | Apple TV, iPad, iPhone |
| 1.18.0 | 18 Dec | Record this one instead while another change is sent (Codex R1) | — | the confirmed choice waits for that change, then goes only if the booking still loses its clash, else says "That recording no longer clashes, or has started or gone." It goes to `POST .../choose/checked` with the winners the question showed (`{ beatenBy }`, flag `recordingChooseChecked`); if they changed on this device or on the server, nothing is chosen: "That clash has changed. Look at it again, then choose." A server without the route chooses nothing: "Update PigTV on the server to choose between clashing recordings from here." (Codex R2 + fix checks; the iPhone's confirmation too) | Apple TV, iPad, iPhone |

## 1.18.1 (Apple TV + iPad, 18 Dec): fixes, deviations (maroge1990/PigTV#418)
| Build | Date | Element | Spec said | Shipped | Platforms affected |
|---|---|---|---|---|---|
| 1.18.1 | 18 Dec | Quality with a single feed (#399 item 4) | Q6 A: a single feed is not a choice: show the quality only, no focus, no list | the TV live sport card keeps Quality in its place showing the quality; the remote passes over it and Select does nothing (a remote on it when the game drops to one feed moves to the nearest button, left first). The iPad circle shows the quality and is disabled. The Sport hold menu already leaves out Choose quality with one feed | Apple TV, iPad |
| 1.18.1 | 18 Dec | Guide day chip (#393) | the chip follows the grid's visible start | the header's day and Jump to's day follow it too. A day the loaded data does not reach yet leaves the grid at the edge of the data, and the grid moves on to it once that data arrives (any other move drops the wait) | Apple TV, iPad |
| 1.18.1 | 18 Dec | Top bar under a pop-up (#402) | S16: the tab bar blurs like the page, no frost | while a hosted pop-up is up, a picture of the system tab bar stands in for it inside the blurred page; under Reduce Transparency the bar stays under the solid dim, unblurred | iPad |
| 1.18.1 | 19 Dec | Guide jump beyond the loaded data (#393, Codex review) | the chip follows the grid's visible start | a jump asks for its day: the Guide's day, its loaded edge and its rows change together when the first page arrives, and the chip changes once the grid has moved there (never at the start of the move). A slow or failed load leaves the old day on screen; Try again, the launch's recovery and a freshness pass ask for the jumped-to day again | Apple TV, iPad |
| 1.18.1 | 19 Dec | Top bar while turning with a pop-up up (#402, Codex review) | S16: the tab bar blurs like the page | a turn or resize brings the real bar back at once (sharp under the scrim, as before #402) and pictures it again once the new layout has settled | iPad |

## 1.21.0 (Apple TV + iPad, 21 Dec): Mark's 1.20.1 findings, deviations (maroge1990/PigTV#451 #458 #459 #460 #461 #462 #463 #464 #465)
| Build | Date | Element | Spec said | Shipped | Platforms affected |
|---|---|---|---|---|---|
| 1.21.0 | 21 Dec | Sport list filter pill (#451) | the TV pill a plain S5 button opening the app's own choice list (the other TV pickers' list, ✓ on the chosen row); words "Sport" / "League" / "Team" at rest, the value once chosen | the app had no shared choice list (each TV picker draws its own card), so the pill opens a new narrow card built from the Recordings pop-ups' rows (`RecordedRowStyle`, ✓ at the right), its "All …" row first; the order filter's card is titled "Sort" (the Recordings filter's word). The iPad keeps the system Menu with the same words | Apple TV, iPad |
| 1.21.0 | 21 Dec | Logo contrast (#459) | every team badge judged on its own surface; light appearance prefers ESPN's light-background logo where the server has one | every badge is judged (Coming up rows, live rows, iPad tiles, the sessions panel, phone and cricket cards, the players); the server sends no light-background logo (only the dark one, #425), so in light appearance a light crest gets the dark backing instead | Apple TV, iPad, iPhone |
| 1.21.0 | 21 Dec | Recordings cards (#460, Board H, H1) | the Sport hub's card at hub size, three across; Continue watching sideways with a fourth peeking; Library three columns, rows peeking below; Watched full colour, full bar | as decided. The card's top right is the length (the hub's), so the Library no longer shows the recording's day; a recording now shows the red "Recording" with the rose dot; a group "N parts" / "N episodes" with the parts' average watched; a programme the hub's plain card (title, channel, its art in the logo's slot) | Apple TV, iPad |
| 1.21.0 | 21 Dec | My sports tiles (#461) | no switch on the tiles; an unfollowed sport faded | as decided; VoiceOver still reads "On" / "Off" (the switch's words, which the UI tests read) | Apple TV, iPad |
| 1.21.0 | 21 Dec | Lifted sport tile (#462) | the focus ring is the lifted tile's only ring; the lift adds shadow and raise | Apple TV as decided; the iPad has no focus ring, so its lifted tile keeps the rose ring as its lift cue | Apple TV |
| web | 23 Dec | Web Recordings (web-design/SPEC-web.md) | the iPad's Recorded, Scheduled and Recurring; the iPhone's below 768 px | as decided. Not on a board, chosen in the build: "⋯" shows on hover and focus, always on touch, and with a right click; the reason a recording failed or is partial is in its pop-up; a game waiting for a channel is listed under Scheduled as "Waiting for a channel"; the series pop-up keeps "New episodes only"; an event is one card a session (rows name an event only with a game id). Gone: the page's own title search (Search finds recordings), file sizes, the search-for-breaks tags (a notice says how it ended) | web |
| web | 23 Dec | Web Search (web-design/SPEC-web.md) | the iPad's page; the iPhone's below 768 px | as decided. Not on a board, chosen in the build: a team's row opens its Settings pop-up; "⋯" as on Recordings' cards (none on a team); on a phone the start or the length goes under the title; no result leaves "All 0" (T15) | web |
| web | 23 Dec | Web pop-ups (web-design/SPEC-web.md) | one look for every pop-up; Record is Quality, Extra time and one button | as decided. Not on a board, chosen in the build: Save changes appears once something changed; the programme pop-up's rows (Extra time, Record, the two every-episode rows, Watch now); Favourite is a switch in the channel's pop-up; Quality names the channel while its quality is unknown; no Cancel anywhere, and the × shows only for the keyboard. Gone from the web with Q5: Record every game of a whole league | web |
| 1.21.0 | 21 Dec | Favourite with no team logo (#463) | the competition's logo (F1), then line art | the server's follows carry `competitionLogo` (server 3.16.0, C-R); a group (Internationals, cricket) lends only the follow's own game's logo | Apple TV, iPad |
| 1.21.0 | 21 Dec | iPad player Live games rows (#464) | as the TV switcher's rows (live-switcher-rows B): both badges, short names and score, league only | one line as the TV's game peek: home badge, "short name score short name", away badge, the league under it; "v" while a score is withheld. No follow star or possession dot (the TV's open row has them) | iPad |
| 1.21.0 | 21 Dec | Sport hub Catch up card still recording (#465, Mark 20 Dec) | the Recordings page's in-progress look and its Watch from start / Watch from live choice | as the Recordings page: the red "Recording" with the rose dot; the press asks on the Apple TV and the iPad (the Watch card with the two rows); the iPhone still plays from the start | Apple TV, iPad |
| 1.21.0 | 21 Dec | Top bar under a pop-up (#402) | no grey bar on the iPad | the host finds the tab bar from the page (then every window) and hides it once per pop-up stack; the page colour stands behind the blurred page up to the status bar. Not proven on a device: stays open for Mark's iPad screenshot and a paired-device run of `IPadPopUpMotionUITests` | iPad |
