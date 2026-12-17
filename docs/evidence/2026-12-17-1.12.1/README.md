# 1.12.1: iPad Record pop-up, two-row hold menu, Stumps order, 17 Dec 2026

Builds: server 1085–1088 (3.9.1), Apple 630–642 (1.12.1). Scope: `docs/specs/1.12.1/FIXES.md` items I1, A (words only), C, D,
E/F, G, H; #398 items 1–2; #399 item 9. Not in it: B (#402), the rest of A (#403), the other #399 items, the Downloads hub.

Codex rounds (full text in WSL `/tmp/codex-1121-*.txt`, not in the repo):

| Batch | Round | Findings | Fixed in |
|---|---|---|---|
| Server 1085 | review | 3 mediums (stale Test took `now`; stumps without a day skipped a day; clients kept the hero at stumps) | 1086 (web and Apple 640) |
| Server 1086 | fix check | 3 mediums (fresh same-day stumps; first-ball grace; web selected follow at stumps) | 1087 |
| Server 1087 | fix check | 1 medium (a fresh scheduled Test counted as unconfirmed) | 1088 |
| Server 1088 | fix check | approve | |
| Apple 630–637 | review | 1 high (iOS compile: wrong type to the iPad Quality list), 4 mediums (Choose quality stale rows, overflow, outside play over a kept pick; Guide UI test on a fixture) | 638–640 |
| Apple 640 | review 2 | 1 high (TV long-press UI test read the old menu), 2 mediums (feed expiring during the close; focus by position) | 641 |
| Apple 641 | fix check | 1 high (the deferred play could still start on another feed), 2 mediums (row identity; one-row menu passed the test) | 642 |
| Apple 642 | fix check | 1 medium (server game fallback can swap a named feed) | not fixed: #404 |

The high in the Apple 641 fix check is reported to Mark (D-46, D-51); it was fixed in 642 by naming the chosen feed.

Tests: server sport suites 72/72 (WSL). Apple gate results are in the PigTV-Swift `.gate-log` for 642 (ios, iPad UI
suites, push).
