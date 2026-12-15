# M2 delegation recovery
Objective: every seated official role routes and is admitted by the launch hook. Branch: integration/mvp. Delivery: ask-on-risk. Runner: node --test.

## Specs
- S1: Every seated official role with a governed launch path routes AND is admitted by the hook: a Claude seat through its installed kairo-<role> agent or the kairo-claude transport; a Codex seat through the kairo-codex bridge for roles the launch policy allows. Route and hook admission give one answer. Delivering roles keep their transport refusal. The launch policy, containment and independence checks are not weakened.
- S2: The kairo-codex bridge receives the hand-over. Status: pending.
- S3: Deliverer route answers generation_superseded (OFFICIAL_TEAM_BLOCKED). Status: pending, out of scope of T1.

## Tasks
- T1 (S1) inline/delegated writer: route reads the seat's native agent from the seat's launch verdict; Codex seats use the bridge before a role-named agent. Status: GREEN offline (test/m2-native-agent-route.test.js, 5 tests); uncommitted.
- T2 (S2) pending.
- T3 (S3) pending.

## Log
- L1 (2026-12-15, owner): "Recuperar ejecución M2".
- L2 (2026-12-15, T1 diagnosis):
  - A: officialSeats (src/global/team/default-preset.js, seat nativeAgent) read the STATIC coverage table (nativeAgentCoverage: only Builder, Test Repro Runner on claude; Builder, Reviewer on codex), never the seat's own launch verdict (resolveSeatLaunch). project-router.js officialTeamRoute blocks with no_native_agent when seat.nativeAgent.agent is null, so Explorer, Technical Lead, Documenter (Claude) and Quality Lead (Codex) were OFFICIAL_TEAM_BLOCKED although kairo-<role> agents or the kairo-claude transport launch them. The routed roles named the static team-builder, team-test-runner, kairo-codex instead of the launch agent. The hook scorer (launch-decision.js readQualification, base.decision !== ROUTED) then failed qualification with that reason, and pickRow line 417 denied P17 (NO_ROUTE_REASONS includes OFFICIAL_TEAM_BLOCKED).
  - A2: resolveSeatLaunch (src/global/team/native-agent-map.js) preferred the strict kairo-<role> agent for a Codex seat; that agent is a Claude definition. A Codex seat now takes the installed, policy-accepted kairo-codex bridge first, for every non-delivering role; a delivering role is untouched.
  - B: the Builder P17 reproduces only when the Agent launch carries a `model` outside the seated pool (launch-decision.js pickRow line 403: linked launch, official team selected, requested model not representable, "outsideOfficialPool"; real examples: model opus, haiku). With no model or the seat's model (sonnet, claude-sonnet-5-5) the core answers P14 redirect (Builder) before and after the fix. That P17 is policy (L13 item 3) and is not weakened here. The preceding X7 "route timed out" is the cold route taking about 2.0 s against the hook's 2000 ms budget. The hook wording "unknown agent ... or official default team selected, not executable yet" (hooks/launch-protocol.ts line 421) is stale for this case; the hook file is outside this unit.
  - Verified after fix (route, with --task-id and --admission-contract 1): Explorer ROUTED kairo-explorer; Technical Lead ROUTED kairo-technical-lead; Builder ROUTED kairo-builder; Quality Lead ROUTED kairo-codex (codex); Test Repro Runner ROUTED kairo-test-repro-runner; Reviewer ROUTED kairo-codex (codex); Documenter ROUTED kairo-claude; Deliverer OFFICIAL_TEAM_BLOCKED generation_superseded (S3).
  - Pre-existing failures on the base commit, unchanged: 9 failing tests (6 subtests of one official-team acceptance flow, its sibling "S2 fix" test and one "C8" approval test) in the 12 neighbouring test files, identical with and without this change.
