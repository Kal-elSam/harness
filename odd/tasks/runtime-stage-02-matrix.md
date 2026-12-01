# Stage 02 route matrix on a copy of the real state (Unit 9, L10 point C, L11 point 9)

Frozen tip: bf1b1b245 (integration/runtime-stage-02). Command, per role and host:
`kairo team route --role ROLE --host HOST --json --cwd /Users/kal-el/Desktop/agentic-harness`, run with the worktree CLI
(`node bin/kairo.js`) under `env -i` with `HOME` and `HARNESS_HOME` set to the isolated copy and `PATH=/usr/bin:/bin:<node dir>`.

## Method

- Isolated home: a copy of the owner's routing inputs, taken read-only from `~/.harness` at 2026-12-01T01:54:29Z into the
  session scratch (`.../scratchpad/stage02/u9/state-home`), then `chmod -R go-rwx`. Copied: `model-intelligence.json`,
  `role-aptitude-evidence.json`, `claude-entitlement.json`, `cursor-access.json`, `codex-models-last-good.json`,
  `huggingface-leaderboard.json`, `openrouter-benchmarks.json`, `official-team-approval.json`, `manual-picks-ledger.json`,
  `reviewer-snapshots.json`, `workspace-usage-cache.json`, `state.json`, `catalog/`, `team-selection/`,
  `role-aptitude-snapshots/`, `sessions/usage-samples/{claude,codex}.jsonl`, and from the project session
  `sessions/dfd01812152434aa/`: `routing-input-cache.json`, `project-strategy.json`, `pending-team-proposal.json`,
  `team-reform.json`, `availability-recovery.json`, `workspace-availability-cache.json`, `launch-ledger.jsonl`,
  `routing-trace.jsonl`, `session.json`. Excluded: `secrets/`, `authority.key`, logs, transcripts, conversations, checkpoints,
  ask history, hooks, tools, runs, and any credential, token, auth or env file. The copied files hold no credential keys
  (a key scan found only token counts).
- Routing cache generatedAt 2026-12-01T01:53:07Z; matrix run at 2026-12-01T02:15:35Z (cache age 22 minutes, inside the
  30-minute freshness window, so no route answered STALE and nothing was refreshed). No probe, no inference, no model launch.
- The real `~/.harness`, `~/.claude` and `~/.codex` were only read for the copy; `git status` of the project directory was
  identical before and after the run.
- Roles: the 28 non-Gentle roles of the project role catalog (`loadProjectRoleCatalog`, `isGentleOwnedActor` filtered out).
- Status: `qualified` = ROUTED with `qualificationEvidence.evidenceKind` `confirmed`; `provisional` = ROUTED on `indirect` or
  `insufficient` evidence (the route works, aptitude for the role is not confirmed); `not eligible` = the role waits or the
  command refuses, with its reason.
- Raw answers and the summarizer: `.../scratchpad/stage02/u9/matrix/out/{claude-code,codex}/*.json`, `summary.json`,
  `run-matrix.sh`, `summarize.mjs`, `scan-superseded.mjs` (scratch, not deleted).

## Matrix

