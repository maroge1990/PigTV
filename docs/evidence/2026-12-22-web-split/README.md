# The web app cut into parts by page: nothing a person sees changes

Six big files and `main.css` became a main file plus parts (`docs/ARCHITECTURE.md` › Components). Code moved, none rewritten.

| Was one file | Lines before | Main file now | Parts |
|---|---|---|---|
| `VideoPlayer.js` | 2532 | 459 | 7 in `components/player/` |
| `ChannelList.js` | 1659 | 1018 | 3 in `components/channels/` |
| `EpgGuide.js` | 1346 | 1042 | 3 in `components/guide/` |
| `RecordingsPage.js` | 1349 | 199 | 5 in `pages/recordings/` |
| `SportsPage.js` | 1789 | 541 | 5 in `pages/sport/` |
| `SportView.js` | 2364 | 446 | 10 in `pages/sport/` |
| `main.css` | 5007 | 441 | 12 sheets, in the old order |

## The same code

910 methods, functions and constants compared as text: identical but for two Sport functions, whose four calls to later parts
now go through `SportView.`; 28 helpers that were private to `SportView` are now visible on it. The sheets joined equal the old `main.css`.

## The same pages (`scripts/web-compare.js`, old `ce3b2874` against new)

| Part | Steps | Differences |
|---|---|---|
| Journeys (three sizes, dark and light, admin and viewer) and every kind of control pressed | 520 | 0 from the split, see below |
| Old files held for good, then the new version, and back | 10 | 0 |
| A channel and a recording played, both ways round | 18 + 18 | 0 |

Two of the 520 differed once: the focus on Sport in Manage content (went either way between runs) and a setting read before it
arrived (#488). Neither file was split; both places run again gave 0 (17 and 25 steps). 34 steps found nothing to press on either
side: see the second run in `../2026-12-22-web-tidy/`.
Playing and the cached reload needed steadying first: a version against itself showed the same differences.

Planted faults, each caught: a part not linked and two sheets swapped (38 of 48 steps), a changed file whose `?v=` stayed (every page).

## Tests

A page is read with its parts (`test/helpers/webSource.js`); `test/web-parts.test.js` holds that list, the folders and
`index.html` together, and fails for a part unlinked, out of place or defining a name twice.

## The cost

The page asks for 89 files, not 44. Until it is ready (median of 9, API answers left out): 376 ms, was 321, with 5 ms added to each
request; 816 ms, was 492, with 40 ms added (away from home).
