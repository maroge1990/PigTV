# A recording moved to a mislabelled feed: build 1153 (server 3.16.3, #401)

A provider refused a stream 17 minutes into a recording, and the recording went on from a same-provider "copy": the
network's overflow feed, which the playlist gives the main channel's name and guide id. The provider's own name says PLUS.
Copies, "(Backup)" siblings and automatic backup links now have to be the same feed by the providers' own names (plus,
extra, west, alternate, overflow) when both are known. Links the admin approved or made by hand stand.

Counted read-only on production's names: 16 of 3,970 copy pairs and 13 of 1,395 automatic first links are no longer used
(no sibling). Four channels, all Plus or West feeds, are left with no automatic backup; the admin can approve one.

## Codex

| Round | Finding | Answer |
|---|---|---|
| 1 | High: siblings were not checked | Fixed: when linked, and again when a route is made |
| 1 | Medium: automatic backup links were not checked | Fixed: another feed waits for the admin |
| 1 | Medium: full-width brackets and stacked labels ("US: V+:") hid the feed | Fixed: names folded, then labels stripped |
| 1 | Medium: any raw refresh rebuilt the copy index (~100 ms) | Fixed: raw names are read by key for the few candidates |
| 1 | Medium: an M3U primary with no backup provider never fetches raw names | Accepted: as before; it would add a provider request |
| 2 | High: "US : …" (a spaced prefix) read as an event slot, so its feed was unknown | Fixed: asked without the prefix |
| Fix check | Medium: "ESPN+ \| …" lost its event marker with the label | Fixed: that label stays |
| Fix check 2 | Medium: that exception also kept other labels starting with ESPN ("ESPN2+ : …") | Fixed: ESPN+ exactly |

## Codex on 1157 and 1158: 2 high, 2 medium, fixed in 1159
- High: Live TV could save one listing's programme under another's guide id once two listings of a stream swapped places. The
  player now reads the listing by guide id, and sends the id of the row the programme came from.
  Its fix check (high): an empty row for that listing let the other one in by position. Fixed in 1160:
  the channel's own programme first, then the stream's only populated row (an earlier review's rule), never by position.
- High: a pruned international's rule could lose its league (its series is found, not fixed). Both cricket groups are read
  while it waits. Only a rule marked by build 1149, never on `main`, can be in that state.
- Medium: a first look at a returning game with no state used up the immediate booking. The first confirmed one books too.
- Medium: a booking moved to another channel was cancelled before its hits were cleared. Now one transaction.
