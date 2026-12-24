# Recording choice words and bookings that move (#575)

Mark's two answers of 24 Dec 2026: a recording booked by hand follows its programme when the guide moves it; "Record this one instead" also shows where a booking waits for a later one, and says what may be lost.

**Apply** the three patches in order on 1.27.0's commits (made on main 2948a606 + the eight recordings-127 patches). No build number, no version. Source: PigTV-Swift `claude/recording-choice-words-17980674859133` at 70d3f92 (same files, unsquashed).

| Patch | Area |
|---|---|
| 0001 | shared: words, cancel conditions, what a list and a game's card had (PigBase, SportCore) |
| 0002 | Recordings (RecordingsCore, RecordingsUI) and its tests |
| 0003 | shared state (PigState), its own commit as agreed, and the tests that need it |

**What changes for the viewer**
- Under "Record this one instead": "If you record this one instead, you may lose <title> (<channel>)." It names each booking it loses to, except one recording now. The confirmation says "Other recordings at the same time may start late or be missed."
- A booking the guide moved keeps its open page, shows its new time, and is never cancelled, or moved to another channel, by the old time. The app says so instead.
- Record on a channel for a game that is booked on a channel its card doesn't list: the booking is kept and the app says to cancel it first.
- The app now sends the cancel route's `notStarted` and `expect` (already in the contract) for a booking that isn't recording. An older server ignores them, so all of this works with a server that lacks the guide-move change.

**Reviewed.** Codex rounds 1 and 2 and three fix checks; the last two points settled by independent Opus reviewers (one fault they found in a fix is fixed; no high is open). Left on purpose: PigTV #605, very unlikely, needs a server field. A first list read within 2 minutes of the guide load is trusted: without that, hourly shows lose Change recording after each launch.

**Ran**
- GitHub Mac, 125ee6c: compiles for tvOS and iOS; unit tests tvOS 2,305 passed, iPhone 2,257 passed and 27 skipped, none failed.
- After that, 27 more app lines in core areas (no screen file). On Linux those areas compile and the 311 affected tests pass. A GitHub Mac run of the final tip is queued.
- Not run: UI tests, iPad unit tests, the MacBook.

**Watch.** `ScheduledSection.swift` is also rewritten on the iPhone screens branch: that one has to carry the new line over.
