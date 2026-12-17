# Apple TV fixes: findings from 1.7.0 -> Apple TV build 1.12.0 (was 1.7.1, then 1.11.1)

1.12.0 (Mark 15 Dec 2026): the Apple TV build = the 6 fixes below + back-ports T1-T6, T8-T10, T17 (docs/PARITY.md; T7 Recordings home DROPPED, Mark 15 Dec 05:54Z: keep the TV Recordings page as it is) + T2 (2x2 record pills) + fade-and-grow pop-up motion. Mocks: /mnt/project-files/apple-tv-1120/ (B0Decided.png = decided items drawn for the TV; Q1 = B (Mark 05:51Z: 1120 Record pop-up family for programme + channel cards); Q2 withdrawn (T7 dropped); tuning card has no Close player button on TV (Mark 05:49Z); Q3 = A with All N kept as a full-size block; Q4: only the Jump to… button is removed, rest of the TV Guide unchanged; fable-review-1.md). ALL DECIDED: build spec /mnt/project-files/apple-tv-1120/SPEC-1.12.0.md. No build, no Mac until the coordinator's go.

Plan (Mark, 14 Dec, updated): these Apple TV fixes wait until iPad AND iPhone parity are done (Mark may add more TV
changes); version number then set from the train. Mark (14 Dec 8:28 pm): iPad findings from 1.8.0 on now ship as 1.11.1 (section at the bottom); after he finishes
testing 1.11.0, Apple TV mock work starts straight away.

Status: collecting. Fix in ONE batch when Mark says he's done testing. No build, no Mac yet.
Code read at PigTV-Swift main 1cd5862 ("616: 1.7.0"). Paths under PigTV/.

## From Mark, 14 Dec 2026

