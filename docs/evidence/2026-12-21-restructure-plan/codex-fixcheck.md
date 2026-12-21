# Codex Adversarial Review

Target: branch diff against fa146018
Verdict: needs-attention

Hold revision 3. The `:latest` option can still start an unrehearsed image, and the plan can remove the coverage-map gate even when selector cutover fails.
R1-H1 FIXED — The Phase 0 spike now archives both platforms, exercises the thin entry points with existing fixtures, and runs the complete Mac gate.
R1-H2 FIXED — The in-place upgrade checks distinct local-only and server-backed resume values, with the position endpoint unavailable for the local case.
R1-H5 PARTLY — Rehearsal uses exact images, but the `:latest` option checks the digest after the image has started against live state.
R1-H6 FIXED — Sensitive changes and verification changes still trigger review, and finding fixes require Codex sign-off.
R1-M1 PARTLY — The collector now covers package paths and the shadow comparison checks lost assertions, but Phase 6 can remove the fallback gate.
R1-M2 FIXED — The independent inventory now covers all web call sites and is cross-checked against browser traces. The Apple contract revision remains pinned.
R1-M4 PARTLY — The estimate now budgets server releases and the shared Mac lane, but Phase 4 claims ten eligible pushes without scheduling them.
R2-H1 PARTLY — The full gate and named-check comparison are required, but the gate-input commit must work before the files move and specifies no transition for that layout.
R2-H2 FIXED — Stable roots land before relocations, and packaged-image replacement is tested in both directions during an active segmented recording.
R2-H3 PARTLY — The plan captures and rehearses exact digests and retains the rollback image, but still permits starting an unverified image through `:latest`.
R2-H4 PARTLY — The plan rebuilds per-platform coverage maps before shadowing and tests omissions, but Phase 6 can delete the required fallback tools.
R2-H5 FIXED — Adoption waits for fake-server comparison of transport behavior, and media stays on the existing transport.
R2-M1 FIXED — The inventory covers direct calls, generic fetch helpers and media URLs, and unmatched method/path pairs block Phase 1.
R2-M2 FIXED — The upgrade test must recover the installed account-scoped resume value with the server endpoint unavailable.
R2-M3 FIXED — The plan limits the D-17 size exemption to proven relocations, preserves D-51, and requires both repo guides to record the rule before use.
R2-M4 PARTLY — The plan adds server estimates and a freeze exit checklist, but assumes ten eligible pushes and contradicts the checklist’s selector fallback.

Findings:
- [high] The gate-input commit can fail before the source move (docs/specs/restructure-plan.md:169-174)
  The new sequence changes the contract compiler inputs, source scans and test plans in a separate commit before relocation. If those inputs switch to the destination paths, the mandatory Mac gate will look for files that still live under `PigTV/` and `PigTVTests/`. A named-check comparison across the finished move can pass while the intermediate commit fails its own gate.
  Recommendation: Require the preparatory commit to pass on the old layout and support the destination layout when the files move. Alternatively, review the gate-input diff separately and land it atomically with the relocation.
- [medium] Phase 6 removes the fallback gate it allows the project to keep (docs/specs/restructure-plan.md:233-238)
  The new exit checklist allows the freeze to lift with the coverage-map gate still in service. The next instruction unconditionally removes its tools. If the shadow comparison fails or finishes with fewer than ten eligible pushes, following both instructions would delete the active gate or force an unaccepted selector into service.
  Recommendation: Make selector activation and tool removal conditional on passing the shadow cutover criteria. Keep the coverage-map gate and its tools when Phase 6 closes under the fallback.

Next steps:
- Require production to start the exact rehearsed image by digest or verified immutable SHA tag. Verify the running digest before accepting the release.
- Schedule and count ten eligible shadow pushes, or carry the coverage-map gate through Phase 6.
- Reviewed fa146018 through b655bb84. Diff check passed. Simulator, Cloud and release gates were outside this plan review. No docs, roadmap, handover files or issues changed. Local main has no commits ahead of origin/main. No device check is pending from this review.
