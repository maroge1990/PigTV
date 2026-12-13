# PigTV parity ledger: Apple TV first, then iPhone, iPad, web

Created 12 Dec 2026 from the specs (paths relative to /mnt/project-files/). Apple TV leads; every element below is
something changed or decided that the other platforms must either match or be recorded as N/A.
**Status words:** done / partly / not started / N/A (decided as not applying). "Spec'd" = decided but unbuilt.
**Status basis:** the specs' own words, 12 Dec 2026. Nothing here is checked against code; the build threads confirm when they ship.

**Builds:** 1.1.0 = shipped (TestFlight 410, server 1024). 1.2.0 Guide categories (shipped on Apple TV, TestFlight 411), 1.3.0 players (shipped on Apple TV, TestFlight 412, server 1029), 1.3.1 fixes, 1.4.0 Sport home design = queued in that order.
**Apple TV key:** shipped = in 1.1.0; queued = spec'd for the named build, not built.
**iPad note:** iPad landscape reuses the Apple TV Sport page, so Sport items follow it automatically once built there (still needs a check).

## Rules for build threads
When a build ships, append under "Deviations log" (bottom) anything that differs from its spec, and flip the status cells in the tables.
Also add any new element the build touched that is not listed.

---

## A. App-wide standards (sport-pages-review/app-standards.md, N-RULES-VERDICT.md)

