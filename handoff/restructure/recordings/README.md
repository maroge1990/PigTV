# 1.27.0, Recordings: the patches in order

Base: 1.26.0's code (main ea1d260f + queued 0001-0018 + look-fixes/sport-125). Apply 0001 to 0008 in order; no conflicts.

| Patch | From | What changes |
|---|---|---|
| 0001 | queued 0019 | Recordings asks before stopping or deleting a recording in progress |
| 0002 | look 0009 (shared) | A failed or missed recording's Delete is dropped if it has started again; the server is asked just before |
| 0003 | look 0010 | The look: one left edge on the Apple TV, one red dot on "Recording", plain Cancel and Skip, words alone on buttons, dates in sentence case (also the iPhone's library card), "Save changes" only after a change (Apple TV), a game's team badges clear of the title on the Apple TV recording page |
| 0004 | look 0011 | A missed or failed recording is an amber card where the recording would be, with Delete and Undo (#416) |
| 0005 | look 0012 | "Record this one instead" asks in the page's own pop-up |
| 0006-0008 | iPhone thread, delete-safety 0001-0003 | A delete never stops a recording nobody was asked about; a failed sign-out keeps no delete for later |

## Pictures: what to look at
- Apple TV `recording-game`, light and dark: both team badges readable, clear of the title, no hard edge where the picture meets the card. The sizes were worked out, not seen.
- Apple TV Recordings: the page's left edge lines up with the tab bar's pages; nothing cut off at the left.
- Library on every device: one red dot with "Recording". Amber Missed and Failed cards.
- Recording page and the iPhone's library card: "Tue, 15 Dec · BBC News", no capitals.
- Apple TV change-recording: no main button until something changes; then "Save changes".
- Scheduled with a clash: "Record this one instead" opens the app's pop-up.

## What ran
GitHub run 51428284203: compiles for tvOS and iOS; iPad 2,241 unit tests passed (33 skipped); Apple TV 2,288 passed, 7 failed. The 7 expected the old page (four waited for the main button that is gone until something changes; three expected no amber card). Since then: those tests corrected, and the test data's "no-recordings" state no longer holds a failed booking (0003, 0004). Re-run of those two classes on the Apple TV with the final files (run 51445905679): all 23 tests passed. No screen tests or pictures: those are the MacBook's.

## Reviews
- 0002-0005: Codex, one full round; findings fixed; its remaining high was settled by an independent Opus reviewer.
- 0003's team badges and the iPhone card's capitals were added after that review. Codex found one medium (the badges could still sit under the title and the fade); fixed, and measured from the banner's end so it holds at any width. Codex approved the fix (read only; the banner has not been drawn yet, so look at it in the pictures, with a long title too).
- 0006-0008: Codex reviewed them joined to 0002 and 0004. No highs in its last check. Its high (a delete could stop a recording that had started again) is settled for the app's part; the very short moment left needs the server (PigTV #572), accepted by an independent Opus reviewer. Its verdict was still "needs attention": one test, corrected since, and two mediums about which message shows after left-over deletes at launch, on PigTV #579 and not fixed (neither can stop or erase a recording). Nothing to look at in pictures; two new sentences show only when a recording is kept.
