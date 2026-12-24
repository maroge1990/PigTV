# 1.28.0, Players: the patches in order

Mark picked the glass on 24 Dec, 12:14 pm: **B, a little darker** (board app-review/choices/PlayerGlass.png). It is in 0002: panel 0.45. The pill is 0.55, not the board's 0.45, so that Close and Picture in Picture read over a white picture (clear glass adds no dark of its own); Mark is told.

Base: 1.27.0's code (1.26.0 + recordings-127). Apply 0001 to 0003 in order; they apply there without conflicts.

| Patch | From | What changes |
|---|---|---|
| 0001 | queued 0020 | Record is off after a rewind into an earlier programme (the iPad's rule, on every device), and the card names the programme on screen. While it waits, Record is drawn faint, on the iPad too: tell Mark |
| 0002 | look 0006 | The players' look: darker plates under the info card, lists and pills; one card for every screen without a picture (error, another device watching, a recording in the way, resume); a star for favourites, no heart; words alone on pills; "Start again"; no Close player button on the Apple TV (Menu closes); the iPad's live game buttons in the Apple TV's order, Live games last (Mark, 23 Dec); no second quality badge beside the Quality button |
| 0003 | look 0020, Sport | The motorsport badge is a wheel with spokes. A separate commit; its file is in PlayerUI but only Sport's badge uses it. Leave it out if you want 1.28.0 to be players only |

## Pictures: what to look at
- Over a bright picture: the info card's words and the red clock can be read. The plate strengths are Mark's pick, seen on simulators over three photos.
- Error, another device watching, a recording in the way, resume: one card in the tuning card's look, buttons at one width.
- Apple TV: those cards have no Close player; Menu closes them, also when the card has no button. `BrandDepthUITests` checks that no Close player is there.
- Lists: the row in focus grows from its centre and its tick stays put.
- iPad, live game: Record, Quality, tracks, last channel, Live games.
- A team without a logo on the tuning card shows its code, as the player's card does.
- Motorsport badge, dark and light.

## What ran
GitHub run 51455410381, with every remaining area on top of 1.27.0's code: compiles for tvOS and iOS; every unit test passed (Apple TV 2,322; iPad 2,271, 33 skipped). These three patches without the other areas compiled for both too (run 51465066488, before the glass values and their test changed). The changed test and the brand rules: see the run on compile/look-players-1. No screen tests or pictures: those are the MacBook's.

## Reviews
- 0001: Codex signed off (with the queued series).
- 0002: Codex, with the other area patches; no high left.
- 0003: not reviewed by Codex; a drawing and its test.
