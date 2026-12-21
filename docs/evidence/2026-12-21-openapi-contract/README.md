# OpenAPI contract (restructure phase 1): Codex review record

Branch `claude/project-thread-36dje0` (PR #470). Rule: plan section 8 / D-38 (client contract: highs and mediums fixed
with Codex's agreement). Each fix was shown failing first, on the previous commit or a planted mutation.

| Round | Base → head | Findings | Outcome |
|---|---|---|---|
| R1 full | 80aeb6d → 33cee49 | 5 high, 4 medium: over-strict inferred shapes, integer position_sec, missing 200 duplicates, untyped 409, loose method/path matching, static route list, whole-path web literals, 401 media types | fixed in 0507ef2 |
| R2 full + fix check 1 | → 0507ef2 | measured.fps, both conflict variants, either-401, bodyless HEAD, fallback typing, literal segments, Apple inventory check, required body fields, preview 404, sports preferences statuses, operation id rule | fixed in 0988493 |
| Fix check 2 | 0507ef2 → 0988493 | 2 medium (Apple gate flattened auth and media types; dispatch skipped method-dependent middleware), 2 low (endsAt integer; query names per site) | fixed in 8b8b562 (live dispatch through the real app) |
| Fix check 3 | → 8b8b562 | 2 medium (open route accepted for always-authenticated calls; decoded statuses and `$ref` bodies), 1 low (`&key=` names) | fixed in eb831f1 (`appleDecodes`) |
| Fix check 4 | → eb831f1 | 1 medium (chained response references) | fixed in e66b567 |
| Fix check 5 | → e66b567 | 1 medium (inherited property as reference target) | fixed in 4694a15 |
| Fix check 6 | → 4694a15 | none | **approve** |

No high is open; nothing was left unfixed. Full suite at e66b567 on DESKTOP (Node 24): 3,678 pass; the 4 failures were
`test/recording-segments-media.test.js`, whose setup needs an ffprobe that reports HE-AAC (DESKTOP's reports LC), not
this branch. GitHub CI's one failure on these commits is the known flake #442.