| Role | Host | Decision | Provider | Model | Effort | Transport (authority) | Evidence kind | Assignment source | Status | Reason |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Explorer | claude-code | ROUTED | claude | claude-haiku-5-5 | low | native_agent (enforced) | indirect | distribution | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Explorer | codex | ROUTED | claude | claude-haiku-5-5 | low | external_adapter (enforced) | indirect | distribution | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Architect | claude-code | ROUTED | claude | claude-sonnet-5-5 | high | native_agent (enforced) | indirect | generation-succession | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Architect | codex | ROUTED | claude | claude-sonnet-5-5 | high | external_adapter (enforced) | indirect | generation-succession | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Builder | claude-code | ROUTED | claude | claude-sonnet-5-5 | medium | native_agent (enforced) | indirect | recommended | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Builder | codex | ROUTED | claude | claude-sonnet-5-5 | medium | external_adapter (enforced) | indirect | recommended | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Debugger (fix) | claude-code | ROUTED | claude | claude-sonnet-5-5 | medium | native_agent (enforced) | indirect | recommended | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Debugger (fix) | codex | ROUTED | claude | claude-sonnet-5-5 | medium | external_adapter (enforced) | indirect | recommended | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Test Runner | claude-code | ROUTED | claude | claude-haiku-5-5 | low | native_agent (enforced) | indirect | distribution | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Test Runner | codex | ROUTED | claude | claude-haiku-5-5 | low | external_adapter (enforced) | indirect | distribution | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Reviewer | claude-code | WAIT_FOR_PROJECT_TEAM | - | - | - | null | - | - | not eligible | generation_superseded, reapproval required: approved seat codex/gpt-6-astra is superseded by gpt-6.2-astra; no current-generation candidate with own evidence is eligible now (gpt-6.2-sol and gpt-6.2-astra unqualified: no measurement for reasoning or coding; gpt-6.1-terra and gpt-6-luna exhausted: Codex weekly 1% left, resets 2026-12-04T04:44:40Z; every Claude model refused by independence: Builder provider is claude; claude-fable-5 and claude-fable-5-1 blocked by billing) |
| Reviewer | codex | WAIT_FOR_PROJECT_TEAM | - | - | - | null | - | - | not eligible | generation_superseded, reapproval required: approved seat codex/gpt-6-astra is superseded by gpt-6.2-astra; no current-generation candidate with own evidence is eligible now (gpt-6.2-sol and gpt-6.2-astra unqualified: no measurement for reasoning or coding; gpt-6.1-terra and gpt-6-luna exhausted: Codex weekly 1% left, resets 2026-12-04T04:44:40Z; every Claude model refused by independence: Builder provider is claude; claude-fable-5 and claude-fable-5-1 blocked by billing) |
| Debugger (diagnosis) | claude-code | ROUTED | claude | claude-sonnet-5-5 | high | native_agent (enforced) | indirect | generation-succession | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Debugger (diagnosis) | codex | ROUTED | claude | claude-sonnet-5-5 | high | external_adapter (enforced) | indirect | generation-succession | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Test Designer | claude-code | WAIT_FOR_PROJECT_TEAM | - | - | - | null | - | - | not eligible | independent_reviewer_unavailable_now: the only qualified reviewer outside the Builder provider, codex/gpt-6-luna, is not admitted (Codex weekly 1% left); wait until 2026-12-04T04:44:40Z; Claude refused by independence |
| Test Designer | codex | WAIT_FOR_PROJECT_TEAM | - | - | - | null | - | - | not eligible | independent_reviewer_unavailable_now: the only qualified reviewer outside the Builder provider, codex/gpt-6-luna, is not admitted (Codex weekly 1% left); wait until 2026-12-04T04:44:40Z; Claude refused by independence |
| Frontend Builder | claude-code | ROUTED | claude | claude-sonnet-5-5 | medium | native_agent (enforced) | indirect | recommended | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Frontend Builder | codex | ROUTED | claude | claude-sonnet-5-5 | medium | external_adapter (enforced) | indirect | recommended | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Backend Builder | claude-code | ROUTED | claude | claude-sonnet-5-5 | medium | native_agent (enforced) | indirect | recommended | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Backend Builder | codex | ROUTED | claude | claude-sonnet-5-5 | medium | external_adapter (enforced) | indirect | recommended | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Planner | claude-code | ROUTED | claude | claude-sonnet-5-5 | high | native_agent (enforced) | indirect | generation-succession | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Planner | codex | ROUTED | claude | claude-sonnet-5-5 | high | external_adapter (enforced) | indirect | generation-succession | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Security Reviewer | claude-code | WAIT_FOR_PROJECT_TEAM | - | - | - | null | - | - | not eligible | generation_superseded, reapproval required: approved seat codex/gpt-6-astra is superseded by gpt-6.2-astra; no current-generation candidate with own evidence is eligible now (gpt-6.2-sol and gpt-6.2-astra unqualified: no measurement for reasoning or coding; gpt-6.1-terra and gpt-6-luna exhausted: Codex weekly 1% left, resets 2026-12-04T04:44:40Z; every Claude model refused by independence: Builder provider is claude; claude-fable-5 and claude-fable-5-1 blocked by billing) |
| Security Reviewer | codex | WAIT_FOR_PROJECT_TEAM | - | - | - | null | - | - | not eligible | generation_superseded, reapproval required: approved seat codex/gpt-6-astra is superseded by gpt-6.2-astra; no current-generation candidate with own evidence is eligible now (gpt-6.2-sol and gpt-6.2-astra unqualified: no measurement for reasoning or coding; gpt-6.1-terra and gpt-6-luna exhausted: Codex weekly 1% left, resets 2026-12-04T04:44:40Z; every Claude model refused by independence: Builder provider is claude; claude-fable-5 and claude-fable-5-1 blocked by billing) |
| DevOps | claude-code | ROUTED | claude | claude-sonnet-5-5 | medium | native_agent (enforced) | indirect | recommended | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| DevOps | codex | ROUTED | claude | claude-sonnet-5-5 | medium | external_adapter (enforced) | indirect | recommended | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Verifier | claude-code | WAIT_FOR_PROJECT_TEAM | - | - | - | null | - | - | not eligible | independent_reviewer_unavailable_now: the only qualified reviewer outside the Builder provider, codex/gpt-6-luna, is not admitted (Codex weekly 1% left); wait until 2026-12-04T04:44:40Z; Claude refused by independence |
| Verifier | codex | WAIT_FOR_PROJECT_TEAM | - | - | - | null | - | - | not eligible | independent_reviewer_unavailable_now: the only qualified reviewer outside the Builder provider, codex/gpt-6-luna, is not admitted (Codex weekly 1% left); wait until 2026-12-04T04:44:40Z; Claude refused by independence |
| Refactorer | claude-code | ROUTED | claude | claude-sonnet-5-5 | medium | native_agent (enforced) | indirect | recommended | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Refactorer | codex | ROUTED | claude | claude-sonnet-5-5 | medium | external_adapter (enforced) | indirect | recommended | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Documenter | claude-code | ROUTED | claude | claude-opus-5-5 | low | native_agent (enforced) | indirect | admission | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Documenter | codex | ROUTED | claude | claude-opus-5-5 | low | external_adapter (enforced) | indirect | admission | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Deliverer | claude-code | ROUTED | claude | claude-haiku-5-5 | low | native_agent (enforced) | insufficient | recommended | provisional | routes on the approved seat; scorer evidence insufficient (below_role_floor: role fit 0.298 below the Deliverer demand floor 0.35) |
| Deliverer | codex | ROUTED | claude | claude-haiku-5-5 | low | external_adapter (enforced) | insufficient | recommended | provisional | routes on the approved seat; scorer evidence insufficient (below_role_floor: role fit 0.298 below the Deliverer demand floor 0.35) |
| Technical Lead | claude-code | ROUTED | claude | claude-sonnet-5-5 | high | native_agent (enforced) | indirect | generation-succession | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Technical Lead | codex | ROUTED | claude | claude-sonnet-5-5 | high | external_adapter (enforced) | indirect | generation-succession | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Execution Coordinator | claude-code | ERROR | - | - | - | absent (error answer) | - | - | not eligible | unknown_role: the role is not in the approved team of this project (exit 1, no route answer) |
| Execution Coordinator | codex | ERROR | - | - | - | absent (error answer) | - | - | not eligible | unknown_role: the role is not in the approved team of this project (exit 1, no route answer) |
| Quality Lead | claude-code | WAIT_FOR_PROJECT_TEAM | - | - | - | null | - | - | not eligible | independent_reviewer_unavailable_now: the only qualified reviewer outside the Builder provider, codex/gpt-6-luna, is not admitted (Codex weekly 1% left); wait until 2026-12-04T04:44:40Z; Claude refused by independence |
| Quality Lead | codex | WAIT_FOR_PROJECT_TEAM | - | - | - | null | - | - | not eligible | independent_reviewer_unavailable_now: the only qualified reviewer outside the Builder provider, codex/gpt-6-luna, is not admitted (Codex weekly 1% left); wait until 2026-12-04T04:44:40Z; Claude refused by independence |
| Test Repro Runner | claude-code | ROUTED | claude | claude-haiku-5-5 | low | native_agent (enforced) | indirect | distribution | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Test Repro Runner | codex | ROUTED | claude | claude-haiku-5-5 | low | external_adapter (enforced) | indirect | distribution | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| Frontier Authority | claude-code | ERROR | - | - | - | absent (error answer) | - | - | not eligible | unknown_role: the role is not in the approved team of this project (exit 1, no route answer) |
| Frontier Authority | codex | ERROR | - | - | - | absent (error answer) | - | - | not eligible | unknown_role: the role is not in the approved team of this project (exit 1, no route answer) |
| Delivery Coordinator | claude-code | ERROR | - | - | - | absent (error answer) | - | - | not eligible | unknown_role: the role is not in the approved team of this project (exit 1, no route answer) |
| Delivery Coordinator | codex | ERROR | - | - | - | absent (error answer) | - | - | not eligible | unknown_role: the role is not in the approved team of this project (exit 1, no route answer) |
| Researcher | claude-code | ERROR | - | - | - | absent (error answer) | - | - | not eligible | unknown_role: the role is not in the approved team of this project (exit 1, no route answer) |
| Researcher | codex | ERROR | - | - | - | absent (error answer) | - | - | not eligible | unknown_role: the role is not in the approved team of this project (exit 1, no route answer) |
| Change Verifier | claude-code | ERROR | - | - | - | absent (error answer) | - | - | not eligible | unknown_role: the role is not in the approved team of this project (exit 1, no route answer) |
| Change Verifier | codex | ERROR | - | - | - | absent (error answer) | - | - | not eligible | unknown_role: the role is not in the approved team of this project (exit 1, no route answer) |
| odd-explorer | claude-code | ROUTED | claude | claude-haiku-5-5 | low | native_agent (enforced) | indirect | distribution | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| odd-explorer | codex | ROUTED | claude | claude-haiku-5-5 | low | external_adapter (enforced) | indirect | distribution | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| odd-worker | claude-code | ROUTED | claude | claude-sonnet-5-5 | medium | native_agent (enforced) | indirect | recommended | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| odd-worker | codex | ROUTED | claude | claude-sonnet-5-5 | medium | external_adapter (enforced) | indirect | recommended | provisional | routes on indirect evidence: public intelligence index against the role demand floor, not confirmed aptitude |
| odd-verify | claude-code | WAIT_FOR_PROJECT_TEAM | - | - | - | null | - | - | not eligible | independent_reviewer_unavailable_now: the only qualified reviewer outside the Builder provider, codex/gpt-6-luna, is not admitted (Codex weekly 1% left); wait until 2026-12-04T04:44:40Z; Claude refused by independence |
| odd-verify | codex | WAIT_FOR_PROJECT_TEAM | - | - | - | null | - | - | not eligible | independent_reviewer_unavailable_now: the only qualified reviewer outside the Builder provider, codex/gpt-6-luna, is not admitted (Codex weekly 1% left); wait until 2026-12-04T04:44:40Z; Claude refused by independence |

