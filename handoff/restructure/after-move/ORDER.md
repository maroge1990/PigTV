# Builds after the split, one area each

Mark, 22 Dec 07:07Z: "let's ensure that we compartmentalise builds, especially cross area fixes, going forward". One area per build, or
areas that belong together; a cross-area fix is one commit per area with any shared code as its own small commit first.
Order proposed by the app thread, not yet confirmed by Mark; nothing here is dated. Step 2 moved ahead of BrowseModel by the coordinator, 22 Dec 08:32Z.

| Order | Build | Area | What goes in |
|---|---|---|---|
| 1 | 1.23.0 | all | The split, no visible change |
| 2 | Quicker tests, on the Mac | tests | Time the 43 journeys, prove they catch the planted faults, retire the slow suites (test thread) |
| 3 | BrowseModel by area | shared | No visible change (BROWSEMODEL-PLAN.md) |
| 4 | Shared look | PigBase | Look commit 57ca2a44 (light-mode colours, words on buttons, the error page). Full run |
| 5 | Sport | Sport | 0300 (dead layouts), 0302 (Apple TV and iPad sport pages go), 62b6140 (Coming up: official games only), #489 (no empty columns: PigTV-Swift claude/sport-home-columns d8d80066, still needs review and the Mac gate), settings-press (Sport settings), #521 (0304: a press after the hold menu is ignored; cause read from the code, not yet run), look: the Sport part of 527567bc |
| 6 | Recordings | Recordings | 0301 (ask before stopping), look f3d36ea1 and 5bcad53b |
| 7 | Player | Player | 0303 (Record off after rewinding), look a48c78b5 |
| 8 | Guide and Search | Guide, Search | Look 4d0fa276 and 5acc3c09, the Search part of 9de4d329 |
| 9 | Settings and setup | Settings | The rest of 9de4d329 |
| 10 | iPhone Sport home | Sport | New design; the iPhone's sport pages go with it |

To split before they go in: 0301 touches the shared recording actions as well as Recordings; 0302 the iPhone's orientation as well as Sport;
527567bc the Top Shelf (shared) as well as Sport; 9de4d329 Settings, Search and setup. Small builds may ship together when the second
is ready before the first is on TestFlight, but each keeps its own commits and gate.

Look fixes: the 16 patches in /mnt/project-files/app-review/look-fixes/ replace the look commits named above, one area each with shared code
in its own; their order is in /mnt/project-files/app-review/LOOK-FIXES-STATUS.md. Its patch 0001 is already in the split (0404). Unit tests
still to run on them: Apple TV all, iPad again after six fixes.
