# Codex Adversarial Review

Target: branch diff against 78a6b6f
Verdict: needs-attention

Hold the restructure. Phase 2 cannot preserve the current Apple gate as written, Phase 5 can move DVR work off its persistent volume, and the production update can pull an image other than the one rehearsed.

R1-H1 PARTLY — The coarse spike fixes the first-cut graph, but it never proves the thin entry point with the existing launch fixtures and test gate.
R1-H2 PARTLY — Build diffs and in-place upgrades are required, but the resume check can pass through server state after local state is lost.
R1-H3 FIXED — The default smoke excludes live channel starts, and the optional path requires approval, atomic admission and teardown verification.
R1-H4 FIXED — Raw responses and clips stay private, and public fixtures are synthesized and independently reviewed.
R1-H5 PARTLY — Workflow replay checks state and side effects, but the rehearsal is disconnected from the image that Force Update will pull.
R1-H6 PARTLY — Sensitive boundaries and verification changes trigger review, but the new rule leaves the existing size and finding-fix requirements ambiguous.
R1-M1 PARTLY — The old-build snapshot proof and assertion map are in place, but the existing coverage collector drops package source paths.
R1-M2 PARTLY — The server revision is pinned and the inventory is independent, but the prescribed web source misses requests outside api.js.
R1-M3 FIXED — Phase 0 requires a mixed-language loader pilot with pinned tooling, affected tests and packaged startup.
R1-M4 PARTLY — Both repos now share the Mac budget, but one Apple checkpoint does not size the unbounded server/web phase or the selector cutover.
R1-M5 FIXED — A real Cloud pilot must run bundled package fixtures from built products and check discovery and expected skips.
R1-M6 FIXED — Phase 5 requires reference and candidate browser journeys, console checks and a reload with old assets cached.