| # | Element | Source / build | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|---|
| S1 | Live = red dot + red text, no "LIVE" badges anywhere | round 49 | spec'd (Sport build, 504/510 era) | to audit: Sport rows' red LIVE, banner live tiles | same | web search `.search-badge-live`; web Sport already complies | sport-pages-review/round49/ |
| S2 | Off-screen peeks narrow (28 px), dimmed 45 % | round 49 | spec'd | follow-card peeks: not started | not started | N/A (no peeks) | round49/ |
| S3 | Sport chips keep league colours; red = live only | round 49 | kept | kept | kept | kept | round49/ |
| S4 | Follow = pink fill/tint + ★ after the name, no outline | round 49 | spec'd | cards and rows: not started (rows partly) | not started | DESIGN.md D-43/D-84 still say outline: not started | round49/ |
| S5 | tvOS buttons translucent white at rest, rose only focused (PigPrimaryButtonStyle) | round 49 | spec'd | N/A (touch keeps one rose button) | N/A | N/A | round49/ |
| S6 | Text on coloured banners solid white | round 49 | spec'd | to audit | to audit | to audit | round49/ |
| S7 | Only focus draws a ring; state via fill, dots, stars | round 49 | spec'd | iPad "pink outline selection" becomes rose tint: not started | same | check hover outlines | round49/ |
| S8 | Spare height becomes even section gaps | round 49 | spec'd | N/A | follows TV | not started | round49/ |
| S9 | Favourite channels wear tint + ★ | round 54 | spec'd | not started | not started | not started | N-RULES-VERDICT.md |
| S10 | TV player pills rose when focused | round 54 | shipped 1.3.0 | N/A | N/A | N/A | player-review/round2/PFinal.png |
| S11 | Nav rows show the open item with rose tint; list choices use ✓ | round 54 | spec'd | not started | not started | not started | N-RULES-VERDICT.md |
| S12 | Translucent fill 10 % white dark / 6 % black light (player rest fill is 18 % today) | round 54 | spec'd; 1.3.0 uses 18 % in buttons: confirm | not started | not started | not started | — |
| S13 | Web Guide copies the TV: rose now-pill, darker elapsed part | round 54 | N/A (is the source) | N/A | N/A | not started | N-RULES-VERDICT.md |
| S14 | Any list of games (incl. the player's) uses the Sport game row | round 54 | shipped 1.3.0 (player) | not started | not started | not started | player-review/round2/PAgreed2.png |
| S15 | Unavailable channel = grey dot + words | round 54 | spec'd | not started | not started | not started | N-RULES-VERDICT.md |
| R | Recording dots rose (ring/filled/half), not red | consistency rules | spec'd | not started | not started | web Sport `.rmark` + DESIGN.md say red: not started | consistency-rules.md |
| St | Standing rule: visual cues over words, no hint text (12 Dec) | Mark 12 Dec | applies to all new screens; BUILD2 §5 hint line "Hold Select…" is superseded | apply when each screen is mocked | same | same | — |

## B. TV Guide, Recordings, Settings rules N1–N12 (tv-pages-review/TV-TABS-DECISIONS.md)
Tentative rules; the Sport build's verdicts in sport-build/N-RULES-VERDICT.md win (N1, N3, N6, N9, N11, N12 changed; none dropped).

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| F1 | Header: pig 66 + Sport-style header on tab roots. **Superseded in 1.1.0 by D2/D3: no header row, pig in the corner.** | superseded | unchanged | unchanged | unchanged | tv-pages-review/round53/ |
| F2 | Guide: display-only details panel above the grid (x 1270–1840) | 1.2.0 restyles (C8/C10) | N/A (not mocked) | not mocked | not mocked | round53/R53F2* |
| F3 | Guide time: day strip chips (Now, Tonight, Tomorrow…), rec dots (REMOVED 1.4.2: labels only) | 1.2.0 (C8: one-line chips 206x62) | not mocked | not mocked | not mocked | GC7Symmetry.png |
| F4 | Recordings: 116 pt two-line rows, 2 columns, status column, rec mark top-right, "All N ›", banner hero | shipped 1.1.0 (hero at y 140) | not mocked | not mocked | not mocked | round53/R53F4* |
| F5 | Settings: summary on focus, Select opens | shipped | N/A | N/A | N/A | round53/R53F5* |
| F6 | Record page: centred card, rose-tint chosen option, no Cancel on TV | shipped | N/A (Cancel stays on touch) | N/A | N/A | round53/R53F6* |
| N2 | Sentence case, no tracking, no capital labels | spec'd | to audit | to audit | to audit | — |
| N7 | Red only while on air; future "live" flag = grey, no dot | spec'd | to audit | to audit | to audit | — |
| N9 | State in status column, never a pill after a title | spec'd | to audit | to audit | to audit | — |
| N10 | One TV button size: 26 semibold, 56 high | spec'd | N/A | N/A | N/A | — |
| N11 | Empty/error states = hero-slot card (title, one line, one button) | spec'd | not started | not started | not started | AgreedStTV*.png |
| N3/N4/N5/N8/N12 | Row heights, arrival focus, no drawn Back, one route per action, nothing twice | TV-specific | N/A mostly; N8/N12 check on touch | check | check | — |
| UHD/SD | Badges neutral (white 10 % fill), not solid rose | spec'd | not started | not started | not started | TV-TABS-DECISIONS.md |

## C. 1.1.0 (build 2 design, shipped on Apple TV) — sport-504/build2/BUILD2-SPEC.md

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| D1 | Sport home sections rule 48: live sports first, then qualifying (live or within 12 h) in priority order, rest in More with next date, max 4. **All platforms.** | shipped (server `sportFront` order) | server order: done by server; client check not started | follows | server order: web check not started | Q1Order.png |
| D2 | No page header row on main pages; content at y 140 | shipped | N/A (unchanged) | N/A | N/A | — |
| D3/D4 | Pig in the top-left corner (PigCornerMark); splash lands on it | shipped | N/A | N/A | N/A | — |
| D5 | Search is its own tab (Sport · Guide · Recordings · Search · Settings) | shipped | iPhone has its own search: N/A | N/A | web keeps top-bar search | Q5Search.png |
| D6 | Sport home games: one taller row, live first, divider, then starting soon; tiles 170 | shipped | not started | follows TV (check) | N/A | Q3Rows.png |
| D7 | Scores control removed from Sport home; Settings › Sport › Scores only | shipped | remove the Scores pill if present: not started | follows | remove if present: not started | Q4Scores.png (superseded) |
| D8 | Search tab: keyboard, filter pills with counts, ranked 84 rows, recents | shipped | N/A | N/A | optional later: pills on web results | Q5Search.png |
| D9/D12 | Banner carousel = one strip of solid cards moved as one piece | shipped | not started | iPad keeps swipe: check solid-card feel | N/A | motion/M2Banner.* |
| D10/D14 | Reorder sports on TV Settings: hold Select, Up/Down, Select drops, Menu cancels | shipped (hint line superseded by standing rule) | iPhone already has sport-order API: N/A | N/A | N/A | motion/M4Reorder.* |
| D11 | Tab switches: full-page push, 0.5 s; pig/bar/background still | shipped | N/A | N/A | N/A | motion/M1Nav.* |
| D13 | Tile focus lift in place — **replaced by 1.4.0 D1 on Sport home** | superseded | N/A | N/A | N/A | motion/M3Tiles.* |
| Srch | Search tab filter pills (All/Teams/Games/Recordings/Channels) | shipped | not started | N/A | optional | Q5Search.png |

## D. 1.2.0 Guide categories — guide-categories/SPEC.md (shipped on Apple TV, TestFlight 1.2.0 (411) from tf/535, server 1025-1028)

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| C1 | Hide = hide from my Guide (Search/Sport/favourites/recordings ignore it) | shipped | menu picker reads hidden set: not started | not started | not started | round1/GC1Remove.png |
| C2 | Per-account, synced to all devices (server table + `PUT /api/me/guide-categories`) | shipped (server + TV) | server serves it; client not started | same | same | GC2Whose.png |
| C3 | TV only shows/hides; adding stays web admin Sources | shipped | same | same | admin unchanged | GC3Add.png |
| C4 | Category button + list card replaces the pill line | shipped | keeps Menu picker (+ "Edit categories…" at bottom): not mocked | Category button + popover: not mocked | not mocked | GC4Look.png |
| C5 | Settings › TV Guide › Categories page; "Edit categories…" jumps to it | shipped | not mocked | not mocked | web account settings beside Sport: not mocked | GC5Where.png |
| C6 | Full reorder (hold Select); All and Favourites stay first | shipped | not mocked (touch drag) | not mocked | not mocked | GC6Order.png |
| C8 | Top band: two equal halves, rows 62 high, grid from 374 | shipped | N/A | N/A | N/A | round2/GC7Symmetry.png |
| C10 | Details panel = artwork + story (16:9 fill, 3:4 poster over blurred copy, logo tile fallback) | shipped | not mocked | not mocked | web Guide not mocked | round2/GC9Content.png, GCArtExamples.png |
| C9 | No hint text on these screens | shipped | — | — | — | — |
| Fil | Stored guide filter falls back to All when its category is hidden | shipped | on every device | same | same | — |
| Dup | "Sport" chip: one row after Favourites, members not listed twice | shipped | check | check | check | — |
| Agreed | Agreed screens | — | — | — | — | guide-categories/agreed/GCBoardAgreed.png |

## E. 1.3.0 Players — player-review/SPEC.md (shipped on Apple TV, TestFlight 1.3.0 (412) from tf/536, server 1029)

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| P-D1 | Switcher: short stack bottom-left, ring + lift cursor, one peek each side (scores on game peeks if Scores on) | shipped | not mocked | not mocked | not mocked | round1/PQ1bSwitch.png |
| P-D2 | Sport player: only "Live games" + "This game"; Live TV: channel stack; Recordings: none | shipped | not mocked | not mocked | not mocked | round2/PAgreed2.png |
| P-D3 | 3 rows (open question: 5 when many live) — Mark: always 3 | shipped | — | — | — | — |
| P-D4 | Liquid Glass surfaces (regular/clear), no black fades | shipped (tvOS 26 `glassEffect`) | iOS 17 target: materials fallback via PigBackDeploy; not mocked | not mocked | web: not mocked | round1/PQ2Glass.png |
| P-D5 | Info card sport/general/recordings versions, 290 high, shared grid | shipped | not mocked | not mocked | not mocked | round2/PFinal.png, FinalInfo*.png |
| P-D6 | Apple-style FF/RW + scrub thumbnails; extras: auto-skip, Go to live | shipped | iOS drags its own bar; gets thumbnails later: not started | same | not started | round1/PQ3Scrub.png |
| P-D7 | Switcher motion: rises from bottom; sections push sideways | shipped | N/A | N/A | N/A | round2/PQ4Motion.png |
| Rem | Remote map: Down = info card (Mark's pick), Up = switcher | shipped | N/A | N/A | N/A | — |
| Thumb | Server recording thumbnail strips (made on finish; old ones on first play) + CLIENT-CONTRACT | shipped (server 1029) | consumes later | consumes later | consumes later | — |
| Rec | Recordings buttons/layout and spoiler "v" slot | shipped | not mocked | not mocked | not mocked | PFinal.png |

## F. 1.3.1 fixes — testflight-110/FIXES-1.3.1.md (queued, Apple TV unless noted)

| # | Fix | Apple TV | iPhone | iPad | Web |
|---|---|---|---|---|---|
| F1 | Recordings team-logo discs fit the 116 row (disc 44) | queued | check Recordings rows | check | check |
| F2 | Recording `teams[{name,logo}]` from the server (missing Real Madrid logo) | queued (server+client) | benefits via server: client use not started | same | same |
| F3 | Sport buttons show "Next …" when sport is in `sections` | queued | check the same chip logic | follows | check |
| F4 | Cricket live count uses same associates filter as the row (server predicate) | queued (server) | gets it free | gets it free | gets it free |
| F5 | Scores shown on followed cricket game; current innings at rest | queued | check `miniScores` equivalent | follows | check |
| F6 | "All games" columns evenly spaced (570·25·570·25·570) | queued | N/A | padLandscape also | N/A |
| F7 | Search: Select on a team toggles follow; following a team follows its league | queued | check behaviour | check | check |
| F8 | Top-nav ~0.5 s delay measured before fixing | queued | N/A | N/A | N/A |
| F9 | Settings menu above top nav (reproduce first) | queued | N/A | N/A | N/A |

## G. 1.4.0 Sport home design — testflight-110/SPEC-1.4.0.md (pushed 12 Dec 22:55Z: app 1.4.0 (552) tf/552, server 1039; Xcode Cloud passed, TestFlight release 23:45Z)

| # | Element | Apple TV | iPhone | iPad | Web | Board |
|---|---|---|---|---|---|---|
| T1 | Game tiles open in place on focus (580 wide); at rest time/clock + coloured competition badge; day only via divider; replaces 1.1.0 D13 | queued | not started | follows TV | N/A (web unchanged) | testflight-110/T1Tiles.png |
| Badge | Competition badge 34 pt, 19 heavy, button colour | queued (check on real TV) | not started | follows | N/A | T3Badge.png |
| D2 | Banner event wording: "v / at North Melbourne" over "when · where"; competition only if not the usual league | queued | **decided: same wording on iPhone** | **same on iPad** | **web unchanged** | T2Banner.png |
| D3 | Banner hero names the stage ("Round 20 · …"); cups/finals only on open tile | queued | same wording on iPhone | same on iPad | web unchanged | T2Banner.png |
| Srv | Banner events gain `opponent`, `homeAway`, `stage` (CLIENT-CONTRACT C-Z + golden) | queued (server) | consumed by iPhone | consumed by iPad | web ignores | — |
| Clip | Open tile clipped; side column tied to width change (504 item 36) | queued | N/A | follows | N/A | — |

---

## Open parity gaps with no mock yet (need Mark's design pass before building)
1. iPhone/iPad/web Guide category management and picker (D: C4/C5/C6).
2. iPad/iPhone/web player redesign (E).
3. iPhone/web Recordings (round 53 F4).
4. Web Guide copying the TV (S13) and rose recording dots.
5. S1/S4/S7 audits on iPhone/iPad/web (search for "LIVE" strings, pink outlines).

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

### 1.4.1 (collecting, 12 Dec; testflight-141/FIXES.md)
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
