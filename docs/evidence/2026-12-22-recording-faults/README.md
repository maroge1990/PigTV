# Recordings that could be lost: builds 1145–1152 (server 3.16.2, #377)

Each fix has a test that fails on the build before it (`test/recording-stable-channel`, `recording-rules-team`,
`sport-front-banners`).

## Codex round 1 (on 1145–1148): 2 high, 4 medium

| Finding | Outcome |
|---|---|
| High: a postponement heard while a due recording got ready still let it start | Fixed in 1149: asked again at the start's last guard |
| High: rolling back below 3.16.2 drops a postponed game's rule | Accepted at first; Codex disagreed in round 2, see below |
| Medium: a restart between a cancel and its clean-up left what reads as a viewer's no | Fixed in 1149: one transaction |
| Medium: postponed and given a new date between two rule passes, the old recording held the new date back | Fixed in 1149: the recorder's tick (15 s) notes it, not only the 15-minute pass |
| Medium: a cached schedule past its time stood in for a failed read, so the game was refused | Fixed in 1149: it can find a game, never refuse one |
| Medium: a team rule's booking made before build 1121 (no made-by entry) is not cancelled | Accepted: a rule books at most 72 h ahead, so none is left three days after 1121 is installed; which of those are a viewer's cannot be told |

## Codex round 2 (on 1145–1149): 3 high

| Finding | Outcome |
|---|---|
| High: a rule made from the catalogue names no league, so a league nobody follows was not read for the new date | Fixed in 1150: the league is kept with the postponement |
| High: a postponement replaced by the new date before the recorder or the rules looked was never acted on | Fixed in 1150: acted on as the collector stores it; the start's last guard cancels at once |
| High: the rollback note's "Record again" is refused while the game is postponed | Fixed in 1150: a copy of the rule is kept and put back when 3.16.2 or later runs again |

Codex agreed to leave the bookings from before 1121 alone.

## Codex fix check (on 1150): 2 high, 1 medium, fixed in 1151

- High: a rule 1149 had already marked postponed got neither its league nor its copy: added whenever missing.
- High: a postponement heard between a rule's booking and the pass going on had its cleared hit written back: the booking is read again first.
- Medium: a rule and its copy were deleted in two steps: one transaction.

A new high in a fix check goes to an independent Opus reviewer from here.

## Independent Opus review (on 1151): nothing high, the three findings above settled; 2 medium, 3 low

- Medium, fixed in 1152: a game postponed and on again shortly before its airing waited for the next 15-minute pass: a pass runs at once.
  Not covered: put back on once its guide slot has begun (ESPN says "delayed", not "postponed", for that).
- Medium, fixed in 1152: the hit on a booking the viewer had moved to another channel held the new date back.
- Low, fixed in 1152: a hit left on a booking cancelled to change channel, and on a deleted schedule.
- Low, accepted: a rule put back after a rollback whose game was played meanwhile stays, booking nothing, until its 90 days are up.

A second narrow check, of 1152: both mediums settled, nothing medium or worse. Two lows accepted (a postponement reversed to the old
time can book a game again that the viewer had moved elsewhere or cancelled meanwhile: one recording too many).
