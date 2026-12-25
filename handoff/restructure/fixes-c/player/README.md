# Player fixes for 1.36.1 (no build numbers, no version)
On 1.35.0 (tree bbc3e79e) + app-player-audit/runway-fixes/0001 (tree 52ce9cd1); applied: tree c39aaa8ba30ab0a724624be2baa2f1ad0f6a3ad1.

Also applies as it is on the final 1.35.0 (ba89f63b, tree 98573411): tree c0420492a89872461966260b2b267a80fe13ffae.

- 0001, #685: a pause made as a slow recording's 30 s start wait runs out is kept. Takes the 0.3 s wait out of testTheStartWaitFollowsThePlayer again.
- 0002, #687: going back from a Sport game no longer shows the ordinary tuning screen (nor the ordinary controls) while the player closes.
  The closing play keeps its game and channels on its own model (`closedWith`); a new play still takes nothing over (#613).
  The views now read `app.sportPlay(of: playback)`, `showsGames(for:)`, `gameChannels(of:)`, `playerChannels(of:)`: the internal Player step touches the same lines.

## State, 26 Dec 8:40 am Sydney: 0001 READY, 0002 WAITS FOR ITS GITHUB RUN
- 0001: Opus reviewed twice, no high or medium open. GitHub, player unit tests: Apple TV 82 passed, iPhone 17e 75 passed; the new test fails on the old code on both.
  Left (low): no test pins the line in `play()` that arms the wait again.
- 0002: Opus reviewed twice; what it found is fixed (last changes to the tests only). NOT COMPILED OR RUN YET: a run on Apple TV, iPhone 17e and iPad is queued.
- Codex has seen neither (out until 30 Dec).