1. Pop-up backdrop still too opaque (should show more of the page's detail and colour).
   Cause: PigPopUp.swift `PigPopUpBackdrop` = `.ultraThinMaterial` (frost, which also blurs) under a dark
   `pigMediaCanvas` scrim at `scrimOpacity` 0.4. 1.6.2 item 26 only lowered the scrim.
   DECIDED (Mark, 14 Dec 11:55 am): option B = soft blur, no frost material, light dim. Board:
   backdrop/BD1Backdrop.png. Use it as the standard for EVERY pop-up app-wide: all pop-ups go through
   `pigPopUpPresentation()` / `PigPopUpBackdrop`, so change it there; also check the ones that bypass it
   (e.g. GuideView.swift:629 `.presentationBackground(.clear)`). Update the BrandRulesTests constants and add a
   check that no pop-up sets its own backdrop. Write the standard into DESIGN.md / app-visual-standards.

2. Recordings All / Sport / Shows pills grow when selected and push the others sideways.
   Cause: RecordingsView.swift `tvPills` uses `PigRootPillStyle` (PigRootHeader.swift:30) whose font weight is
   `.bold` when selected, `.medium` otherwise, so the selected label is wider and the HStack re-lays out.
   Fix: reserve the bold width: draw the label in `.bold` as a hidden overlay (or ZStack with opacity 0) and show the
   real weight on top, so every pill keeps one width. Fixes the same shift on every other `PigRootPillStyle` row.
   Test: pill width equal selected vs not.

3. Arsenal v Bournemouth did not record overnight (cause confirmed by the investigation thread, 14 Dec).
   Cause: Mark cancelled the recording to re-record at a new quality. The Record pressed inside the 10 s Undo window
   was blocked on the device ("earlier recording is still being cancelled"), so only the cancel reached the server.
   Fix (app): a Record blocked only by this device's own pending cancel commits the cancel at once, waits for the
   server to confirm, then sends the Record; for the same game, turn the cancel + record pair into the existing move.
   Optional (server): store cancelled_by / cancelled_at and keep logs that survive a container recreate. App: show a
   cancelled followed game as "Cancelled" with Record offered again.
   Test: cancel then Record inside the Undo window ends with a scheduled recording.

4. Recordings tab should return to its home page when you come back to it (like Sport), not the last viewed page.
   Cause: RecordingsView keeps `path: [RecordingsRoute]` and `filter` as @State, so they survive a tab switch.
   Sport resets via `LibraryView.tabSelected` -> `SportNavigation.showFront()` (LibraryView.swift:52, :88, :165).
   Fix: same hook for "recordings": a counter/request on BrowseModel (like `sportNavigation`) that RecordingsView
   observes with onChange to set `path = []` (and probably `filter = .all`, `page = 0` on iPhone, close `asking`).
   Also fires when re-selecting the tab while on it. Test: a pure function like `tabSelected` that asserts the reset.

## Leftovers from the 1.7.0 build

5. Sport home tiles still read "Q2 0:00" at a break.
   Cause: the player was fixed (PlayerShared.swift:508 `clock`: a break returns `game.statusLabel`), but the tiles use
   `SportFrontText.cardClock` (SportFrontModels.swift:358, used by SportGameCard.swift:547), which builds period +
   clock whatever the status.
   Fix: at the top of `cardClock`, `if game.status == "break" { return game.statusLabel }` (then `clock` in the
   player can just call it). Test: break game gives "Half" / "End Q1", not "Q2 0:00".

6. Guide categories load can finish while the splash is still showing.
   Cause (not confirmed): AppModel.swift:146 no longer waits for the categories behind the splash (#55), and
   `PageState.guideSplashReady` (PageState.swift:104) counts the Guide ready on rows alone, so the category chips
   arrive after the splash lands and pop in. Confirm on a simulator before fixing: capture the splash handoff with a
   slow categories answer. Fix options: include "categories loaded or failed" in guideSplashReady (costs launch time),
   or reserve the chips' space so nothing jumps.

## Not yet decided
- Item 6 fix option (needs the simulator check).

## Apple TV build list: tuning screen (added 15 Dec 2026)

T1. Tuning card shows the game, not the channel (Mark picked A for Apple TV and iPad, 15 Dec 03:00Z).
    Spec: /mnt/project-files/tuning-screen/SPEC.md (TC1 to TC4; boards T1Tuning.png, T2NonSport.png); PARITY T17.
    Code today: `TuningCard` in PigTV-Swift PlayerShared.swift, shown by ContentView while tuning / reconnecting.
    Sport plays (from Sport, `AppModel.sportPlay`) show the competition badge, team logos with the score or "v",
    the live state, and the channel only in the grey line; every other play shows channel badge, programme art, title,
    timing bar and episode line. No "Next" or "Up next" either way. The card is shared code, so the iPad side ships
    in the same build as the Apple TV one. The iPhone is checked in the iPhone parity build; web is decided there.
    Scope note: 1.11.1 (iPad fixes) stays frozen; this belongs to the later Apple TV build, with the iPad change
    riding along because the card is one view. Test: sport play with the game cached gives sport content; game not
    cached falls back to the non-sport content; no "Next" row on either.

T2. Record pop-up: a game with four record choices cuts the pill names short ("Every Pant...").
    Cause: `PigOneWidthRow` caps each pill at a quarter of the row. Fix (record-popup-compare/SPEC.md item 5): show the
    pills two per row (2 x 2) and never cut the words. Shared code, so the iPad gets it with the iPad item below.
    Add a docs/PARITY.md row when it ships (Mark's thread note, 15 Dec).

## 1.11.1: iPad findings (1.8.0 onward)

RE-SPACE DECIDED (Mark 14 Dec 8:24-8:25 am): items 1 (corner target), 3, 4, 6 and 10 follow RESPACE-SPEC.md (top band A: pig 44 centred on the bar, pages from y 100; banner C: TV bar scaled, slim game tiles).

Mark's first iPad 1.8.0 (TestFlight 624) observations, 14 Dec 2026 ~8:13 pm. Code read at PigTV-Swift main 6bceb45;
causes marked "unconfirmed" need a simulator or screenshot check first. Items 3 to 4 and 6 are spacing: ONE re-space
mock (iPad, landscape and portrait, banner + pig + top nav + card grid) with 3 options (closest to brand / Fable /
Claude), do not guess.

1. The pig in the splash does not reduce to the top corner.
   Same family as the Apple TV "splash pig" items (splash-jumpy: pig still while loading, then animate; 1.6.2 /
   1.7.0). Not read yet: BrandSplash.swift (handoff, `SplashTimeline.handoffStart`) and PigCornerMark.swift (its
   landing key is the opening tab's title; the corner pig is built for the tvOS tab bar). Cause unconfirmed: probably
   the iPad has no corner target (the corner mark's `PigTabBarState` is tvOS only). Needs the iPad's corner position
   defined in the re-space mock (item 3), then the splash lands there.

2. The top banner "grabs" instead of swiping freely from team to team.
   Cause (unconfirmed): SportFrontBanners.swift `SportCarouselSwipe` is a `DragGesture(minimumDistance: 24)` that only
   acts in `.onEnded`: a swipe past 60 pt steps ONE panel after the finger lifts, nothing follows the finger, and the
   tiles' horizontal `ScrollView` (line ~894) competes for the same sideways drags. Fix: a paging ScrollView
   (`scrollTargetBehavior(.viewAligned)` / `.paging`) over the panels so the banner tracks the finger and settles
   on a team; keep the tile strip's own scroll working (swipe zone on the panel's top, as now, or a nested-scroll rule).
   Test: swipe distance and velocity pick the neighbour; vertical drags are untouched.

3. Banner spacing needs a lot of work: games feel cramped; use more vertical and horizontal space (drop a row of game
   cards or tighten them). Needs the re-space mock (see above). Constants live in SportFrontBanners.swift (the iPad
   metrics block near line 67: ladderWidth 220, ladderRow 24, tile sizes) and SportPadPageLayout.swift.
4. Ladder illegible at this size: for the NFL Mark reads only the first two letters of each team name; and the
   recording icon is big next to the team icon.
   Cause: ladder row is 24 pt, `.subheadline.weight(.semibold)` in a 220 pt column (SportFrontBanners.swift:67-92),
   and the name is truncated to fit. Fix options for the mock: wider column, or the short code (NFL "KC", not "Ka"),
   not a clipped prefix; shrink the recording mark relative to the team badge (PigRecordingMark.swift sets its size;
   make it a fraction of the badge, e.g. 40%).
5. No future recording icon on cards when the provider is unknown.
   Cause (unconfirmed): the mark comes from the game's `recording` (SportsGame.RecordingMark / `recordingStatus`) and
   the card draws it only when a channel/provider resolves. Check SportGameCard.swift / SportFrontPhoneCards.swift
   (`SportBannerDotView(dot: SportFrontBannerRules.dot(...recording:))`): a scheduled recording with no known channel
   should still show the scheduled mark. Test: scheduled recording, channel nil, still shows the mark.
6. Sport top banner sits very close to the top nav, and the top-left pig does not line up with the top nav.
   Compare Apple TV's spacing (SportMetrics / PigRootHeaderMetrics, `PigCornerMark` centred on the tab bar). Part of the
   re-space mock (item 3): define the iPad's top inset, pig position, and the gap to the first banner in one pass.
7. Cricket card shows games not in scope (check against the Apple TV rules).
   The TV rule is `SportFrontBannerRules.inRow` (line 889): the server's C-R `inRow`, else only games between two ICC
   full members (or a followed side), applied in the live/soon row (lines 834, 863). The iPad pages call none of it
   (`inRow` is used nowhere else), so any iPad surface built from `front.games` directly shows every cricket game.
   Fix: route the iPad row / grid / banner through the same filter.
   Mark (14 Dec 8:22 pm): it is the Cricket PAGE that includes games outside the top international men's game; he will
   send a screenshot in his next testing. Check CricketPageView / CricketPageModel on iPad against the TV page's
   scope (the page's own answer, not just the row filter).
8. F1 page: move the Constructors list down to sit level with Last race / Drivers.
   SportF1Skeleton.swift:109-113: the `side:` column starts with its heading at the top while the left columns start
   with `.padding(.top, SportSkeletonMetrics.gapAbove)` (line ~116). Fix: apply the same top padding to the side
   column (or share one container). iPad only if the layout differs; check the Apple TV page for parity. Test: heading
   y positions equal.
9. Check the "From start" button colouring in the top banner (looks off).
   On touch the banner keeps the old set (Resume / From start: `SportFrontBannerRules.recordingActions` is tvOS only,
   line 75-80), so "From start" is the second button beside the rose primary. Cause unconfirmed: needs a screenshot
   to see which colour is wrong (secondary fill vs focus/selected tint). Check `buttons(...)` styling in
   SportFrontBanners.swift.

Question from Mark: has the recording pop-up card been updated yet, or is it in this build?
Answer: no for the touch apps. 1.5.0's recording actions are Apple TV first (`recordingActions` is false off tvOS), so
the iPad banner still shows Resume / From start rather than the Watch / Watched / Delete set; the Watch-ask pop-up
(`WatchAskCard`, PigPopUp.swift) exists, and the backdrop change (Apple TV section item 1) is not in 1.8.0. Confirm against
docs/PARITY.md in PigTV before telling Mark the recording-action pop-up is on the iPad roadmap: which build brings it.

### iPad 1.9.0 (TestFlight 625), Mark 14 Dec 2026 ~8:07 am (code read at PigTV-Swift main 70dfe75)

10. TV Guide is very close to the top nav, same as Sport: set proper space between the top nav and the content.
    Same issue as item 6 above: ONE re-space mock covering Sport and Guide (and Recordings, Settings when checked),
    taking Apple TV's spacing as the reference. Do not fix per page.
11. The pink on Tonight / Tomorrow / Thursday changes only when scrolling stops, not during the scroll.
    Cause: GuideGridView.swift `commit` reports the viewport (`viewportChanged`) only from
    `scrollViewDidEndDragging` (no deceleration) and `scrollViewDidEndDecelerating` (lines 736-742);
    `scrollViewDidScroll` (line 213) only moves the time header. The chip's `lit` comes from that viewport
    (GuideView.swift:733, `GuidePadDays.lit`).
    Fix: in `scrollViewDidScroll`, work out the half hour at the left edge and report it to the strip while scrolling
    (throttled, only when the lit chip would change), but keep the heavy work (day loading, Earlier/Later) on the
    end-of-scroll commit. Test: `GuidePadDays.lit` for an offset mid-scroll; the lit chip changes at the day boundary.
12. The pink "now" line is below the TV Guide on iPad, but above it on Apple TV.
    Cause: GuideGridLayout.swift:186-188, `zNowLine` is -1 on iPad ("behind the cells, it shows in the gaps",
    SPEC-1.9.0) and 5 on Apple TV, so on the iPad the programme cells cover it. DECIDED (Mark, 14 Dec 8:15 pm): draw it above the
    cells, as the TV does (zNowLine 5 on iPad too); no mock. Test: layout attributes z for the now line vs the cells.

### iPad 1.9.0 / 1.10.0 (Mark 14 Dec 2026 ~8:13 am; code read at main 70dfe75)

13. Pop-ups: the transition (swipe up from the bottom) is wrong; needs a new transition for ALL pop-ups.
    Cause: on iPad a pop-up is a SwiftUI sheet, whose system transition slides up from the bottom (AppPresenter
    `.sheet`/page presentations, RecordPage sheet at RecordPage.swift:1458 with `presentationDetents`; PadCard.swift is
    the centred card). Fix: one shared pop-up presentation with a centred fade + gentle scale (or similar), used by
    every pop-up. MOCKS STARTED (Mark 14 Dec 8:15 pm, separate design thread; the re-space mock for items 3-6 and 10 is also in its own thread). DESIGN CHOICE: mock the options first (3, labelled closest to brand / Fable / Claude), with Apple TV's
    pop-up motion as the reference. Ground rule from Mark.
    DECIDED (Mark 14 Dec 8:26 am): B · Fade and grow (fade + 94 %→100 % spring, no bounce; 97 % for the 960 card). Spec: POPUP-MOTION-SPEC.md; board popup-motion/PM1PopupMotion.png/.mp4.
14. Pop-up background: not sure the agreed blur/transparency is used. Mark's test pop-up is for a FUTURE programme;
    a future recording's pop-up seems right. Check every pop-up.
    Finding: the agreed backdrop (S16: 6 pt blur, no frost, 15% dim; option B) is NOT built yet. main 70dfe75 still has
    `PigPopUpBackdrop` = ultraThin frost + 40% scrim, so every pop-up using it is the OLD one. Beyond that, the pop-ups
    do not agree with each other: `pigPopUpPresentation()` (PigPopUp.swift:103) and PadCard.swift:50 use the backdrop;
    RecordPage.swift:707 (iPhone/iPad) uses `PigPageBackground()` (opaque page, so no see-through at all);
    DetailComponents.swift:87 and AppSearchHost.swift:73 also `PigPageBackground`; GuideView.swift:652/765 and
    GuidePadViews.swift:152 use `.clear`. Probably what Mark saw: the Record (future programme) pop-up is
    `PigPageBackground` on touch. Fix with Apple TV section item 1: ONE backdrop for every pop-up, and a test that no pop-up
    sets its own `presentationBackground`.
15. Player: no channel number in the Quality / Live games / Channel lists.
    Cause: PadPlayerChrome.swift:456 `channelRow` builds the title as `[channel.numberText, channel.name]`. Fix: drop
    `numberText` from list rows (also from the Channel list; check Live games rows and PadPlayerChrome.swift:219/245,
    the card's own title, which Mark did not mention: leave it). Test: row title is the name only.
16. Player Quality list: flip it, quality as the main line, channel name as the sub text.
    Cause: same `channelRow` (title = channel, detail = `PadPlayerCard.feedDetail`, PadPlayerModel.swift:358).
    Fix: for the Quality list only, a row with title = quality label ("4K · 50 fps", "HD 1080", falling back to
    "Quality unknown"), detail = channel name. Test: feedDetail as title; fallback when quality unknown.

## 1.12.1: iPad build after 1.11.1 and 1.12.0 (Mark 15 Dec 05:46Z: 1.11.1 ships now; this build = the iPad record pop-up + Mark's 1.11.0 findings, after the Apple TV 1.12.0) - added 15 Dec 2026

I1. The record pop-up takes the Apple TV design (Mark 15 Dec 4:13 am: "the Apple TV design should carry across to iPad").
    Spec: /mnt/project-files/record-popup-compare/SPEC.md, board RP1Compare.png. A card that fits its content, a rose
    "Record" kicker, the league first on the date line, pills instead of the segmented control, filled rows with no
    chevrons, and one Record button with words only and no Cancel. Includes the 2 x 2 pills (Apple TV item T2 above).
    Depends on 1.11.1's pop-up overlay (the shared pop-up presentation and backdrop), so it builds after it.

## 1.12.1: iPad findings on 1.11.1 (Mark 16 Dec 2026 ~10:34 am; code read at PigTV-Swift main da26bce, build 628)

Nothing queued for build (Mark, 16 Dec): he may jump in with another app first. Log only.

A. Button styles: the iPad Sport banner buttons (Resume / From start / Record) and the programme pop-up (Record) should use
   the same styles; "From start" is hard to read.
   Cause: both go through `pigPrimaryButton()` / `pigSecondaryButton()` (TVActionStyle.swift:239-248), but the secondary
   is `pigFillSecondary` (translucent) with `pigSecondary` (grey) text on touch, which is low contrast over the banner's
   artwork and its blurred panel; the primary is a Liquid Glass prominent button (`.glassProminent`) with `pigOnAccent`,
   so primary and secondary are different kinds of button (glass vs flat capsule) and look unrelated. The programme
   card swaps which one is primary (GuidePadCards.swift:110, 122: Record is primary on a future programme, secondary
   on a live one), so Record changes look between the two places. Fix: one secondary style with readable contrast
   (pigText on a stronger fill, or glass like the primary) and one rule for who is primary; apply to the banner and
   every pop-up. Needs a screenshot of both to pick the contrast; mock if the secondary look changes.
B. A banner bar at the top of a full-screen pop-up (e.g. the programme card) does not blur.
   Cause unconfirmed: `AppPresenter.coversScreen` (line 73-80) makes pad cards cover the screen, and their
   `PigPopUpBackdrop` is applied inside the cover; the bar at the top is probably a layer OUTSIDE the cover (the iPad's
   top band / corner pig from 1.11.1) or the cover's safe-area top, which the backdrop doesn't reach. Fix: make the
   backdrop `ignoresSafeArea` on the cover's own container and put the top band under the cover's z level (or blur
   it with the page). Needs Mark's screenshot to say which bar it is.
C. The splash pig goes to the absolute top corner, not the position of the icon.
   1.11.1 (R1) added `SplashTimeline.landingKey` / `padCornerKey` ("pad.cornerPig", BrandSplash.swift:113-121): the
   splash lands on the frame the iPad's corner pig reports. Still wrong, so either the pig is not reporting its frame
   at the moment the splash lands (`frames[padCornerKey]` nil, so the lookup falls back to the top-left default), or
   it reports a frame in a different coordinate space (global vs the splash's). Fix: log the reported frame and the
   splash's landing at handoff on the simulator (iPad Pro 13 and Air 11, both orientations) and make the lookup wait
   for the pig's frame like the TV waits for its page ready. Test: `landingKey` with the frame present and absent;
   landing offset equals the pig's frame centre.
D. FUTURE FEATURE (backlog, not this build): a Downloads hub in Settings: what is downloading now, progress, delete downloads,
   per item and all. Plus a small change that can ride the next patch:
   the download button on a listing says "Stop download" (not the progress text) when pressing it stops the download.
   Code: RecordingDownloadsView.swift:114-145 `RecordingDownloadButton`: the `.preparing, .downloading` case already
   stops the download (`downloads.remove(item)`, "stop.circle" icon) but its words are the progress text
   (`RecordingDownloadsText.progress`). Fix: label "Stop download" with the progress beside it ("Stop download · 42%").
   The existing Downloads page (`RecordingDownloadsPage`, route `.downloads` on iOS) is the base for the hub; the hub
   needs an entry in Settings and the same Stop / Delete actions. Needs a design pass (mocks per the ground rules).

### 1.12.0 (TF 629, Swift d0ea564), Mark 17 Dec 2026 ~4:46 pm

E. "I've lost the ability to long press an existing game card to select a different quality."
   Cause (read in code; matches Mark's own 1.12.0 decision): commit 51224d7, "item 12 (Q7 B): Select plays the best feed;
   no channel pop-up on TV". On Apple TV and iPad hold menus, `SportCardMenu` (SportGameCard.swift ~line 271) now shows
   "Watch another channel" only `if hold.watchAnother, SportPage.offersChoice` and `SportPage.offersChoice` is false on
   TV, so the TV's only pre-play way to pick a feed (that item opening SportChannelCard, the "Choose a channel" pop-up)
   is gone. The player's Quality list is now the only watch-side choice, and a pick is remembered for the game
   (`AppModel.chosenFeeds`, used by `SportFeeds.pick`). iPad keeps SportChannelCard; iPhone keeps its picker page.
   Second reading to rule out: on a game already SET to record, the record pop-up's Quality row (1.12.0 item 12) only
   opens when `RecordPlan.channelChoosable(opened, changing:)` allows it (`!changing || opened.airingSchedules != nil`,
   RecordPage.swift:315), so on Change recording the new "Quality" row is inert unless the game has several schedules.
   That rule predates 1.12.0 (build 366: "set to record, it records where it was set"), but the row now reads as a
   quality choice, so it looks broken.
   Proposed fix (needs Mark's pick, as Q7 B was his): add "Choose quality" to the hold menu on Apple TV: it opens the
   same quality-first list as the player's Quality list (FeedQualityLabel rows, tick on the current one), picks go to
   `chosenFeeds`, then plays on Select as now. No channel pop-up returns. For the second reading, either let a game
   set to record change its feed from Change recording or make the row non-interactive with a hint.
   Test: hold menu on TV lists "Choose quality" when the game has more than one feed on air; the pick feeds
   `SportFeeds.pick`; SportChannelCardTests keeps asserting no channel pop-up on the watch path.

F. Sport game card hold menu (Apple TV) is cluttered: Mark 17 Dec ~4:47 pm: "record, which is unselectable, record this game,
   and more options, which is also just record: redo the items, probably just two: record or select quality."
   Cause: `SportRecordMenu` (SportGameCard.swift ~146-175) wraps the items in `Section("Record")`, which on the TV draws
   the "Record" header as a row you cannot select; `ProgrammeMenu.items` (ProgrammeMenu.swift:117-137) then gives
   `.recordThis` (quick record on the best channel: `SportRecordFlow.run`, case .recordThis) and `.moreOptions`
   (falls to `default: app.record(...)`: opens the Record pop-up), so both lead to Record. On a game already set to
   record the first becomes "Change recording", so the same two rows say the same thing.
   Proposed menu for a game card on Apple TV (and iPad, same SportCardMenu): exactly two rows, no section header:
   "Record" (opens the Record pop-up, where Mark sets extras and quality; "Change recording" when already scheduled)
   and "Choose quality" (item E: the quality-first feed list, remembered for the game). Anything else on the menu
   today (Remind me before a game, Make this the hero on a page) stays below, since Mark named only these two.
   DECIDED (Mark, 17 Dec): Record opens the Record pop-up (not a quick record, no Undo variant).
   Test: menu items for a game with 2+ feeds = Record + Choose quality; no header row; for a single feed = Record only.

G. iPad F1 banner: the date sits very low in each event box (Mark 17 Dec ~4:57 pm).
   Cause: SportFrontBanners.swift `sessionTiles` (lines 933-983): each session box is a VStack of the name, then
   `Spacer(minLength: 0)`, then the short date (or the Live chip), top-leading aligned, with `PigSpacing.m` padding
   and a fixed height. The Spacer pushes the date to the box's bottom edge. That is right at the TV's 128 pt box
   (`SportFrontMetrics.sessionHeight`), but the iPad scales the box to 48 pt (`SportFrontBannerMetrics.pad`:
   sessionHeight 48, sessionWidth 92), so the name and date are pinned top and bottom and the date hugs the bottom
   edge, with nothing to balance it.
   Fix (iPad only, size-class metric): for the pad metrics drop the Spacer and stack name over date with `xs` spacing,
   vertically centred in the box (or raise sessionHeight to ~56 and keep the date a fixed gap under the name);
   keep the Live chip on the same line as the date's place. Sits with the iPad re-space mock (items 3 to 6): check the
   box against the F1 banner on the iPad Pro 13 and Air 11. Test: iPad metrics give no Spacer / the date's frame is
   within one line height of the name's; the TV's layout is unchanged.

H. SERVER: Sport home puts cricket (Australia) first almost every day (Mark 17 Dec ~5 pm). DECIDED: fix (Mark 17 Dec 06:01Z).
   Cause: `server/services/sportFront.js` `arrange()` orders follows live first (account order), then by next play
   (`nextPlayAt`), then no-game follows by name. `isLive` counts every break, Stumps included (comment at lines 43-49),
   and ESPN keeps a Test "in" play at stumps, so a Test is live for all five days around the clock and leads the list
   over a Bulls or Arsenal game starting within the hour. Also `nextPlayAt` returns `now` for a stale `unknown`
   multi-day card for the whole 8 h play window (PLAY_WINDOW), beating any real start time. sportOverrun.js:62 and
   sportPageCricket.js:162/190 already treat Stumps as not in play; only the Sport home order does not.
   Fix (server only, ordering of `follows` and the hero's follow-live pick; leave the LIVE badge/counts as they are
   unless the review says otherwise): a Test/first-class card at `break` with breakLabel Stumps counts as `next`, with
   start = the next day's first ball (reuse sportPageCricket's day logic), not live; a stale `unknown` card between
   days gets its real next-day start, and inside the play window only counts as live if the feed says so (not `now`).
   During actual play cricket still leads; overnight whoever plays soonest leads. Contract: `follows` order and `state`
   are client-visible: check docs/CLIENT-CONTRACT.md and note it.
   Test (fails on old code): follows Cricket Australia (Test at Stumps, next day 10:30) + NBA team (scheduled in 1 h):
   NBA first; same Test in play (status live): cricket first; stale `unknown` Test inside the window: ordered by its
   real start, not now.
