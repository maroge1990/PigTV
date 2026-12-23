# Builds after the split, one area each

Mark, 22 Dec 07:07Z: "let's ensure that we compartmentalise builds, especially cross area fixes, going forward". One area per build, or
areas that belong together; a cross-area fix is one commit per area with any shared code as its own small commit first.
Mark, 22 Dec 19:54Z: "I don't want to implement any UI or superficial improvements until we're comfortable we can move to the new testing setup - we should prioritise saving time before spending it". So steps 2 to 5 come first and all visual work waits. What "ready" is judged on: /mnt/project-files/test-map/SWITCH-CHECKS.md.
The rest of the order was proposed by the app thread, not yet confirmed by Mark; nothing here is dated. Step 2 moved ahead of BrowseModel by the coordinator, 22 Dec 08:32Z.

| Order | Build | Area | What goes in |
|---|---|---|---|
| 1 | 1.23.0 | all | The split, no visible change |
| 2 | One full run per TestFlight | gate | split/later/0412. Reviewed (Codex twice, then an independent Opus check). Its first real pass is step 3's full run |
| 3 | Quicker tests, on the Mac | tests | settings-press (a test need, nothing visible; build 790), the 43 journeys and new unit tests, then one removal of slow tests per area |
| 4 | Smoke check and nightly full run | gate | The small-fix level (changed area + smoke) with the area picker |
| 4a | 1.23.1 (done, build 791, 2568e884), recording that sticks on "Loading recording" | Player | #541: PigTV-Swift claude/recording-start-limit 397f25f (30 s limit, then Try again; Codex signed off). A bug Mark hit, nothing visual; small enough to be the first fix-only version on the new setup |
| 5 | 1.24.0, BrowseModel by area | shared | With the eight flaky-test patches: builds 792 to 800. No visible change. Codex approved it 22 Dec |
| | **Mark is comfortable with the new test setup** | | Yes, 23 Dec 06:05Z (card): "Yes, right after 1.24.0", one area at a time, each with a full run |
| 6 | Shared look | PigBase | Look commit 57ca2a44 (light-mode colours, words on buttons, the error page). Full run |
| 7 | Sport | Sport | 0300 (dead layouts), 0302 (Apple TV and iPad sport pages go), 62b6140 (Coming up: official games only), #489 (no empty columns: PigTV-Swift claude/sport-home-columns d8d80066, still needs review and the Mac gate), #521 (0304: a press after the hold menu is ignored; cause read from the code, not yet run), #540 (0305 shared, then 0306 Sport: games past 72 hours can be recorded from the Coming up pop-up; Codex done, one medium logged in #540; Apple TV unit suite and Mac gate still to run; 0306-server-contract-doc.patch goes to PigTV when it ships), #544 (All events: every followed competition and its whole season; /mnt/project-files/all-events-544/544-app-on-78487155.patch, on top of #540, not compiled; useful once server 9c2606b0 is live; measure Apple TV scrolling with several hundred rows), look: the Sport part of 527567bc |
| 8 | Recordings | Recordings | 0301 (ask before stopping), look f3d36ea1 and 5bcad53b |
| 9 | Player | Player | 0303 (Record off after rewinding), look a48c78b5 |
| 10 | Guide and Search | Guide, Search | Look 4d0fa276 and 5acc3c09, the Search part of 9de4d329 |
| 11 | Settings and setup | Settings | The rest of 9de4d329 |
| 12 | iPhone Sport home | Sport | New design; the iPhone's sport pages go with it |

To split before they go in: 0301 touches the shared recording actions as well as Recordings; 0302 the iPhone's orientation as well as Sport;
527567bc the Top Shelf (shared) as well as Sport; 9de4d329 Settings, Search and setup. Small builds may ship together when the second
is ready before the first is on TestFlight, but each keeps its own commits and gate.

Look fixes: the 16 patches in /mnt/project-files/app-review/look-fixes/ replace the look commits named above, one area each with shared code
in its own; their order is in /mnt/project-files/app-review/LOOK-FIXES-STATUS.md. Its patch 0001 is already in the split (0404). Unit tests
still to run on them: Apple TV all, iPad again after six fixes.