Findings:
- [high] The Apple move blocks its own push gate (docs/specs/restructure-plan.md:125-157)
  Phase 2 moves app and test sources while permitting only imports and entry declarations in source edits. The required Mac gate runs PigTV-Swift/Tools/test-contracts.sh, which passes explicit PigTV/*.swift and PigTVTests/*.swift files to swiftc. PigTVTests/Support/SourceFiles.swift also resolves scans under the old PigTV directory and fails locally when a file is absent. An archive and a one-target Cloud pilot can both pass while the required local gate fails immediately.
  Recommendation: Put the complete Mac changed gate on the Phase 0 spike exit. Allow a separate reviewed commit for contract compiler inputs, source-scan paths, test plans and fixture entry points. Compare named checks and outcomes before and after the move.
- [high] Moving DVR modules can move live recording work off persistent storage (docs/specs/restructure-plan.md:101-106)
  server/services/recordingSegments.js derives its work root from __dirname and two parent traversals. Moving it into a nested domain such as server/domains/recording would change /app/data/recordings-work to /app/server/data/recordings-work. The recording engine stores that path in the database, and segment cleanup checks paths against the computed root. New work could be written outside the mounted volume and disappear on container replacement. A same-image process restart or a test root override can miss this.
  Recommendation: Anchor data, work and cache roots to a stable application path independent of module depth. Test the packaged image with production-shaped mounts through old-to-candidate and candidate-to-old container replacement during an active segmented recording.
- [high] Force Update can install an image that never passed rehearsal (docs/specs/restructure-plan.md:176-186)
  Phase 5 rehearses a previous image against candidate-written state, then relies on Force Update. Production follows the mutable latest tag, which CI advances on each green main push. An intervening green build can replace the rehearsed candidate before Mark updates. The release tag is also not a reliable record of the image currently deployed under latest.
  Recommendation: Record the running production digest and the exact candidate digest. Rehearse those two images against an isolated persistent-state copy. Deploy by immutable digest or SHA tag and verify the running image before marking the release accepted. Retain the rehearsed rollback digest.
- [high] The selector shadow comparison loses coverage from moved files (docs/specs/restructure-plan.md:159-167)
  PigTV-Swift/Tools/test-impact.py only records sources under PigTV, Shared and PigTVTopShelf. I verified that its path normalizer drops a representative PigKit source path. The existing selector can fall back to all suites for unknown paths, leaving ten shadow pushes to compare the new selector against either broad fallback or a map that cannot attribute package coverage. The plan then allows any explained difference, including a real lost journey.
  Recommendation: Teach the collector about package source paths and rebuild a full per-platform coverage map before shadowing. Keep the full gate for unknown changes. Require a retained assertion mapping and a seeded regression check for each class of omitted journeys before cutover.
- [high] Generated-client adoption has no transport equivalence gate (docs/specs/restructure-plan.md:42-54)
  Wrapping generated operations in the existing APIClient signatures preserves the caller interface alone. APIClient.swift also enforces no redirects for API requests, attaches device identity, handles 401 recovery and interprets recording 202, 409 and Retry-After responses. A generated operation can bypass those policies while server schema tests and successful fixture decodes stay green. Phase 1 only requires server CI and route coverage.
  Recommendation: Pilot generated operations through the existing transport policy before migrating callers. Compare old and generated requests and results against a fake server for redirects, 401 recovery, device headers, recording polling and conflicts. Keep media on its existing transport until equivalent checks pass.
- [medium] The web inventory misses requests made outside api.js (docs/specs/restructure-plan.md:44-48)
  public/js/app.js directly calls /api/version, and public/js/components/VideoPlayer.js directly issues playback resolve, conflict and terminal-status requests through the generic authFetch helper. An inventory extracted from web api.js and Apple sources can miss web callers and web-specific methods or status branches. The bidirectional inventory comparison will still pass if both the inventory and spec omit the same request.
  Recommendation: Inventory call sites across public/, including generic fetch helpers, direct media URLs and browser-generated requests. Supplement the source inventory with a fake-provider browser trace and make unmatched method and path pairs fail Phase 1.
- [medium] Server resume state can hide loss of local resume state (docs/specs/restructure-plan.md:149-157)
  PigTV-Swift/PigTV/RecordingResume.swift prefers the server's per-login position, and RecordingPlayback.swift saves progress both locally and to the server. An in-place upgrade that only checks the displayed resume position against the same fake server can pass after the move changes or loses the local key. The regression appears later when server position is unavailable.
  Recommendation: Seed distinct local-only and server-backed positions and verify each after upgrade. Make the position endpoint unavailable for the local-only case and assert that the candidate reads the installed account-scoped value.
- [medium] The review override needs an explicit precedence rule (docs/specs/restructure-plan.md:260-272)
  Section 8 borrows today's round rules, but neither lists nor explicitly supersedes the existing threshold for roughly 150 changed non-test lines. It also omits the separate requirement to send every finding fix back for narrow sign-off. The mechanical relocation exemption could therefore be applied to a large batch or a relocation proposed as a finding fix without the review the repo guides require.
  Recommendation: State exactly which D-17 thresholds the owner decision changes, retain D-51 finding-fix sign-off explicitly, and say that the sensitive-path and verification triggers take precedence over the relocation exemption. Record the decision in both repo guides before the first exempt batch.
- [medium] The freeze estimate has no duration for a completion dependency (docs/specs/restructure-plan.md:197-214)
  Phase 5 gets no effort or release-count estimate even though the freeze lasts until it finishes, and each domain release consumes the shared Mac lane. One Apple checkpoint times one kind of work. It does not size a server conversion and replay, a web cutover or the ten eligible shadow pushes required before deleting the old selector. The schedule can reach Phase 6 with mandatory gates outstanding.
  Recommendation: Re-estimate from both an Apple checkpoint and a representative server domain release with replay and rollback. Count planned server batches, Mac slots, device turnaround and eligible shadow pushes, and put Phase 5 completion and selector acceptance on the freeze exit checklist.

Next steps:
- Revise the move, verification and deployment gates before starting the restructure.
- Review used PigTV 78a6b6f..01afe6a8 and PigTV-Swift e43964e6. The diff check passed. Simulator, Cloud and release gates were outside this read-only review.
- No docs or roadmap changes, new handover files, issue updates or commits. Local main had no commits ahead of origin/main. GitHub issue lookup was unavailable, and the read-only checkout prevented a pull. No device-check issue was identified for follow-up.