## Counts

| Host | Answers | Route (ROUTED) | Wait (WAIT_FOR_PROJECT_TEAM) | Refused (ERROR) | Qualified | Provisional | Not eligible |
| --- | --- | --- | --- | --- | --- | --- | --- |
| claude-code | 28 | 17 | 6 | 5 | 0 | 17 | 11 |
| codex | 28 | 17 | 6 | 5 | 0 | 17 | 11 |

Why they wait or are refused:

- 2 roles per host (Reviewer, Security Reviewer): `generation_superseded`, structural, reapproval required. The approved seat
  codex/gpt-6-astra is superseded by gpt-6.2-astra and no current-generation candidate qualifies with evidence of its own and is
  eligible now: gpt-6.2-sol and gpt-6.2-astra have no measurement for reasoning or coding; gpt-6.1-terra and gpt-6-luna are
  exhausted (Codex weekly 1% left, reset 2026-12-04T04:44:40Z); every Claude model is refused by independence (the Builder
  provider is claude); claude-fable-5 and claude-fable-5-1 are blocked by billing (conditional subscription).
- 4 roles per host (Test Designer, Verifier, Quality Lead, odd-verify): `independent_reviewer_unavailable_now`. The only
  qualified reviewer outside the Builder provider is codex/gpt-6-luna, not admitted while the Codex weekly window is at 1%;
  the answer names the wait until 2026-12-04T04:44:40Z. Claude stays refused by independence (V6, never degraded).
