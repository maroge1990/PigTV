# Record pop-up on iPad = the Apple TV design (spec, 15 Dec 2026)

Mark (15 Dec 04:13Z): "the appleTV design should carry across to ipad". No options round. Board of today:
RP1Compare.png (this folder). Code read at PigTV-Swift main f788417 (1.11.0), `PigTV/RecordPage.swift`.
Ships in 1.12.1 (the iPad fixes build after 1.11.1 and the Apple TV 1.12.0) (1.11.1 already brings the shared overlay host, fade-and-grow motion and
the S16 backdrop: POPUP-MOTION-SPEC.md). iPhone is out of scope: it keeps its own design (`compact`, Mark's iPhone design)
until the iPhone parity build decides it. Add a row to docs/PARITY.md when it ships.

## What changes on iPad (touch translation of the tvOS branch, R5 / round 53 F6 A)
1. **Card hugs its content**, centred in the 1.11.1 pop-up overlay (`Metrics.centred = true` on iPad), no fixed
   form-sheet height, no empty lower half. Drop `presentationSizing(.form)` for the iPad (`SheetSize`). The card draws
   its own surface (`cardFill = pigSurface`, radius `PigRadius.hero`), as the TV does. Width: keep 600 pt content max;
   in a short landscape window the card scrolls inside itself rather than growing past the screen.
2. **Kicker**: the word "Record" in sentence case, rose (`pigAccentText`), no tracking: `kicker(league:)` and
   `kickerTracking` lose their `#if os(tvOS)` split on iPad.
3. **Date line**: the league leads it ("NRL · Today · 7:50 am – 9:50 am"), as on TV (`metaLine` `leads` true on iPad).
4. **What to record**: pills, not the segmented control. One width (`PigOneWidthRow`), chosen = rose tint
   (`pigSelection`) with rose bold words, others the resting translucent fill (`pigFillSecondary`). Touch: press
   feedback only (no focus fill), hit target ≥ 44 pt. Labels as today (`RecordPlan.title`, full words, not short).
5. **Four choices (a game)**: never cut a pill's words. When the widest label does not fit its share of the row, the
   pills go two per row (2 × 2), still one width, centred. Same rule on Apple TV (it cuts them today: "Every Pant…").
6. **Channel / Extra time rows**: filled group (`pigRaised`), no border, no chevrons (`groupBorder = false`,
   `chevrons = false`). The row still highlights on press and opens its page inside the card (unchanged).
7. **Buttons**: one centred Record button, words only, label following the chosen pill (`primaryTitle`), no
   `record.circle` / `checkmark.circle` icon. **No Cancel button**: tapping outside the card closes it (the 1.11.1
   overlay), as Back does on TV. Set to record: Done and Cancel/Stop recording, one width, side by side (as TV).
   Busy: the spinner beside the buttons, as TV.
8. **Sub-pages** (Channel, Extra time): keep the touch Back button at the top (TV shows a non-focusable "‹ title" line
   because Menu is Back). Their rows take the TV look (no dividers on the channel list, chosen row rose, `optionNameColor`).
9. Sizes stay touch sizes (title3 heavy title, 44 pt badges, body rows); only the look and structure follow the TV.

## Accessibility
- VoiceOver: the card stays one modal container; "Close" escape (two-finger Z) and a hardware Esc/Cmd-. close it,
  since Cancel goes. Pills keep `.isSelected`. Record keeps `record.schedule`; remove `record.close` from UI tests.

## Tests (T1–T3)
- Unit: `kicker(league:)` = "Record" on iOS (iPad idiom); meta line leads with the league; `primaryTitle` unchanged.
- Layout: four-pill row switches to 2 × 2 when the widest label exceeds its share (iPad and tvOS), no truncation.
- Source check: no `presentationSizing(.form)` / Cancel button on the iPad record card.
- UI (iPad 13" + 11", both orientations; Apple TV for the pill rule): programme, game with 4 choices, Change recording;
  before/after screenshots against RP1Compare.png's TV column.

## Device steps (T5)
1. iPad: Record a future programme from the Guide: centred card that fits its content, rose "Record" kicker, pills.
2. Record a game: four choices show in full (two rows), Record label follows the pill, no Cancel; tap outside closes.
3. Open Channel and Extra time: they open inside the card; Back returns.
4. Apple TV: a game with four choices shows full pill names.

## Changes 15 Dec 2026 (Mark, Apple TV 1.12.0 round; apply to the iPad here too)
- S17 Quality, not channel: the "Channel" row is **Quality** (quality main, channel name under it) and its page lists one row
  per feed, quality first. See /mnt/project-files/apple-tv-1120/SPEC-1.12.0.md item 12, board QEQuality.png.
- A GAME's record pop-up has no plan pills (no This game / Every <team> game / Every <league> game): header, Quality,
  Extra time, one Record button. "Every game of a followed team" lives only in Settings › Sport (Q5 A + Q5b C: the team row toggles a rose mark;
  iPad too). Quality row opens the ✓ list (Q6 A). See apple-tv-1120/SPEC-1.12.0.md item 12. Shows keep their three choices (This programme / Every new episode / Every episode). Item 5's
  2 x 2 rule then only matters if a show's labels ever overflow.
