# Build brief: app 1.20.1 + server 3.15.0 (Apple TV + iPad), 20 Dec 2026

Scope FROZEN by Mark (20 Dec 02:24Z): every item in FIXES.md (1-19), nothing else. Build approval is NOT a Mac go: ask the coordinator
for the Mac and wait. Version: Mark named it 1.20.1 (keep that number although E/F/G are design changes). Server: 3.15.0 (additive
recordings fields, #448; #450 if the cause is server-side).

## Inputs (all in /mnt/project-files/build-1200-findings/)
- FIXES.md: cause + fix + test per item. DECISIONS-1.20.1.md: Mark's picks E2, F1, G3.
- mocks/E (E2), mocks/F (F1), mocks/G (G3): renders + fable-notes.md with exact point sizes. T3 screenshots are measured against them.
- Issues: #447 Settings › Sport, #448 cards/recordings/contrast/fallback, #449 Guide drag box, #450 Cardinals, #451 Coming up controls,
  #452 stacked Record, #453 appearance, #454 iPad Live now pop-up, #402 top bar. Commits write `Refs #n`.

## Order (suggested, one commit per fix with its failing-before test)
1. #450 read-only production check first (Cardinals rule row, dormant, catalogue game, guide listing; live-data-access.md), then fix.
2. Server 3.15.0: recordings rows `league`/`sport` + side colours kept in sport_game_teams (CLIENT-CONTRACT, additive); #450 server part.
3. App: #448 + E2 card family (one metric set; F1 = the same card at Board F sizes, not a second view), #454 F1, #451 + G3, #447, #449,
   #452, #453 (sim repro first), #402 (hide the tab bar while a hosted pop-up is up; no picture of the bar).

## Notes
- Top-left label: E2 draws the competition ("Premier League"); Mark asked for "the sport". Use the competition as drawn unless he says
  otherwise (told him 20 Dec; no objection yet). Recordings must never show the match-up there.
- Unwatched recording = empty pink bar (the word "Unwatched" goes).
- #402 acceptance needs Mark's device check (the simulator can't capture the glass bar); leave the issue open for it.
- #453: part by design (tinted cards are always dark). Fix only the stale-until-refresh part.
- Codex: round 1 required (client contract, recordings, >150 lines); Mark's CODEX RULE applies. T3 on TV + iPad 13 + iPad 11.
