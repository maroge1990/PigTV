# Sport

Guide programmes are recognised as games, joined to fixtures and scores (mostly ESPN), and shown per account's follows.

| Looking for | File in `server/` |
|---|---|
| The addresses clients call | `routes/sports.mts` |
| Is this programme sport, and which game? | `services/sportsClassify.mts` (pure rules), `services/sportsEvents.mts` (the build, on a worker) |
| Which provider categories carry sport | `services/sportCategories.mts` |
| Fixtures | `services/sportsFixtures.mts`, `sportsFixturesEspn.mts`, `sportFeeds.mts` (leagues ESPN lacks), `sportIndividual.mts`, `sportTeamSchedule.mts` (a team's season) |
| Scores and game cards | `services/sportsDashboard.mts` collects, `gameJoin.mts` finds a game's listings, `sportCards.mts` makes the cards (with `sportsDashboardStore`, `…Worker`, `…Response`); `sportsScoresEspn.mts`, `espnState.mts` |
| Fetching politely from feeds | `services/sportFetch.mts`, `espnRequestPolicy.mts`, `sportDemand.mts` |
| Sport home and its banners | `services/sportFront.mts`, `services/sportFrontBanners.mts`, `sportStage.mts` ("Round 20") |
| Upcoming, to the end of the season | `services/sportUpcoming.mts` |
| A sport's page | `services/sportPage{F1,NFL,League,Cricket,Events}.mts`; shared: `sportPageState`, `sportPageCache`, `sportPeriods` |
| Follows, sports and leagues offered | `services/sportPagePrefs.mts`, `sportCatalog.mts`, `sportGroups.mts`, `sportTeamIds.mts`, `sportSuggestions.mts` |
| A game's home country and a channel's, and the order both watching and recording use (D-101) | `services/homeBroadcast.mts` |
| Hiding scores, recordings of a game | `services/sportWatchState.mts`, `sportDue.mts`, `sportPageRec.mts` |
| Late games, coverage before play | `services/sportOverrun.mts`, `services/sportOnAir.mts` |

**Read as needed:** [`architecture/sports.md`](../architecture/sports.md) (Recognition; ESPN fixtures; Spoilers and delay; Sport pages) ·
[`CLIENT-CONTRACT.md`](../CLIENT-CONTRACT.md) C-H categories, C-I events, C-O cards, C-R home, C-Z banners, C-U follows, C-AC upcoming, C-AA skeleton,
C-P/C-Q/C-S/C-T/C-V pages · looks: [`DESIGN.md`](../DESIGN.md) › Sport pages.

**Tests** (`node --test test/<name>`):
- Recognition and fixtures: `sports-classify*`, `sports-events*`, `sports-fixtures*`, `sports-worker*`, `sport-categories*`, `sport-individual*`, `sport-fixture-readers*`, `sport-espn-requests*`, `sport-feeds*`, `sport-fetch*`
- Scores: `sports-dashboard*`, `sport-collector-*`, `sports-live*`, `sports-store-*`, `sports-history-*`, `sport-scores-off*`, `espn-state*`
- Home, upcoming, pages: `sport-front*`, `sport-upcoming*`, `sport-page*`, `sport-periods*`, `sport-on-air*`, `sport-overrun*`, `sport-team-colours*`
- Follows: `sport-page-prefs*`, `sport-follows-order*`, `sport-team-ids*`, `sport-suggestions*`, `sports-settings*`
- Home broadcasts: `home-broadcast*`
- Joining at large: `scripts/fake-scores.js`; the replay in [`TESTING.md`](../TESTING.md) › Sports replay

**Watch for:** a score must never show where scores are hidden. In a sport batch only high review findings are fixed (AGENTS.md ›
Reviews); a change to recording rules is [Recordings](recordings.md) and keeps the full rule.
