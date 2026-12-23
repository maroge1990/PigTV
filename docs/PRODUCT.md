# PigTV: the product

What PigTV does, feature by feature, where each feature is (web, tvOS, iOS/iPadOS) and its status. How it works is in
[`ARCHITECTURE.md`](ARCHITECTURE.md); open work is in the [issues](https://github.com/maroge1990/PigTV/issues) and
[`../ROADMAP.md`](../ROADMAP.md).

## Principles

**Core requirements.** An IPTV server with a web app (this repo) and Swift clients (Apple TV first, then iPad and iPhone).
**Picture quality and stream stability come first**, then less overhead and complexity. **Stability and quality outrank
channel-change speed** (Mark, 20 Sept; reaffirmed 23 Sept: "quality of image should be the priority").

PigTV is for one household on a private network (reached over Tailscale only, decision D-23) with providers that allow
one stream at a time. Scale: about **1,000 channels** in the categories Mark selects in the web app (the Apple TV honours
the selection); the provider's whole playlist is about 18,000.

## What PigTV does

Status: **shipped** (in production), **gated** (built, behind a switch that is off by default), **planned** (an issue
exists, not built).

| Feature | What it does | Web | tvOS | iOS / iPadOS | Status |
|---|---|---|---|---|---|
| Live TV | One playback path: the server probes a channel and starts an HLS session that copies what the client can decode and re-encodes only what it cannot; HDR and frame rate declared so an Apple TV switches mode | ✓ | ✓ | ✓ | shipped |
| Guide | XMLTV guide in the provider's channel order, with channel numbers as labels, logos, channel health and EPG matching; categories each person shows, hides and orders, synced across devices (tvOS since 1.2.0) | ✓ | ✓ (UIKit grid) | ✓ (grid on iPad, On now list on iPhone) | shipped |
| Home | Continue watching, favourites on now, starting soon, sport now and next | — (the web has no Home and no Live TV page: it opens on Sport, and the Guide's category list has Favourites; D-94) | ✓ (opens first) | ✓ | shipped |
| Providers and failover | A primary provider with ordered backups, cross-provider channel links, failover at start; a new provider's details are tested before it is saved and synced ("Save anyway" after a failed test); disabling the primary hides its channels until it is enabled, what is booked still records (D-88); before a provider is deleted, what only it has is named, and one that records is not deleted | admin | — | — | shipped |
| Shared provider connection | One connection per stream, shared by viewers, recordings, the probe, relay legs and standbys | — | — | — | shipped (always on, D-92) |
| In-stream recovery and hot standby | A relay that splices a new leg or a ready standby into a play when the feed stops | — | ✓ | ✓ | gated (Settings → Playback) |
| Relay timeline renewal | A fresh leg after a shared-connection reconnect | — | — | — | on whenever in-stream recovery is (D-92) |
| Recordings | Scheduled from the guide, made on the server, ad-break detection, playback with break skipping; on the web, Recorded (Continue watching, the Library with a filter), Scheduled and Recurring, watched marks, choosing several, and delete or cancel with a 10-second Undo | ✓ | ✓ | ✓ | shipped |
| Segmented recordings | Watch a recording from the start while it records; survives restarts and failover | — | ✓ | ✓ | always on (D-48) |
| Offline downloads | A finished recording downloaded to the iPad or iPhone over Wi-Fi, in the background (resumes after an interruption), to play with no connection, also from the Offline screen; Sign out deletes them (#374) | — | — | ✓ | implemented |
| Recording rules | Sport follow and series rules, de-duplicated | ✓ | ✓ | ✓ | shipped |
| Sport events (C-I) | Sport recognised per programme across every channel, with a follow list, replays and a 72-hour horizon, checked against ESPN's free fixtures | ✓ | ✓ | ✓ | shipped |
| Live now dashboard (C-O) | Live and upcoming games with scores, Hide scores and delay settings | — (the web reads C-R since Web 3) | older builds | older builds | retired (server 4.0.0) |
| Sport pages | The front page, a page per sport and league, F1, cricket and events, with the record menu (see Sport below) | the front page only: Catch up, Live now, Coming up, Upcoming | the front page only (app 1.26.0) | iPad: the front page only (app 1.26.0); iPhone: ✓ until its new Sport home | shipped |
| Search | One search from the top bar of every page (D-66): games and programmes on now or later, teams, recordings and channels in one ranked list with filter pills; a press plays or opens, ⋯ is the menu; recent searches kept per browser (C-Y, #57) | ✓ (a page; grouped by kind on a phone) | ✓ (its own tab since 1.1.0, filter pills) | (D-66) | shipped |
| Status (web Settings › Status) | What is playing and recording, providers, the last 7 days, "Needs attention", details on demand | admin | — | — | shipped |
| Top Shelf | Favourites as rendered cards with play links | — | ✓ | — | shipped |
| Device pairing | Pair an Apple device by approving a code in the web app | admin | ✓ | ✓ | shipped |
| Backups and webhook | Nightly database backup; one webhook URL for provider down, recording failed, licence expiring, guide running out, recordings stopped for low disk space, sport fixtures unreadable for two days and back | admin | — | — | shipped |
| App alerts (C-AD, #487) | PigTV's own alerts: a favourite's game starts soon, moved or was called off, Remind me, the favourites' weekend; a recording is ready, went wrong or clashes with another; for admins, a provider, the disk, a subscription, the guide, a new device, backups; a switch for each kind, quiet hours, never a score. Nothing happens without Apple's push key and a registered device | — | — | (the app's part is to come) | gated (server only) |

## Sport

Agreed with Mark on 30 Oct 2026 (decision D-33). It supersedes the per-sport "next 72 hours" views and the team-follow
logic of the old dashboard design ([`archive/SPORTS-DASHBOARD-DESIGN.md`](archive/SPORTS-DASHBOARD-DESIGN.md)). The
rebuild is #21.

### Why

Sport is the reason PigTV is opened about 90% of the time. The TV guide already serves everything else well. A list of
"what is on and what is next" is not engaging; a page shaped like the sport (the race weekend, the round, the ladder)
is. Reference that prompted this: sportset.app (an idea to learn from, not a design to copy). We already do better on
recording, provider failover and the "Live now" dashboard; we will not copy its generic "channels about this sport"
lists, which the guide covers.

### Shape

- **Sport has two levels.** A front page, **Live now** (the existing dashboard, reassessed), and **a page per sport**
  with its own design, chosen from inside the Sport area.
- **Each sport page covers:** what is live (with live scores and one press to join the coverage), what is next, the
  last round or last session's results, standings, and the upcoming schedule. No fixed 72-hour window: the schedule
  comes from the sport's data, and a session or game is linked to a broadcast once the guide carries it (~24–48 h out).
- **Event sport (F1):** the next race weekend leads: circuit, every session (FP1–3, Sprint Qualifying, Sprint,
  Qualifying, Race) with dates and times, live indicator and join, results filling in as sessions finish, both
  championships.
- **Fixture sport (NFL, AFL, NBA, MLB, league football):** the next round with times, live scores, last round's results,
  standings, and whatever else the data makes obvious.
- **A sport page has a tab per followed league** (Football → EPL, Champions League), each with standings, the last
  round and what is next. What is followed, and how, is under [Following](#following-sport--league--team) (D-41).
- **Hide scores is one switch per account in Settings,** covering every page: scores, results, standings, finishing
  orders, championship points and form.
- **Live scores are essential.** The pages degrade honestly when the data feed is missing; Live now, the guide and
  playback never depend on it.
- **Reminders (the bell):** a reminder on a future session or game. On iPhone and iPad it is a real system notification
  (scheduled on the device from the known start time, refreshed when the schedule changes), with Watch opening the app
  on the coverage. On Apple TV, which has no notification banners for apps, it is an in-app banner over whatever is on
  screen, playback included. Recording is a separate action.
- **Recording from Sport:** record a session or game; every game of a followed team is its switch in Settings › Sport.
- **Preferred channels per sport:** a sport (F1 alone is on 15–20 channels) has an ordered channel preference, set from
  the record sheet or a channel's options ("use this channel for Formula 1"). Default order: UHD before FHD before HD,
  then favourites. Watch and recording both use it; a recording falls back to the next channel if the first is
  unavailable at the start.
- **Circuit maps:** the ESPN feed supplies its own circuit maps (light and dark: sectors, start line, speed trap and
  highlighted straights). It has no corner numbers or labelled DRS zones; those would need a second, unofficial source
  and are not planned. Official F1 logos and fonts are not used.
- **Built from shared parts:** a few page templates (race weekend, rounds, knockout competition, cricket) plus
  sport-specific modules, so each page feels bespoke without ten hand-built screens per platform.

Design notes for the build are in [`DESIGN.md`](DESIGN.md) › Sport pages.

### Following: sport → league → team

Agreed with Mark on 1 Nov 2026 (D-41). It replaces the household follow list of D-39 and the admin keyword list as what
a person sees; recording rules and guide sport detection stay household-wide.

- **Per account,** in a Sport section of Settings on every platform, synced to every device signed in to it. A new
  account starts with nothing followed.
- **Sport, then leagues (at least one), then optional teams or individuals.** The team list holds each team of the
  chosen leagues once; a followed team is highlighted in every chosen league it plays in, and nowhere else. The app
  suggests the team's other competitions when it is followed and when it gains a fixture in a new one; "No thanks" is
  remembered. A sport with one league picks it automatically and its page has no tabs. Removing a league removes, after
  a warning, the teams that play in no other chosen league.
- **What is followed:** teams in team sports; drivers in motorsport (a constructor means following both its drivers);
  players in tennis and golf; fighters in UFC. Men's and women's sides are separate teams.
- **A followed team always shows its next game**, however far ahead (Mark, 4 Nov 2026, #223), from ESPN's schedule
  for that team; off-season, when ESPN lists none, it shows nothing.
- **Groups** where the feed has no fixed league: *International (men)* and *International (women)* in cricket and
  football take in tours, qualifiers, friendlies and World Cups by themselves. Tournaments show in full; tours,
  qualifiers and friendlies only for followed nations (all of them when none is followed).
- **Order:** the account's order of sports and leagues sets the sport tiles, sport-page tabs and dashboard rows; on
  the Live dashboard a league with a live game moves to the top until it ends.
- **Games come only from the fixture.** The guide attaches channels to a game and never creates one; a game without a
  matched airing says "No TV listing found".
- **"Record every game"** on a followed team makes a household recording rule on that team's fixture; its recordings
  are kept until deleted (D-42). In a clash the recording scheduled first wins and the other is flagged.
- **Coverage before play** reads "On air · starts 3:10" (live dot, Watch) from the coverage's start when play is within
  about 30 minutes (D-42).
- The leagues followed by any account decide which guide programmes are sport; the admin keyword list is retired (D-42).

The curated list (no search beyond it):

| Sport | Leagues | Fixture source |
|---|---|---|
| Australian football | AFL, AFLW | ESPN; AFL's own API |
| Football | Domestic leagues: EPL, Championship, Scottish Premiership, La Liga, Bundesliga, Serie A, Ligue 1, Eredivisie, MLS, A-League · Domestic cups: FA Cup, League Cup · European club competitions: Champions League, Europa League, Conference League · Women's: WSL, A-League Women · International (men), International (women) | ESPN |
| Cricket | International (men), International (women) · Franchise: IPL, BBL, WBBL, SA20, The Hundred · Domestic: Sheffield Shield, One-Day Cup, WNCL · Other: All other cricket (#230) | ESPN |
| Rugby league | NRL (with State of Origin), NRLW | ESPN; Champion Data |
| Rugby union | Super Rugby, Rugby Championship, Six Nations, Rugby World Cup, Premiership, Top 14, Champions Cup | ESPN |
| Basketball · American football · Ice hockey · Baseball | NBA, NBL, WNBA · NFL · NHL · MLB | ESPN |
| Motorsport | F1, IndyCar, NASCAR Cup, MotoGP, Supercars | ESPN; MotoGP's API; Supercars' calendar page |
| Tennis · Golf | Grand Slams, ATP Tour, WTA Tour · Majors (the four men's; the women's stay under LPGA), PGA Tour, DP World Tour, LIV, LPGA | ESPN |
| Combat · Netball | UFC · Super Netball | ESPN; Champion Data |

### Scope and order

- **Apple TV first,** then the other devices one at a time; the order and per-element status are in
  [`../ROADMAP.md`](../ROADMAP.md) › Parity and [`PARITY.md`](PARITY.md).
- **History:** the last round and last session only.
- **First mock-ups:** F1 (event), AFL or NFL (fixtures), Cricket (hardest), and Live now reassessed; then Football's
  competition picker.
- **Parked:** scores, tables or timing over the picture while watching (with the planned rework of the player overlay).
- **First step:** a data survey of the free ESPN feeds for every followed sport (AFL, F1, EPL, Cricket, MLB, NFL, FA Cup,
  UEFA, Championship, NBA, plus a World Cup-style tournament) to decide what each page can honestly show.

The first step, the data survey of the free ESPN feeds, ran on 30 Oct.

### Live now: requirements (29 Oct)

These were set for the Live now dashboard (C-O) and still hold where the vision above does not replace them. Superseded
by the vision: the rolling ~72-hour sport/team views (sport pages take their place) and guide-only game cards (games
come only from the fixture, D-41). Hide scores is per account again (D-41 replaces D-30's single household switch).

- Sport opens on a game-first dashboard: discover games, then find their TV broadcasts. Show all games matching
  existing follows/categories, including games without a matching channel. Preserve the current sport/team views for
  future events, explicitly retaining their existing rolling ~72-hour window (including Cricket games two/three days
  ahead). This is a new front page, not a replacement for those views.
- Today contains upcoming and live events. A finished game may remain for an hour, visibly ended and **not selectable**;
  never tune its former channel, which could now show something unrelated. The hour is a proposed default.
- A live card selects the preferred currently valid channel using the existing playback flow. Long press retains
  other-channel and event/recording options. Upcoming cards retain the existing event page and scheduled actions.
- Spoiler avoidance belongs to a person/profile and follows them across devices. Hide scores, keep teams and game
  progress, retain every otherwise valid action. Mark accepted using existing user accounts initially; a shared TV
  uses its pairing account. A household profile chooser is deferred.
- Free data only; ESPN is the first candidate. Adjustable score delay with a sensible default.
- Every league in the current sports feed is essential; design sport-specific cards rather than one generic score box.

Read-only configuration inspection authorized by Mark on 29 October found these exact followed keywords:
**AFL, F1, EPL, Cricket, MLB, NFL, FA Cup, UEFA, Championship, NBA**. No sport-marked categories were configured.
Only names were read; no playback, provider connection, recording or server mutation was made.

Use sport shelves as the starting layout (selected mockup); keep the grid as comparison material. Apple TV first,
then iPhone/iPad and web. Today shows matching upcoming/live games, ongoing games across midnight and one-hour delayed
recent finals; finals cannot launch playback. Existing sport/team navigation keeps its rolling ~72-hour schedules,
including cricket two/three days ahead. Do not replace those views with today's slate.

All existing feed follows are essential: AFL, F1, EPL, Cricket, MLB, NFL, FA Cup, UEFA, Championship, NBA. Keep unmatched
games and sports with missing score fields visible; tell Mark exactly which sports/fields are affected. Free feeds
only. F1 is session-only (GP/session/circuit/start/broadcasts); no laps, positions, scores or live timing required.

Select a currently watchable card through existing preferred-channel resolution; long press offers existing event,
other-channel and recording actions. No match must not silently choose a generic sports slot. Revalidate the airing
at selection. Distinguish confirmed LIVE, UPCOMING, break and ON TV NOW; an airing alone never establishes live play.
Reuse yellow/red availability indicators with explicit text/icons; distinguish recording from unavailable channels.

Existing accounts are profiles; a paired TV uses its approving account. Hide scores and score delay sync per user;
default delay 90s, configurable 0–300s. Neutral teams/progress remain visible while scores and result-derived details
are absent. Server timezone defines today (fallback Australia/Melbourne). Household profile switching, paid feeds,
automatic score/video alignment, alerts and playback-engine changes are outside this feature's initial scope.

## Non-goals

**Not planned:** AV1, more users, reviving VOD, access from outside the VPN, AirPlay/PiP, a session keep-alive. **Kept on
purpose:** the non-VAAPI encoders.

The Apple client's deferred choices (no session keep-alive, no AirPlay, no VOD; release policy later) are decision D-12.

## Known limitations

Problems a user would notice. Technical limits are on each area's page under ARCHITECTURE.

### Live TV

- On servers 0476 to 0502 with scores switched off, the Apple app's Sport tab shows the front page's error state; from 0503 the front page is served without game cards. Scores are off only when ESPN fixtures are (`PIGTV_SPORT_FIXTURES=0`; D-87).

- **The provider cuts the connection about 38 s into a play on some channels and resends ~19 s of old content** (§2). ffmpeg
  rebases the timestamps, so the player neither freezes nor rewinds, but the viewer sees a short repeat and the stream sits
  ~19 s further behind live. When the rebase goes wrong instead (a timestamp loop, Fox Footy 3 Oct) the session is ended and
  restarted cleanly (0191). B3's ingest is the structural fix.
- A channel can still fail to start during a provider outage when no backup carries it; the viewer sees the C-B message and
  a Retry button.
- In-stream recovery and the standby: the limits in §3.

- **TNT Sports 4 on Strong8K: sound 2–3 s out of step with the picture.** The offset is in the feed's content, not its
  timestamps (the server copies both streams and keeps them within 0.03 s), and no other carrier can stand by for it.
  Mark lives with it (27 Oct, D-20); kept here so it is not investigated again. Finding FR-14 in
  [`archive/FINDINGS-2026-10-30.md`](archive/FINDINGS-2026-10-30.md).

### Recordings

- While ESPN cannot be read, rules record the games last stored, never a guide listing alone: a game moved or added since is
  missed. PigTV warns after 24 hours and calls it critical after three days, if a notification address is set. Past the days last
  read, Search and the Guide's live marks still take a listing as it is, so a replay may show as live (#458).
- A game ESPN gives a new id may be recorded twice (#458).
- When ESPN lists a day's second game hours too late, with a time it calls certain, a team's or one-game recording rule waits
  until ESPN corrects it; "Record every game" records it by its listing (#458).
- Segmented recordings (R3) need room in appdata for the longest recording (twice that while someone watches an HEVC one
<<<<<<< HEAD
  from the start). Ad breaks are detected after the recording finishes, from its MP4,
  while nothing records. A recording under about 10 minutes, or a channel whose marks never change, is left to Comskip, which finds fewer.
- A rule that finds a game's broadcast already on air records it from that moment, until the game ends (Mark, 24 Dec 2026), when
  the guide lists no later showing. A later one is recorded instead, even one that joins the game part way.
  Only while nothing else is recording or due before its end, one such game at a time; it stops, with what it has, just before another recording is due.
||||||| parent of 18ce2df9 (A record rule records a broadcast already on air, from that moment until its game ends)
  from the start). Ad breaks are detected after the recording finishes, from its MP4.
=======
  from the start). Ad breaks are detected after the recording finishes, from its MP4.
- A rule that finds a game's broadcast already on air records it from that moment, until the game ends (Mark, 24 Dec 2026).
>>>>>>> 18ce2df9 (A record rule records a broadcast already on air, from that moment until its game ends)
- Rules (R5) see as far as the guide does (sport 72 h, series 7 days); a series rule is per channel.
- When the main provider changes, a programme booked on both is one recording only when that is certain: the same title (or game), at nearly
  the same time, not known as two episodes. Guides that name it differently leave two bookings, and both record.
- A favourite taken off on the main provider that took over with server 4.3.9 or 4.4.0 still counts as being on the old one when that is deleted; those versions did not note what moved.
- The recordings folder must be on a volume Docker sees live (§1 Deployment). The server checks it at startup and every
  15 min and warns on Status, but it can't fix a Docker mapping.
- A viewer who chose "Keep watching" blocks a due recording for the whole programme (an unanswered prompt hands over after
  3 min).
