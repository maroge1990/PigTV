# Providers

A provider is one source with one login. One is the main provider (its lineup is what people see); the others are backups.

| Looking for | File in `server/` |
|---|---|
| Adding, testing, editing, disabling | `routes/sources.mts`, `services/sourceTest.mts`, `services/providerFields.mts` |
| Account facts and licence reminders | `services/providerAccounts.mts`, `routes/providers.mts` |
| Which provider a play goes to | `services/providerRouting.mts`, `services/playbackStart.mts` |
| Same channel at another provider | `services/channelLinks.mts` (its parts: `channelMatch`, `channelCopies`), `backupChannels.mts`, `rawChannels.mts`, `routes/links.mts` |
| Making a backup the main provider | `services/providerPromotion.mts` |
| Two sources, one account | `services/accountKey.mts` |
| Talking to the provider | `services/xtreamApi.mts`, `services/providerFetch.mts` |
| Hiding addresses and passwords | `redact.mts`, `providerLabel.mts`, `services/secretMask.mts`, `services/playbackHandles.mts` |

**Watch for:** a provider's address, password or token never reaches a log or an answer (AGENTS.md › Rules). A connection to a
real provider needs Mark's yes; use `scripts/fake-provider.js` ([`FAKE-PROVIDER.md`](../FAKE-PROVIDER.md)).

**Read as needed:** [`ARCHITECTURE.md`](../ARCHITECTURE.md) › Providers, backups and failover; Ownership, admission and accounting ·
[`CLIENT-CONTRACT.md`](../CLIENT-CONTRACT.md) C-J, C-K · [`DECISIONS.md`](../DECISIONS.md) D-88 (a disabled main provider).

**Tests** (`node --test test/<name>`):
- Sources and accounts: `provider-*`, `providers-page*`, `source-*`
- Linking: `channel-links*`, `channel-copies*`, `raw-bridge*`
- Failover and counts: `provider-failover*`, `provider-pools*`, `connection-*`
- Keeping secrets out: `redact-shapes*`, `log-hosts*`, `proxy-*`, `provider-name-logs*`

**Neighbours:** routing and admission always need the Codex review (AGENTS.md › Reviews).