- 5 roles per host (Execution Coordinator, Frontier Authority, Delivery Coordinator, Researcher, Change Verifier): exit 1,
  `unknown_role` "Unknown role ... in the approved team.": the catalog defines them but the approved project team (approved
  2026-10-28T17:42:10.585Z) has no seat for them. They are not routable until a team re-approval adds them.
- Of the six roles that waited on the superseded gpt-6-astra seat before Unit 4 (L3), four now route by
  `generation-succession` to claude/claude-sonnet-5-5 (Architect, Debugger (diagnosis), Planner, Technical Lead), and two still
  wait (Reviewer, Security Reviewer) for the reasons above.
- The routed set is the same from both hosts: the Codex host reaches every routed Claude seat through the governed external
  adapter (`kairo team exec`), Claude Code through the native Agent tool under the kairo-router launch hook; every routed
  transport reports `authority: enforced`.

## Assertions

- No superseded model is selected: 0 of 34 ROUTED answers name a model of the superseded inventory set (`supersededRows` over
  the cache inventory: claude-fable-5, claude-haiku-4-5, claude-opus-4-6, claude-opus-4-7, claude-opus-4-8, claude-opus-5,
  claude-sonnet-4-6, claude-sonnet-5, codex gpt-5.6-luna, gpt-5.6-sol, gpt-5.6-terra, gpt-6-astra, gpt-6-sol, gpt-6.1-sol,
  opencode-go gpt-5.6-luna). The waiting Reviewer and Security Reviewer name the superseded gpt-6-astra only as the blocked
  approved assignment that needs reapproval.
