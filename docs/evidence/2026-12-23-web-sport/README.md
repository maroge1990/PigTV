# Web Sport: Catch up, Live now, Coming up (23 Dec 2026)

Chromium against a server with made-up games and recordings; no real provider was used.

- `wide.jpg` (1440 x 900): dark, light, scores hidden, a live game's menu, Upcoming, All live games, a race weekend's sessions.
- `phone.jpg` (390 x 844): the page, the record window, Upcoming.
- Driven with a real mouse: Quality; Record, Cancel recording and its Undo; sessions recorded and taken off again; Record when
  it's listed, and Don't record it; Resume or Start again; hiding scores with All live games open (they go at once); an old sport
  page's address opens the page. No page errors. Also looked at in 1280 x 800, 1600 x 1100 and 834 x 1112.
- Not run here: a live game playing from the page (the made-up server has no such channel), Safari, Firefox, a real phone, the
  MacBook gate.

First review (Opus, 23 Dec), fixed, each with a test that failed before: a race session pressed twice was recorded and cancelled
again, and its ring stayed after a cancel (`web-sport-home`); Enter held on a card or a pop-up row pressed it over and over
(`web-navigation`, `web-sport-home`); a Test on one channel could not have its second day recorded (`web-sport-home`).
