# Web app

Plain scripts in `public/`, no build step. `index.html` lists them in load order; a new file needs its line there.

| Looking for | File in `public/` |
|---|---|
| Start, navigation, server calls | `js/app.js`, `js/api.js`, `js/ui.js` (dialogs, toasts, shared pieces) |
| Player (its page, `#live`, fills the window) | `js/components/VideoPlayer.js`, `js/components/player/` (Card: the card and its lists; session, controls, recovery, tracks), `js/pages/LivePage.js`, `css/player.css` |
| Channels, the player's Channels and Live games lists | `js/components/ChannelList.js`, `js/components/channels/` |
| Guide | `js/pages/Guide.js`, `js/components/EpgGuide.js`, `js/components/guide/` (Band: categories and days; ChannelDay; ProgrammeMenu; Recording) |
| Recordings | `js/pages/RecordingsPage.js`, `js/pages/recordings/` (Groups: what is one card, the filter; Recorded; ComingUp; Rules; Undo; Player: what plays; Controls: the card over it, styled in `player.css`), `js/recordingsFeed.js` |
| The picture card, the pop-up of rows, its Extra time page | `js/components/GameCard.js`, `js/components/PopUp.js`, `js/components/ExtraTime.js`, `css/cards.css` (every dialog's frame: `css/controls.css`) |
| Sport | `js/pages/SportsPage.js`, `js/pages/SportView.js`, `js/pages/sport/` (HomeLists: which games are where; HomePage: the three lists, a press, a menu, sessions; SportLists: All live games, Upcoming; Watch; RecordState; RecordWindow; ChannelView), `css/sport-home.css`, `css/sport.css` |
| Settings (menu, Status, every panel) | `js/pages/Settings.js`, `js/pages/settings/`, `SportSettings.js`, `ProvidersSettings.js`, `BackupLinksSettings.js` |
| Search | `js/pages/SearchPage.js` (draws a game with Sport's card and presses it as Sport does), `css/search.css`; `test/web-search.test.js` |
| Sources, status, first run | `js/components/SourceManager.js`, `js/pages/StatusPage.js`, `js/components/FirstRun.js` |
| Looks | `css/main.css` (tokens, base), then one file per page; `css/pig-*.css` come from the brand kit |

**Read as needed:** [`DESIGN.md`](../DESIGN.md) › Web patterns (words, sizes, breakpoints) · [`architecture/playback.md`](../architecture/playback.md)
› Web player · [`PARITY.md`](../PARITY.md): the row for the screen, not the file.

**Tests** (`node --test test/<name>`): `web-*` for the page you changed, plus always `web-static-strings*`, `web-parts*`, `web-css-*`,
`web-app-standards*`. Player: `player-*`, `web-player-*`. Recordings: `recordings-page*`, `recordings-groups*`, `recordings-player*`, `web-recording-controls*`, `web-popup*`. Sport: `web-sport-*`, `sport-card-recording-353*`. In a real browser:
`browser*`. `node scripts/web-compare.js` compares two versions page by page.

**Watch for:** sizes and spacing come from tokens (`verify-build.sh` checks); never name a file like a tracker, or ad blockers drop
it. A visible change needs before and after screenshots (T3). In a web batch only high review
findings are fixed, except in recording, playback, providers, sign-in and the client contract (AGENTS.md › Reviews).
