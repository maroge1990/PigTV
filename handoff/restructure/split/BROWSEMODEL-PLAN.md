# Splitting BrowseModel by area (the step after 1.23.0)

Why: every area holds BrowseModel, so a change in it runs every screen suite. Replay of the last 160 app commits (approximate):
53 % stayed inside areas with the first split layout; 60 % now that SportFollowSettingsModel (1,324 lines, 21 of those commits) sits in SportCore
instead of beside BrowseModel (free, already in the split); up to about 69 % once BrowseModel's area parts have moved (upper bound: it
assumes no change lands in the part that stays shared). The rest is PigBase, mostly pop-ups, contrast and the shared models.

What is in it (2,527 lines, 228 members, by who uses them outside the file):
- Guide: paging, staged swap, preview, disk cache, prefetch, window (state already in GuideStore).
- Recordings: loading, schedules, rules, delete/cancel with Undo, the persisted removal log, watched (state in RecordingsStore, ScheduleMarks).
- Sport: page flags, quick record, the freshness of front and pages (the models themselves are already in SportCore).
- Shared: client, session retirement, favourites, isFixture, the busy/error/message state (ActionState).

Steps, each its own commit with no behaviour change, tests first:
1. Pin today's behaviour where unit tests are thin: retirement during a request, Undo across a restart, staged guide swap failing, stale answers after a save.
2. `GuideData` in GuideCore: owns the guide's private state and loading; BrowseModel holds one and forwards the same names.
3. `RecordingsData` in RecordingsCore: loading, schedules, rules, Undo and the removal log; BrowseModel forwards.
4. `SportData` in SportCore: flags and quick record.
5. Views move from BrowseModel's forwards to the area's own object, one area per commit; a forward with no user left goes.
Risks: observation (a view must not redraw more or less than today: AppModelObservationTests and the speed suite), one owner for the removal log,
and the retire order at sign-out. Steps 2-4 touch recording ownership, so Codex reviews them (plan section 8).

Cost (estimate): about 1 to 1.5 days, most of it writing and review without the Mac. MacBook: one changed-areas run after step 5 (shared code, so
every suite, about 1 h 40), screenshots on four devices and compare (about 1 h), speed suite; about 3 hours, plus the usual two runs before a TestFlight
if it ships alone. It can ride in the first fixes build instead, as separate commits ahead of the fixes.
