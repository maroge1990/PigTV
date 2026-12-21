# Recordings that could be lost: builds 1145–1151 (server 3.16.2, #377)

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
