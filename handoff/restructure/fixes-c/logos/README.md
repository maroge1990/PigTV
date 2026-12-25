# Team logos on light pages (#673), Mark's pick A "Right logo for the page" (written 25 Dec 2026, to go out after 1.35.0)

Two separate changes. **The server goes out first.** Without it the app shows today's logos, so the order can't break anything.

## Server
Branch `claude/project-thread-2man1x`, two commits on 4.27.0 (2080e0ee): 7eb793b1 and e90486bd. No build or version number: set when joined.
- `GET /api/logo/<key>?on=light` (alone or with `size`) answers ESPN's light-background version of a team logo; the same logo where there
  is one version; 502, never the dark one, when the light one can't be had. Flag `logoOnLight` in `/api/info`.
- This replaces "send both logos" in the issue: no payload changes, and it also covers saved teams and old recordings.
- Checks: new `test/logo-on-light.test.js` (fails on 4.27.0), typecheck, `verify-build.sh`, and the tests the change picks. Failures there
  are this cloud machine's: the ffmpeg preview pictures, tests that need a user other than root, and four in recording-game-link fail the same
  on 4.27.0 without this change; the guide speed test fails under load and passes alone, with and without it.

## App
`app/0001`, on the planned 1.35.0 code (tree 0f9d29cb: 1.34.0 as in BASE.md, then notifications/patches-1.34.0-fixes,
sport-app-audit/fixes-2/on-1.34.0, app-player-audit/runway, app-settings-rest-audit/on-1.34.0). No build or version number.
- `SportBadge` asks for the light version on a light card when the server has the flag; falls back to the plain logo if that fails.
  Dark appearance, the player and cards in their teams' colours are unchanged. A switch of appearance keeps the logo drawn meanwhile.
- First GitHub run (26 Dec, 1 am Melbourne): compiles on iPhone and Apple TV; one test failed, `testOnlyALightCardTakesTheLightPageLogo`. A real fault, older
  than this patch: `SportBadge.leagueCard` read its colours in the device's appearance, not the card's. Fixed in the patch. Second run (26 Dec, 3:40 am): all tests pass on iPhone 17e, iPad and Apple TV.
- Tests to run first: `CacheTests`, `PigLogoContrastTests`, `ChannelArtworkTests` (its new badge test reads
  pixels from a window: run on iPhone 17e and Apple TV). Shared code changes, so the area rule picks every screen test.
- Pictures wanted, light and dark: Coming up (Apple TV, iPhone), Sport home, Recorded, Search, Settings > Sport. Broncos and 76ers.

Clashes met while stacking the 1.35.0 sets, both small: Sport on-1.34.0/0018 with notifications fix 0001 in `AlertTests` (keep both sets of
tests); Player runway/0013 with #626 in `AppModel` (keep `askedWatch`, drop the three warmer lines).

## Review
Independent Opus: no high. Mediums: the badge blanking on an appearance change (fixed, signed off); the Top Shelf game cards (below). Lows fixed:
a forgotten address answered the dark logo, no test of the whole decision, a failed badge blanking on an appearance change. All
signed off. Left: a slow ESPN holds the first light logo back until it answers or fails.
Codex has not seen it (out until 30 Dec); it changes the client contract.

## Added 26 Dec: every place, every device (Mark: "Yes fix on all platforms")
**App, `app/0002`** (on top of 0001): the Apple TV home screen's game cards put the light-page logos on their white disc. Needs the server's
`logoOnLight` too (4.28.0). Cards already drawn are drawn again. Also: a logo's 8 s limit really ends the wait, and a run replaced during a logo
load writes no card without its logo. GitHub, 26 Dec 7:40 am: compiles, all unit tests pass on iPhone 17e and iPad; 9:45 am: all 2,498 Apple TV tests pass, TopShelfCardsUITests too. Tests first: `TopShelfCardTests`, `TopShelfGamesTests`, then `TopShelfCardsUITests`.
iPhone and iPad need nothing more: every other team logo there goes through 0001.

**Web**, server branch `claude/project-thread-2man1x`: fbf1c4d0 and bdd95d2e on main 92da0cc6 (4.28.0). No version or build number. Light theme only:
Search, Coming up, Recurring, My favourites. Cards, pop-ups and the player are dark in both themes and keep their logos. Web tests and
`verify-build.sh` pass; seen in a browser (`/mnt/project-files/logo-contrast/web-before-after.png`).

**Review** (independent Opus): one high (Upcoming is a dark pop-up and got light-page logos), fixed and signed off, with a test over every place.
Left, low: a game card drawn with the plain logo after a failure stays so until that game leaves the home screen.
