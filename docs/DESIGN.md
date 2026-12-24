# PigTV design

How PigTV should look and feel on each platform. The brand itself (artwork, tokens, the kit's tools) lives in
**PigBrand** (`../PigBrand`); this page holds what PigTV takes from it and the UX rules that are PigTV's own.
Implementation detail stays with the code: the Apple client's `docs/ARCHITECTURE.md` › Branding implementation, the web
app's `public/css/`.

## Principles

- **Picture quality and stability come first**, then less overhead and complexity; stability outranks channel-change
  speed (decision D-1).
- **Sport first.** Sport is why the app is opened about 90% of the time ([`PRODUCT.md`](PRODUCT.md) › Sport).
- **One player on the TV**, PigTV's own, driven by the remote; iPad and iPhone get PigTV's own large touch controls
  (D-4, D-6).
- **Honest states.** A screen says when data is missing, delayed, unavailable or ended, and never tunes a channel that
  may now show something else (a finished game is not selectable).
- **No surprise takeovers.** Taking another device's stream is always an explicit choice; browsing and focus never take a
  provider connection.
- The web app is admin plus light viewing (D-4): complete and safe for administration, simple for watching.

## Apple TV and iOS patterns

- **Design rules:** page background `PigPageBackground` (tab roots use `.pigPageBackdrop()`, build 32) (set explicitly on every page — Guide, Recordings and Settings gained it in build 28; without it tvOS shows its blurred grey system backdrop in dark mode); surfaces `Color.guideCell` + `PigSurfaceButtonStyle` (pink accent outline on focus); selection chips `GuideFilterStyle` (now internal, in `TVActionStyle.swift`); tvOS type scale in `GuideTypography` (guide) and `DetailType` (detail pages); player overlays force dark scheme and provide an opaque fallback for Reduce Transparency. **Pink is `Color.pigAccent`** (the asset colour), never `Color.accentColor`: on tvOS `accentColor` resolved to white outside a NavigationStack, which is why the unreachable screen's Try again was a blank white capsule (fixed in build 28). `PigPrimaryButtonStyle` is 26 pt semibold on tvOS (was `.headline`, 38 pt, which dwarfed the capsules beside it); on tvOS it rests translucent white and turns rose only when focused (S5, D-85); on touch it stays rose. New screens reuse these rather than defining new styles.

- **App-wide standards (D-85):** live = red dot + red status text, no LIVE badges (a programme not yet on air shows a
  provider's live flag as grey text, no dot); off-screen hints about 28 px at 45%; brand colours stay on sport chips and
  team banners; follow = pink tint + star after the name (favourite channels too); Apple TV buttons white at rest, rose
  focused, 26 pt semibold and at least 56 pt high, with no Cancel or Back button (Menu goes back); text on a coloured
  banner or over video is solid white; only focus draws a ring; spare height goes to even gaps between sections.
  Recording marks are rose; red is live only. Quality badges (UHD, SD) are neutral. Admin screens take only the live and
  recording marks; their layouts stay.
- tvOS: prefer an in-page choice (`confirmationDialog`, or the page switching its own state) over another full-screen
  cover layer; stacked covers can strand focus (W6, the client's `docs/ARCHITECTURE.md` › Known limitations).
- **Pop-ups (S16, 1.12.0 on the Apple TV, 1.11.1 on the iPad):** a centred card over the page it came from, never a
  page and never stacked (a second replaces the first). The page behind is blurred 6 pt under a 15 % scrim, no frost;
  Reduce Transparency gives a solid dim. The card fades and grows from 94 % to 100 %; Reduce Motion fades only. The
  Apple TV keeps the system full-screen cover (its focus containment, Menu and focus return) and blurs a capture of
  the page taken as the pop-up opens; the iPad hosts its cards in one overlay over the real page.
- **Quality, not channel (S17):** wherever a feed is chosen, to watch or to record, the choice is labelled Quality and
  each option reads quality first ("4K · 50 fps", "HD 1080", "SD", "Quality unknown") with the channel's name under
  it and no channel numbers, a ✓ on the one chosen. Places that name a real channel and choose nothing keep the
  channel. On the Apple TV, Select on a game plays its best feed at once and the player's Quality list is the only
  watch-side choice (a feed picked there is kept for that game).
- tvOS text is read from ten feet: check sizes on the TV, not only in the simulator (#116).

### iPad standards, chosen 14 Dec (iPad parity round 1; app 1.8.0)

Every iPad screen follows these (`userInterfaceIdiom == .pad`, both orientations, the 13-inch 1376×1032 and the
11-inch 1180×820). Sport has them from 1.8.0; the Guide (1.9.0), the players (1.10.0) and Recordings, Search and
Settings (1.11.0) take them in their own builds. The code's numbers are `PadMetrics` (`PadLayout.swift`).

- **A1 One screen.** No part of a page sits below or beside the screen: nothing scrolls to reach a part. Spare height
  goes first to more content, then parts grow up to their cap, then the gaps even out. Empty space is fine when there is
  little content.
- **A2 Pop-ups, not pages.** What opened a new page opens a centred card over the dimmed page (`PadCard`): three widths
  (420, 640, 960, never wider than the screen less its margins), the card hugs its content, cards never stack (a second
  replaces the first), a list in a card splits into columns before it would scroll, and a tap outside closes it. The
  Record card is the model. 1.8.0 moved Choose a channel and the full games list (the sport event page is gone since
  1.12.0).
- **A3 Apple TV structure.** No header row; the pig sits top-left on the tab line (x = page margin, y 28, 36 pt); the tab
  bar is the system's (y 24, 44 high, centred). Five tabs (Search as a tab) come with Search in 1.11.0; until then the
  iPad keeps four tabs and the tabs not yet rebuilt keep their header (Mark, 14 Dec).
- **A4 Touch translations.** Tap is the TV's Select; what the TV shows only on focus is always shown (game tiles are
  always open); touch and hold is the TV's long press.
- **A5 Back.** A page reached from a tab shows "‹ Sport" (rose, 14 pt semibold) on its own line above its title; tapping
  the tab and swiping from the left edge also go back.
- **A6 Metrics.** Page margin 24 pt (13-inch) and 20 pt (11-inch); grid gaps 8 pt; 16 pt above a section label, 8 below;
  type at least 12 pt; touch targets at least 44 pt (the visible pill may be 36). S1–S15 and N1–N12 apply as on the TV.

## Web patterns

- Navigation, in this order: Sport · TV Guide · Recordings · Settings, for everyone, in one glass pill between the pig
  and the round Search button; below 768 px (the iPhone design) the same four are a tab bar at the foot. Settings is one menu:
  Yours (Sport, TV Guide, Appearance, Account, About) and, for admins, Server (Status, Providers, Channels, Recording, Playback,
  Devices, Users), each row with one short state line; on a phone the menu is its own screen and a row opens its page.
  There is no Home and no Live TV page (D-94): the app opens on Sport, and old `#home` and `#live` links land there.
- Search is a page (the iPad's): one field, pills with counts, one ranked list of 70 px rows, no buttons on them; a press plays or opens,
  ⋯ or a right-click is the menu. On a phone (the iPhone's) the field and Done take the top bar's place and results are grouped by kind.
- The player (Dec 2026 web design; the iPad's) fills the window over the page it was opened from, always dark. Top: Close (stops, back
  to that page), Picture in picture (that page with the picture floating; "Keep playing" with a bar at the foot where the browser
  can't float it), Volume, Full screen. Leaving the floating window, closed or sent back, brings the player back as it was. Middle: ±10 seconds and pause. One card at the foot: what is on, 48 px round buttons with
  their names under them, and the progress line with Live or Go to live. Lists open above their button; the button is rose while its
  list is open, the row playing has a rose ring. A game shows its score there, and Live games and Quality (S17: quality first)
  in place of Favourite and Channels. ↑ ↓ and Page Up/Down change channel. Phones: the same card, full width.
- TV Guide (Dec 2026 web design): one band (the category list; Now, Tonight, Tomorrow and the next weekday in full), logo tiles
  132 × 70, about 3 hours across, now 20 minutes in. A click on what is on now watches it, on a later programme opens its
  window, on a logo lists that channel's programmes; ⋯ (pointing), a right-click, the menu key or a held finger opens the
  window at any time, and Favourite on a logo. The wheel, a trackpad or a drag moves it. Below 768 px: one row per channel, on now and next.
- Text: body, labels, form fields, buttons and list rows are 16 px; secondary text (captions, tags, counts, times) 14 or
  12 px, never under 12. Two recorded exceptions, denser but never under 12 px: the TV Guide grid (Mark, 10 Nov;
  recorded 11 Nov 2026), and admin tables at 14 px so names fit (Mark, 11 Nov 2026).
- Every viewing action is a real button or link with keyboard semantics (the 15 Oct review's F4); native browser buttons
  and dialogs keep focus.
- A setting saves only its own key and says "Saved" or shows the server's error (#9 is the open defect).
- A destructive action, bulk or single, either has Undo or confirms (#16). One that can be put back, or held back
  until the notice ends (stopping a sport, a team or a recording rule; unfollowing a team or a person, Apple TV and iPad
  since 1.16.0, with "Unfollowed Arsenal · Undo" in place of the "Unfollow Arsenal?" question; switching off a sport's
  last competition, which stops following it (its team rules then book nothing until you follow one of its competitions again); approving every pending link, which is sent only
  when the notice ends; deleting a recording, or several with Select several ("3 recordings deleted · Undo"), Apple TV
  and iPad since 1.17.0; removing an iPad download, since 1.17.0 in place of the "Remove the download?" question), happens at once with the 10-second Undo (`UI.undoable`: what waits is sent once, also when the
  page is left or hidden or before sign-out; never after Undo; focus goes to Undo for a keyboard user). One that cannot
  (delete a provider or a user, sign a device out, stop every stream, stop a recording in progress) asks first, and the
  question names the action and what goes with it.
- **Words** (#276), the same in every label, button, hint, notice and empty or error state:
  **provider** (never "source" or "playlist"; the field is the "M3U address"), **guide** or **TV Guide** (never "EPG",
  except the admin matching screens, where it names the provider's EPG id), **Sport** (never "Sports"),
  **Sign in** / **Sign out** (never "Log in" or "Logout"), **favourite** (never "favorite"), **Hide scores** (never "spoiler-free" or "spoilers"; a page says "Scores hidden" when it is on). Sentence case ("Save recording
  settings"); proper names keep capitals. No "!" and no emoji or glyph in a label. "Loading…" with the one ellipsis
  character. A button names the thing and the action ("Save recording settings", never "Save", "OK" or "Confirm").
- One rose button (`btn-primary`) per screen or Settings tab, at rest (web and touch; Apple TV buttons are white until focused, D-85); a per-row action is always secondary, a translucent white fill with no outline; a dialog is its own screen.
- Secondary buttons are a translucent white fill (`--color-fill-secondary`: 10% white on dark, 6% black on light), never
  outlined; the keyboard ring is drawn on `:focus-visible` only and hover never draws one (D-85).
- No selected rows (D-85, rule 26): the channel playing has a rose ring in the player's Channels, a favourite channel by
  the follow tint and a star after its name; the TV Guide marks now with the time in a rose pill and shades the part of an
  on-now programme already gone. Selection is a tint on pills and chips only.
- A failed action says what could not be done, in plain words, and adds the server's sentence only when the server worded
  it for people (a 4xx answer); anything else is a fixed sentence and the detail goes to the console (`UI.errorText`).
- Every date or time goes through `UI.time` / `UI.clock` / `UI.date` / `UI.dateTime` / `UI.dateRange`, never seconds; a
  figure (count, size, time, number) carries `pig-amount`. The page title and the address follow the place
  ("Settings · Recording · PigTV", `#settings/recording`); Settings tabs and sub-tabs are in the address.
- Recordings (Dec 2026 web design; the iPad's): Recorded, Scheduled and Recurring behind three buttons. Recorded is Continue watching
  (one sideways row) over the Library: one card a game or programme, one for a game's parts or a series' episodes, three across, two
  below 1024 px, one on a phone. One that failed or was missed is an amber card in its place, its reason in its pop-up. No buttons on
  a card: a press plays it or opens its pop-up; the rest is in "⋯" (shown on hover, focus and touch; right click opens it too).
- The picture card (`components/GameCard.js`): the two sides' colours, kept dark enough for white text, in both themes. The pop-up
  (`components/PopUp.js`): a coloured heading and rows, in the middle, at the right for a list, a sheet on a phone; the page
  behind has a 6 px blur and a 15 % scrim. Every dialog fades and grows (Reduce Motion: a fade). One rose button at the foot, red
  words for cancel or stop, no Cancel or Done: Escape or a click outside leaves it (× shows for the keyboard only).
- Recording a game: Quality (quality first, its channel under it), Extra time (`components/ExtraTime.js`) and Record game. Every game
  of a team is its switch in Settings › Sport.
- The recordings player has the live player's card (`recordings/Controls.js`): a line that is dragged, with a preview picture; Auto-skip
  (kept in this browser) and Audio & subtitles; Skip break (amber) and Go to live (red) in their own place on the line. A game shows
  both sides with "v", never a score.
- Deleting, cancelling and stopping a rule happen at once with a 10-second Undo, on every page. What asks first: stopping a recording
  in progress (`PopUp.askStop`), and deleting a card put together by its title. Dates use `UI.dateTime`, `UI.dayHeading`, `UI.dayTime`.

## Brand

### PigTV brand standard (PigBrand guide 1.8.1, token values 1.7.0)

The source of truth is the PigBrand kit: guide 1.8.1, token values 1.7.0, plus the 1.9.1 status text shades `--color-success-text`, `--color-warning-text`, `--color-error-text` in `main.css` (`PigBrand/docs/pig-family-brand-guide.md`, `docs/integration.md`, `tokens/brand-tokens.json`). The vendored `pig-glass.css` and `pig-radiance.css` carry the kit's 1.9.0 stamp, a version stamp only: their values are unchanged since 1.7.0. This note only records what PigTV takes from it and where. When the kit changes, re-copy the files below rather than editing them here.

#### What PigTV vendors

| PigTV path | From the kit |
| --- | --- |
| `docs/brand-tokens.json` | `tokens/brand-tokens.json` (1.7.0), copied verbatim. |
| `public/css/pig-radiance.css`, `public/css/pig-glass.css` | `tokens/pig-radiance.css`, `tokens/pig-glass.css`, copied verbatim. Do not edit them. |
| `public/img/brand/` | `assets/products/pigtv/`: `mark.svg`, `wordmark-{light,dark}.svg`, `lockup-{horizontal,stacked}-{light,dark}.svg`, and from `icons/`: `favicon-{light,dark}.ico`, `web-small-{light,dark}.svg`, `web-{light,dark}-{180,192,512}.png`. |
| `public/site.webmanifest` | Based on `web-manifest.example.json`, with real URLs (`start_url` and `scope` are `/`). |
| `public/js/vendor/hls-1.5.7.min.js`, `hls.js-LICENSE` | hls.js 1.5.7, `dist/hls.min.js` from the npm package (sha256 `a78b3603…360b`, checked by `test/web-vendored-assets.test.js`); Apache-2.0. Bundled so the web player needs no internet. Not in `package.json`. |
| `public/css/fonts/Inter-latin-wght-normal.woff2`, `Inter-latin-ext-wght-normal.woff2`, `OFL.txt` | Inter 4 variable, Latin and Latin Extended subsets (the package's own `unicode-range`s), from npm `@fontsource-variable/inter` 5.3.0; SIL OFL 1.1. One file covers weights 400-700 (two `@font-face` rules at the top of `main.css`). |

`*-light` files are for light backgrounds (dark text), `*-dark` files for dark backgrounds. The palette is the same as 1.0 and lives in `public/css/main.css` as `--color-*` tokens (dark in `:root`, light in `[data-theme="light"]`). `public/js/theme.js` always writes the resolved `data-theme` on `<html>`. A small alias block in `main.css` defines every `--pig-*` role the vendored CSS reads as `var(--color-...)`, so it follows the theme.

#### Identity

PigTV uses its own product pig (a pig-shaped TV screen), never the generic family pig. The web's top bar shows the mark alone (`.nav-pig`, as on the iPad), the sign-in page the stacked lockup (`.login-lockup`), the loading splash the mark. Use the supplied SVGs at their intrinsic proportions and do not reassemble a pig and wordmark by hand. The accessible name "PigTV" appears once per lockup (`role="img"` and `aria-label`).

#### Classes in use

| Class | Where |
| --- | --- |
| `pig-canvas-bloom` | `<body>` of `index.html` and `login.html`: the corner bloom on the canvas. `#app`, `.main-content` and pages stay transparent so it shows in gaps; cards and bars are opaque above it. The live player area is an opaque media surface. |
| `pig-splash` | The app's start-up splash, `#app-splash` in `index.html` (`.page-splash`), outside every page: mark centred, "Loading PigTV…" below, `--pig-r` about 1.35 times the visible pig. `app.js` removes it as soon as the first page is shown (no timer, no minimum time). |
| `pig-glass` | The pill that holds the tabs, only (the floating control layer). |
| `pig-amount` | Figures only: channel numbers, EPG times, recording times and sizes, Status page durations, times, sizes and counts, backup link counts, the player quality badge. Wrap the figure in a span when it sits in words. |

#### Rules

- Glass is for the floating control layer only. Never on cards, lists or content, and never on the player. Playback keeps its protected dark surfaces (`.watch-*`, captions and overflow menus). The phone's tab bar is an opaque Surface.
- Radiance is never behind forms or reading content. The sign-in halo sits only behind the pig of the lockup. With `prefers-reduced-transparency` the halo and bloom are removed and glass becomes a solid surface.
- Only one primary action per screen is full-strength accent (`.btn-primary`) on web and touch. On Apple TV every button is translucent white at rest and rose only when focused (D-85).
- Playback surfaces, channel artwork and programme artwork keep their own colours.

#### Guide 1.8 product review (10 Nov 2026)

The Apple client was reviewed against guide 1.8.0 ([#279](https://github.com/maroge1990/PigTV/issues/279)). Of the 12 rows of
the 1.7 to 1.8 upgrade note, 4 pass, 7 fail and 1 cannot be told. On Apple TV, all 10 custom focus treatments suppress the
system effect and none uses the system lift. Loading is a bare spinner on 12 of 17 screens, and the splash shows on every
cold launch. There are 81 tvOS uses of text under 23 pt, and no Increase Contrast fallback. Apple TV fails identity, states,
words, focus and minimums; iPad and iPhone are partial on most.

Since Apple 198 to 203 (11 Nov 2026, #279) the Apple TV's focus is one shared treatment (a lift, the pink ring outside the
control and the focus tint), no tvOS text is under 23 pt and every focus target is at least 56 pt, each held by
`BrandRulesTests`; Settings shows a summary on focus and opens a page on a press. The other rows were unchanged at 203.

Since Apple 204 to 208 (11 Nov 2026, #280) every screen on Apple TV, iPad and iPhone draws loading (page-shaped placeholders that pulse, still under Reduce Motion), empty (the small pig, a title, one sentence, one button) and error (the pig in a retry ring with "Try again"; content stays under a slim notice when a refresh fails) from shared components; the splash shows only while loading; no code reaches the screen; figures are rounded and tabular; Increase Contrast, Reduce Transparency and Reduce Motion have fallbacks. Simulator only until Mark's device check.

**Web, 11 Nov 2026 (#276).** The 12-point product review (brand guide section 16) was re-run on the web app on 11 Nov 2026 at build 0541, against the rig's screenshots, the keyboard pass and the code. Eight points pass (identity, hierarchy, words, figures, focus, glass and radiance, launch, icons), three pass with a note (states, because the guide and channel list load as a spinner block rather than the grid's shape; minimums, which carries Mark's recorded exceptions for the TV Guide grid, the Live TV channel list and the admin tables, all never under 12 px; accessibility settings, where 200% zoom and the Increase Contrast and forced-colours renderings were not shot), and one fails: colour, because the light theme's success and warning colours are under 4.5:1 as small text and on the status tags. Open leftovers: the off-switch edge and bare Settings fields are too faint or small, and the touch and phone items listed in the batch's issue. At build 0502 the result was 2 pass and 10 fail.

## Sport pages

The rules every sport page follows today, on every platform. The layouts are D-43 (Apple TV, below), D-44 (iPad and
iPhone) and the web's parked pages; the October mock-up notes they replaced are in
[`archive/DESIGN-SPORT-2026-10.md`](archive/DESIGN-SPORT-2026-10.md).

- **What a page shows:** the banner (below), then the sport's own content. No section tabs and no season calendar: the
  championship is on the page, and the next race weekend or round is enough.
- **Fixture sports** open on the current round, with the last round to switch to (chronological order); standings sit on
  the right with Division, Conference and Overall views where the league has them, the whole column without a followed
  team, below the team card with one.
- **Layout:** stat values (lap length, lap record) never wrap; lists side by side are symmetric (ten results beside the
  top ten drivers and constructors); paired actions sit on one line ("Watch at kick-off", "Record every Packers game");
  no redundant labels ("Week 8", not "Week 8 · this week"). Spacing and alignment are checked on the real screens.
- **Scores:** a team's badge beside every score, the monogram disc only as a fallback. Hide scores keeps neutral
  progress (Q4, 2nd session) and hides scores, situations and results; without the scores feed the page says so once
  and shows the guide's channels and start times. Never invent a clock, a leader or 0–0.
- **Channel quality labels:** UHD / HD / SD read from the channel's name today (FHD counts as HD); where a channel has
  been played, the measured stream (resolution, frame rate, HDR) confirms it, never a background probe.

### Sport front page, chosen 8 Dec (D-84)

Replaces the D-43 banner on the front page (sport pages keep it for now). Built in server 0927 and Apple 421.

- **Banner cards, one per follow,** in a peek carousel: the featured game (title, one rose action, session tiles for an F1
  weekend or a Test's days), then a bar with a ladder slice (the follow's row and its neighbours, no heading) and the
  last five games plus the next as logo tiles. A tile shows a result chip bottom-left ("–" when hidden) and a recording mark:
  a 22 px dark disc with a rose ring (will record), dot (recorded, not watched) or half dot (partly watched), 10 px in
  from the top-right (rule 41); the focused tile widens to its name and competition (or date). A
  future game opens the long-press menu (D-44); every tile and card keeps it.
- **Focus on the cards:** lift and rose ring, no pink fill (D-84's exception); selection is a rose tint, never a bar.
  Only focus draws a ring (D-85). A live game shows a red dot and its status in red text ("Q3 4:12", "Day 3", "62'"):
  no LIVE badge, never a red card border (D-85).
- **Below:** live and starting-soon games in one row grouped by competition (mini scoreboards; follows marked with the
  pink tint and a star right after the name, no outline (D-85); the focused one widens), then equal sport chips with "N live". Apple TV fits one screen.
- **Missing logos** show nothing; empty, loading and error use the shared state components (#280).
- **iPhone:** stacked follow cards that swipe (featured game, then the last five as equal boxes to pick from), then one
  section per sport with three games each and a More sports grid. **iPad (1.8.0, boards IP7, IP8, IP9):** one page in
  both orientations on one screen: the banner at y 80 (220 high on the 13-inch, 196 on the 11-inch, never slimmer; the
  TV's content, title 30 or 26 pt, a 56 pt last-result strip), 12 below it the live count ("● 10 live"), then a grid of
  always-open game tiles (4 across in landscape, 3 in portrait; both sides with disc, name and score or record,
  "venue · channel", the clock or start and the competition badge) in the TV's order. Rows fit at the tile's hug height
  (90 pt on the 13-inch, 95 on the 11-inch), then tiles grow to 108; "All N games ›" (rose, 14 pt semibold,
  right-aligned) shows only when some games don't fit and opens them all as a card. The sport buttons sit at the foot,
  six across, 48 high (portrait drops "Next").

### Apple TV sport pages, chosen 1 Nov (D-43)

Mark chose these from the canvas "PigTV Sport mock-ups" (rounds 1–3, 1 Nov). They are built and checked on the Apple
TV first; the iPad and iPhone mock-ups (D-42 point 6) follow
  that device check, and the web is parked.

- **One banner on every page.** The front page and every sport page open with the same banner, 250 pt high, under the
  app's tabs: the hero on the left (kicker, title, one line, Watch / Record or Remind me, over the faded badge or the
  circuit map) and a list on the right inside the same banner, split by a thin line. The front page lists your follows;
  a sport page lists that sport's leagues. Selecting an item flips the hero (front page) or the league (sport page).
- **The hero:** a follow live, else the sport's league live, else your next game (C-R's order), on a sport page within
  that sport. With nothing live or next for you it shows the league's next game with Remind me, never an empty banner.
- **The list:** four items, then a "5 more · …" line; moving down scrolls the list inside the banner, which never grows.
  Items are in your order of sports and leagues, and anything playing now moves to the top until it ends (D-41 point
  10). This replaces the front page's "live first, then soonest".
- **One league:** when a sport has one league (NFL, UFC) or you picked only one (Motorsport with only F1), the banner
  runs full width with no list and no line, and the badge or map moves to the right.
- **Front page:** no sport tiles. Each rail's header ("Football ›") opens its sport page; sports with nothing in the
  next 72 hours, and so no rail, sit as small buttons on the last line ("Also in your sports"). A follow in the banner
  opens its sport too.
- **Your team or player:** a pink tint and a star right after the name on rows, tiles, cards, tables and draws, on every page; never an outline (D-85).
- **Under the banner, per sport:**
  - *Motorsport:* the sessions as five tiles plus a circuit-stats tile, then the starting grid (or last race), drivers
    and constructors side by side, ten each. IndyCar and NASCAR, whose feed has the race only: the entry list
    (alphabetical, not a running order), the last winner, the next race, and no standings.
  - *Fixture leagues* (NFL, AFL, EPL, NBA …): the round as a three-column grid with the last and current round to switch
    between; standings on the right (Division / Conference / Overall where the league has them, else one table).
  - *Cricket:* the lead match's scoreboard (innings by column, the lead, who is batting, the five days) beside the whole
    tour; other leagues' matches today below.
  - *Tennis:* rails: Your players (only when someone you follow plays this week), Live now, Tonight, Results today, then
    the draws.
  - *Golf:* the leaderboard (top 11, rounds 1–3) on the left; on the right your players' cards (position, to par, rounds
    1–3, the gap to the lead) with Also this week below them as slim rows. With no followed player in the event, the right
    column holds Also this week only. No rounds column.
  - *UFC:* the main card and the prelims as two lists, each finished bout with its winner, round and clock. The two are
    told apart by the bouts' start times.
- **What the feeds do not give, so the pages never show:** a NASCAR or IndyCar running order, practice or standings; a
  UFC method or record; golf tee times or the hole a player is on; a tennis point score or server. Tennis set scores and
  golf round strokes come from ESPN's linescores, to confirm on a live event before the build relies on them.

### Apple TV app screens, chosen 2 Nov (D-44)

From the canvas "PigTV Apple TV app mock-ups" (rounds 1–2). Every screen keeps the Sport pages' palette, type and white
focus; only the Sport pages and the long-press menu on a Sport card use the banner.

- **Tabs:** Sport · TV Guide · Recordings · Settings, opening on Sport; the TV tab is gone (#216).
- **One long-press menu** everywhere: a card beside the focused item, Record first (this one; every episode or every
  game; More options…), then Watch from start, details, Channel schedule, favourites. More options… opens the
  **record page**, a centred sheet: What · When it stops (ESPN for sport, else the guide plus Start early / Finish
  late) · Record on (only when several channels carry it). On the Apple TV since 1.12.0 a game's card has no What
  (one Record: every game of a team is the team's row in Settings › Sport, on the iPad too) and Record on is
  **Quality** (S17).
- **TV Guide:** the full grid. Above it on the Apple TV the Category button over the day chips (C8; no Jump to and no
  Search entry since 1.12.0), on the iPad the Category button and four day chips (1.9.0, Search is a tab), on the
  iPhone the chips and Now / Earlier / Later / Search / Jump to (Jump to sideways only; Search and Jump to share one
  page). Programme details and the channel (on now, then the days) are pop-up cards on the Apple TV (1.12.0, the
  Record card's family) and the iPad (1.9.0), pages on the iPhone.
- **Recordings:** no library. A featured recording across the top, the rest as large cards, Coming up as a slim strip
  at the bottom whose "All ›" opens Scheduled (coming up with clash choices, rules, needs attention; two columns).
  View recording is full-screen art with an info bar, team logos for sport.
- **Destructive actions** happen at once with a 10-second Undo; only Sign out confirms, inside its row.
- **Settings:** a menu beside the page; Sport holds Hide scores, Score delay and your sports. On the Apple TV and iPad
  (1.12.0) a followed team's row is its "Record every game" switch: the rose recording mark, filled or a ring; Select
  toggles it, hold unfollows, no buttons and no star on the row. Sign in: server, then two
  big tiles (Pair with browser, Username and password). Offline: the pig in a retry ring.
- **iPad and iPhone:** the iPad is the Apple TV layout at touch size (top tabs, a rose tint for the selection on pills and
  chips only, never on rows (D-85), split view in Settings). The iPhone is one column with bottom tabs; Recordings is a swipeable card stack with Coming up in a
  pull-up sheet; the guide lists what is on now when upright and becomes the scrollable grid when turned sideways.
  The tabs are the system TabView on both (Liquid Glass on iOS 26); never replace them with a custom bar.
- **Brand (D-44 point 14):** the Sport pages follow the same rules as everything else: brand tokens, the corner bloom,
  the pink focus ring on Apple TV (the white focus fill in the D-43 mock-ups is not built), one rose primary action per
  screen on touch and web, and on Apple TV buttons white at rest and rose when focused (D-85), the PigTV mark on tab pages, rounded tabular figures, no ticks for app-owned state.

## Sport: Live now cards

Use the selected sport-shelf layout (live, upcoming, recently finished); retain the match grid for comparison. The inline mockup uses invented
match situations and monogram badges, not current results. Its league chips exercise each card type; future schedules,
real logos, actual playback, recording, sync and authoritative score delay are not implemented in the mockup. The
updated league views include illustrative future cards across the next ~72 hours. A focused revised F1 preview
shows a session-only card: GP, session, circuit/location, scheduled start and channels; no positions or live timing.

Default ordering: live first, upcoming by start, recently finished last. Within live, keep order stable across score
updates; do not sort by who is winning. Keep focused cards stationary; defer removal/reflow of a focused finished card
until focus moves. For long lists use lazy shelves/grids. No automatic audio/video preview.

Use one configured dashboard timezone (proposed: server setting, Australia/Melbourne), with the zone visible, so devices
agree on today's slate. Query the actual local-midnight interval including DST, not a fixed 24-hour offset or ESPN's
unqualified default day. Include a game still live across midnight even if it began yesterday. Multi-day cricket uses
its current day's playing session: stumps/overnight is a break, not a completed match. Include today's remaining
sessions of a longer event rather than only events whose overall start is today.

| Card type | Applies to current follows | Visible situation | Hidden with Hide scores |
|---|---|---|---|
| Australian football | AFL | Teams, quarter, clock, total points plus goals.behinds | All score fields, winner emphasis |
| Basketball | NBA | Teams, quarter/overtime, clock, points | Points and score-derived markers |
| Football | EPL, FA Cup, UEFA, Championship | Teams, half, elapsed time incl. stoppage/extra time, goals | Goals, aggregate/penalties, winner emphasis; no goal/red-card ticker |
| American football | NFL | Teams, quarter/overtime, clock, points, possession/down-distance/field position | Points and possession/down-distance/field position to avoid play-result leaks |
| Baseball | MLB | Teams, top/bottom inning, runs, outs, count, occupied bases | Runs, outs, count and bases; retain inning/half as game progress |
| Cricket | Cricket | Teams, format/day/session, runs/wickets, innings, overs, target/lead when available | Runs, wickets, targets, lead, required rate and outcome text; retain neutral innings/overs/day/session |
| Motorsport | F1 | GP, session, circuit/location, scheduled start, broadcast availability and channels | No results/timing/positions are included in this card, so its content is unchanged |

Data absence is normal: never invent a ticking clock, leader, possession, base state, overs or a 0–0 score.
F1 uses one card per practice, qualifying, sprint qualifying, sprint or race session. No Q1/Q2/Q3 countdown, live lap,
leader, position, gap, fastest lap, winner or result is required for the initial build (Mark, 29 Oct). Use an on-now
broadcast label only when a current match exists; retain scheduled start wording rather than inferring actual start.
Cricket needs Test, ODI/T20, innings break, stumps, rain delay and completed variants. Football needs penalties/aggregate
and postponed fixtures; MLB needs extra innings/suspended games; NFL/NBA/AFL need overtime/breaks as applicable.
The initial mockup samples the families and some edge states; remaining edge variants require acceptance before the dashboard is enabled for normal use.

Proposed availability markers reuse existing visual vocabulary but need explicit labels:
- No dot: a confident currently usable broadcast match exists. The label still names the preferred channel.
- Yellow dot + "No channel found": no confident match, or ambiguous candidate set. Details remain accessible;
  watch/record are disabled until a real match exists. Never silently pick a generic sports slot.
- Grey dot + "Channel unavailable": a known match is blocked/unavailable according to existing channel state (red means
  live only, D-85).
- Recording uses the rose recording mark (ring = will record, dot = recorded or recording, half = partly watched) **with a recording label/icon**. Color alone cannot distinguish
  recording from an unavailable feed. Do not probe/tune channels just to populate these markers.

On iPhone/iPad: touch-and-hold opens the card's menu; web: a "⋯" button in the card's corner ("More for …", after the
card in keyboard order), shown with a mouse only while the card is hovered or focused and always on touch; right-click
opens the same menu. The web has one Sport page, the iPad's home (no sport pages, Mark, 22 Dec): Catch up, Live now and
Coming up side by side above 1024 px, one under the other below it, and on a phone Live now, Coming up, Catch up.
Apple TV: remote select/long press, native focus, readable team names and distinct focused card styling. Screen readers
must receive the same spoiler-safe fields as sighted users. Real graphics should use cached source team/league or driver/
constructor assets with name/initial fallback; validate availability, attribution and permitted use before shipping.

**Mark's 29 Oct decisions**

Mark's preview feedback: cards within a sport always have the same size, and a labelled sport shelf makes repeated
sport names on each card unnecessary. Apple 59 reserves a scaled card size through live/upcoming/break/unknown/final,
missing channel, hidden score and expired-focus states; cards show the status alone. Details retain league context.
Long team names have two lines beside square cached-logo/name-fallback tiles. Availability uses yellow/red icons in the card’s top corner, with explicit VoiceOver labels and words in details
(web, #276: the icon with its words on the card's channel row, since the "⋯" holds the corner). Offline fixtures/screenshots and test evidence are in the
[continuation handoff](evidence/2026-10-29-sports-0316-continuation/README.md); device acceptance remains open.

Mark's next preview iteration shortens the equal-size cards, removes “Total points,” shows current game progress OR
scheduled start (one timing row), and moves unavailable/no-channel markers to icons in the top corner. VoiceOver and
event details retain explicit meanings; recording keeps its distinct labelled indicator.

**Compact-card feedback (Mark, 29 Oct)**

The next preview iteration reduces the reserved size, removes “Total points,” shows current game progress OR scheduled
start, and uses top-corner yellow/red availability icons. Their VoiceOver meanings remain explicit; details still name
the reason. [Before](evidence/2026-10-29-sports-0316-continuation/apple-compact-before.json) fails the redundant-label/timing regression; [all three focused UI checks
pass after](evidence/2026-10-29-sports-0316-continuation/apple-compact-focused-after.json). The linked light/dark screenshots above show the compact layout.
An obsolete full UI run was intentionally interrupted when this feedback arrived; it is not a failed assertion or a
final gate. Later full UI/contract/unit/iOS runs pass before the final recording-integration follow-ups, which remain
under validation. No device acceptance is inferred.
