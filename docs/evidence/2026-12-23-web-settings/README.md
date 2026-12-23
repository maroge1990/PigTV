# Web Settings: one menu, Status inside it, tabs in one pill (23 Dec 2026)

Chromium against a server with made-up channels, games and providers; no real provider was used.

- `wide.jpg` (1440 x 900): before (Settings with its tab strip); after: a viewer's Settings in the light theme, Status dark, Status light.
- `phone.jpg` (390 x 844): before (Live TV with the menu button); after: the menu, Status, TV Guide categories.
- Checks: typecheck, `verify-build.sh`, the 957 tests of the 119 files the change needs (speed budgets off: not run here).
- Not run here: Safari, the MacBook gate.

**Settings › Sport as tiles** (the next commit). `sport.jpg`: before (light); after: the page, a sport's pop-up, Add favourite (light).
In Chromium with the keyboard and the mouse: follow and Undo, Earlier and Later, a dragged tile, Score delay, unfollow in the
pop-up; the focus stays on the control used. The related tests pass (965, one speed test skipped).