- Transport is named on every route answer: 34 ROUTED answers carry a `transport` object with kind and authority, 12 WAIT
  answers carry `transport: null` (nothing routes). The 10 ERROR answers (unknown_role) carry no `transport` key: they are
  refusals before routing, not route answers.
- Qualified: none. 32 ROUTED answers rest on `indirect` evidence (the public intelligence index against the role's demand
  floor), 2 (Deliverer) on `insufficient` evidence (`below_role_floor`: role fit 0.298 below the Deliverer floor 0.35; the
  approved seat routes without the scorer qualifying it). No route reports `confirmed` aptitude: per-role accreditation is a
  stage 03 requirement (L10 point B).

## Role and host pairs with evidenceKind insufficient (owner, L14)

Every pair of this matrix whose route answer carries `qualificationEvidence.evidenceKind` `insufficient`, from the copy of the
real state. The router trusts the approved seat without scoring it (src/global/team/project-router.js:762-766), so these
routes dispatch by design; this is a blocker to activating real operation and a stage 03 requirement, not changed in stage 02.

| Role | Host | Decision | Model | reasonCode | Detail |
| --- | --- | --- | --- | --- | --- |
| Deliverer | claude-code | ROUTED | claude/claude-haiku-5-5 (assignment source recommended) | below_role_floor | role fit 0.298 is below the Deliverer demand floor 0.35 |
| Deliverer | codex | ROUTED | claude/claude-haiku-5-5 (assignment source recommended) | below_role_floor | role fit 0.298 is below the Deliverer demand floor 0.35 |

No other pair is `insufficient`: the other 32 ROUTED answers are `indirect` (`public_evidence`), and the 22 WAIT or ERROR
answers carry no `qualificationEvidence`.

## Findings (recorded, not fixed)

- M1. Superseded rows appear as admission candidates. In Architect, Debugger (diagnosis), Planner and Technical Lead (both
  hosts) the `admission.candidates` list includes claude/claude-opus-5 (admitted true) and codex/gpt-5.6-terra (admitted
  false), both in the superseded set. Neither is selected (the route takes claude-sonnet-5-5 by generation succession), but
  the admission step evaluated superseded rows on the succession path. Evidence: `out/claude-code/Architect.json`
  `admission.candidates`.
- M2. Contradictory admission label. In Test Designer, Verifier, Quality Lead and odd-verify (both hosts) the admission
  candidate codex/gpt-6-luna has `admitted: false` with the reason "Admitted by availability: no task-cost history (unknown
  amount); 5h 100% and weekly 1% are available.", and the route waits until 2026-12-04T04:44:40Z. The decision (wait) is
  consistent with the exhausted weekly window named in the rejections; the reason text says the opposite of the flag.
  Evidence: `out/claude-code/Quality_Lead.json` `admission`.
- M3. Five catalog roles are refused with `unknown_role` (exit 1) because the approved team has no seat for them; they have no
  route answer and no transport field. Whether they should answer WAIT with a reapproval reason instead is an owner decision.
