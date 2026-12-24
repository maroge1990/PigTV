# The look fixes after 1.28.0, one folder per area

Base: 1.28.0's code (1.27.0 + players-128 0001 and 0002; the wheel is not in it). Each folder is one area, for its own build (Mark's rule), applied in file order. The order of the folders is a suggestion: each one also applies by itself on 1.28.0's code, so any can go first. Only 6-tests-last has to wait for all the others, because it checks words across the whole app.

Tested together, on 1.27.0's code with the players: GitHub run 51455410381, tvOS and iOS compile, every unit test passed (Apple TV 2,322; iPad 2,271, 33 skipped). Not tested one by one, and no screen tests or pictures: those are the MacBook's. Codex reviewed all of them; no high is left.

## 1-setup (signing in, and the page shown when the server can't be reached)
0001 is shared words (PigState), so it is its own commit, first.
- The glow is centred on the pig. A wait has its words beside the spinner. The two sign-in tiles are one height.
- The can't-reach page has one line under its title and no countdown in words; the ring shows the wait. VoiceOver says "Trying again…" when a try starts.
- Known and left: VoiceOver can say "Trying again…" once when nothing is sent (an empty address, already signed in, no saved sign-in).
- Pictures: every setup page on every device, light and dark; the can't-reach page.

## 2-tv-guide

0002 is test-only (24 Dec): a late redraw no longer fails AppModelObservationTests.
- The now line runs under the words and stops at the last row. The shading of the time gone by meets the line, and is darker in light mode too. The iPad has the shading in place of a red "Live" on every row; only live broadcasts say Live.
- Finished programmes can be read. On air, the title comes first and the channel's name is on the small line (Mark, 23 Dec). The iPad's time pill stays whole at the edges.
- Apple TV: the focused-programme panel beside the Category and day buttons is not drawn until something in the grid has focus (it was an empty grey card); its space stays.
- Pictures: Apple TV and iPad, light and dark, with a programme that began before the window; the category menu's top and bottom fade.

## 3-search (iPad)
- The app's page is behind Search, and the field can be seen in light mode. Pictures: iPad, light and dark.

## 4-home-screen-logos (Apple TV Top Shelf)
- Every channel logo fills one box, enlarged at most 3 times (Mark, 22 Dec: "Same size, no tile"). Pictures: `topshelf-cards`.

## 5-settings
- iPad pages use the full width, short rows side by side, one column upright (Mark, 22 Dec). Sign out's question takes the place of its buttons. Plain words in Diagnostics.
- It meets the app alerts thread's Settings code: that thread refits on this one, so this goes first.
- Pictures: iPad both ways up and both sizes, right edge level with TV Guide's page; Apple TV menu's left edge and focus ring.

## 6-tests-last
- Words alone on buttons and one "Start again" across the app, checked by one test. It removes a few unused lines in Sport's menu code.
