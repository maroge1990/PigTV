# Shared look: the first build after 1.24.0

Four patches in `shared/`, one build. Base: PigTV-Swift main 2568e884 (1.23.1) plus the page data split (13486e49's eleven commits). No build numbers in them.

## What changes
- Rose words are darker in light mode, so they can be read. Dark mode is the same. Amber and green words follow in each area's own patch.
- Sport drawings are dark in light mode (they vanished on white cards).
- An error page is a title, one line and "Try again", with no countdown in words. The button says "Trying again…" during a try.
- Small labels above a title are in sentence case.
- A progress bar at nothing draws no dot. The main button's words are semibold on iPad and iPhone.
- A home card can carry a warning. Nothing shows it until the Recordings patch.

## Screenshots to look at
Light and dark, on Apple TV, iPad and iPhone unless it says otherwise:
1. The error page on Sport, TV Guide and Recordings: title, one line, button. Once more just after Try again is pressed.
2. An empty page with its button, and the "not up to date" notice at the top of a page.
3. Rose words in light mode: small labels, the chosen filter, links.
4. Sport cards without a team or league picture, light mode: the drawing shows, and doesn't get in the way of the words.
5. Small labels above titles: programme details, channel page, TV Guide category headings. Expect "On now", not "ON NOW". A provider's own capitals stay as sent.
6. iPad and iPhone: the main rose button, for its weight and that no label now wraps.
7. A recording not started yet: no rose dot at the start of its bar.

## Known until the area patches land
"Try again" keeps its arrow on the Offline page, Scheduled and sign-in; UP NEXT, BEST and SERVER stay in capitals.

## Tested
GitHub's Mac, run 51294402491, 23 Dec, on exactly these four patches: compiles for Apple TV and iPhone/iPad; every unit test passes (Apple TV 2,334; iPad 2,297, 19 skipped).
Not run: iPhone unit tests, any UI test, the MacBook's full run, and the screenshots above. The patches apply with no conflict on 1.24.0's expected code (main 2568e884, the flaky-test patches, the page data split: 77f5e3a on units/app-fixes-2), and so do the queued fixes and the area patches after them; that mix has not been compiled.

## Review
Independent Opus review, 23 Dec: nothing serious. Taken: the Try again wording for VoiceOver, the warning tint on every kind of card, three tests, truer commit messages. Left: with Increase Contrast on, rose words on a selected row measure 4.49:1 against a target of 4.5; the web app's rose words stay lighter than the app's.
