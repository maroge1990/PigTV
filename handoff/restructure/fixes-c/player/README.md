# Player fixes for 1.36.1 (no build numbers, no version)
On 1.35.0 (tree bbc3e79e) + app-player-audit/runway-fixes/0001 (tree 52ce9cd1); applied: tree c39aaa8ba30ab0a724624be2baa2f1ad0f6a3ad1.

Also applies as it is on the final 1.35.0 (ba89f63b, tree 98573411): tree c0420492a89872461966260b2b267a80fe13ffae.

- 0001, #685: a pause made as a slow recording's 30 s start wait runs out is kept. Takes the 0.3 s wait out of testTheStartWaitFollowsThePlayer again.
- 0002, #687: going back from a Sport game no longer shows the ordinary tuning screen (nor the ordinary controls) while the player closes.
  The closing play keeps its game and channels on its own model (`closedWith`); a new play still takes nothing over (#613).
  The views now read `app.sportPlay(of: playback)`, `showsGames(for:)`, `gameChannels(of:)`, `playerChannels(of:)`: the internal Player step touches the same lines.

## State, 26 Dec 10:40 am Sydney: BOTH READY
- 0001: Opus reviewed twice, no high or medium open. GitHub, player unit tests: Apple TV 82 passed, iPhone 17e 75 passed; the new test fails on the old code on both.
  Left (low): no test pins the line in `play()` that arms the wait again.
- 0002 (with 0001 under it): Opus reviewed twice, what it found is fixed; the last changes were to the tests only and were not reviewed again.
  GitHub run 51851555535, player unit test classes (not the full suite, no screen tests): Apple TV 222 passed; iPad Pro 11 220 passed, 9 skipped;
  iPhone 17e 219 passed, 9 skipped, 1 failed once and passed when repeated (RealPlaybackTests/testRecordingStartsWhileMarkersAreStillHanging,
  a time limit on a slow Mac: 5.7 s against 3 s). Both new tests fail with the fix taken out, on every device they run on.
- Codex has seen neither (out until 30 Dec). Not tried on a real device.

## Device check for #687
Sport > Watch a live game, go back while it says "Tuning…": the game's card stays until the player has gone. Same on Apple TV, iPad and iPhone.
