# Web Settings: one menu, Status inside it, tabs in one pill (23 Dec 2026)

Chromium against a server with made-up channels, games and providers; no real provider was used.

- `wide.jpg` (1440 x 900): before (Settings with its tab strip); after: a viewer's Settings in the light theme, Status dark, Status light.
- `phone.jpg` (390 x 844): before (Live TV with the menu button); after: the menu, Status, TV Guide categories.
- Checks: typecheck, `verify-build.sh`, the 957 tests of the 119 files the change needs (speed budgets off: not run here).
- Not run here: Safari, the MacBook gate.

**Settings › Sport as tiles** (the next commit). `sport.jpg`: before (light); after: the page, a sport's pop-up, Add favourite (light).
In Chromium with the keyboard and the mouse: follow and Undo, Earlier and Later, a dragged tile, Score delay, unfollow in the
pop-up; the focus stays on the control used. The related tests pass (965, one speed test skipped).

**The options that stay, move or go** (Mark's review of 22 Dec). `options.jpg`: Playback with its two switches; Providers with
the sync interval and User-Agent (light); Status with the backups in view and Notifications below. Also looked at: Recording, the
details with Detected hardware, and Playback, Providers, Recording and Status at 390 px. The first look found every page after
Playback hidden (a closing tag lost in the move); fixed, and `test/web-settings-options.test.js` now checks that the pages sit side by side.
