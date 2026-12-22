# Area guides

One short page per area: where things are, which tests to run, and which part of the long documents applies. **Read the
one page for your area before you search the code**, then go straight to the file.

[Playback](playback.md) · [Recordings](recordings.md) · [Guide and channels](guide-channels.md) · [Providers](providers.md) ·
[Sport](sport.md) · [Web app](web.md) · [Platform](platform.md) (start-up, database, sign-in, status)

- The pages point; they hold no history and set no rules: a "Watch for" only reminds. The rules are in
  [`AGENTS.md`](../../AGENTS.md), which wins.
- Nearly every service file opens with a comment saying what it does: `head -20 <file>` is usually enough to know if it is the one.
- The long documents are references. List a document's headings (`grep -n '^#' docs/CLIENT-CONTRACT.md`) and read the
  section you need, not the file.
- `node scripts/test-impact.js select --files <paths>` names the test files a change needs, once a full gate has left its map.
- A page that is wrong or misses a new file is fixed in the commit that made it so. Keep each page under 45 lines.
