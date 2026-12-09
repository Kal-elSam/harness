# T4.0 Reconciliation of the 13-file D diff against T1-T3 (S118)

Material: `git -C agentic-harness-worktrees/u2-u5 diff` (13 files, 1091 added, 91 deleted, uncommitted on 62a9dd6f8, read only). Compared with this branch
at f9b881d1c (T0-T3 plus snapshot). The D diff is reconciliation material, not an approved unit (S118): every item below is keep, superseded (with the
replacing symbol) or conflict, with the reason against the current protocol.

## Frame
D was written before the core-hook protocol existed. Its goal was a safe route for a task-bound or unlinked Reviewer under an enabled contract, built into the
legacy route functions, and its hook half (`routeAuthority`) was a second decision applied by the hook. Since T1-T3 every launch decision comes from one function:
`decideLaunch` (src/global/team/launch-decision.js:270), over one evidence snapshot (`collectLaunchEvidence`:167), validated by `validateLaunchDirective`:367,
applied by the hook only through `applyDirective` (hooks/launch-protocol.ts:319), by exec through `decideExecV1` (team-exec.js:143) and by the service through the
`launchProtocol` branch of `routeProjectExecution` (service.js:2637). S106 also fixes: with the contract inactive, disabled, configured but not effective or
corrupt-without-TR, every path is byte-identical to legacy. Any D hunk that changes a legacy route's output while the file is merely enabled therefore conflicts
with that rule, and any hunk that decides a launch outside `decideLaunch` conflicts with S118 ("Toda decisión de lanzamiento debe permanecer centralizada").

## What already exists (so is not D's to add)
V1-V4 (project-strategy.js:569-593, service.js readiness) and V5-V6 (project-router.js:313-353) are already conditional on the single `admissionActive` reader
(`resolveAdmissionActive`, admission-contract.js) in the committed stack at 62a9dd6f8. D does not add them; T4 keeps them and adds the coordination test
(one reader, all six sites flip together on enable and disable, see the report).

## Per file

| # | File | Hunk group | Class | Replacing symbol / reason |
|---|---|---|---|---|
| 1 | src/global/team/project-router.js | `activeReviewer` block: linked Reviewer with no qualified candidate becomes `WAIT_FOR_INDEPENDENT_REVIEW`, `eligibilityFailure` | superseded | decideLaunch P9 (scorer failure), P10 (all qualified S5-excluded), P11 (no eligible). Same outcomes, one place, with credit as a matrix column. |
| 1 | project-router.js | unlinked Reviewer `legacyContinuity: true`, `qualifiedKairoSelection: false`, `assignmentSource: legacy-continuity` | conflict | These two fields exist only to feed `routeAuthority` (register.ts), which S118 forbids reintroducing. Continuity is the matrix rows P7/P13/P15 (ledger and trace class `continuity`, credit none). Also changes the legacy route output under a merely enabled file (S106 compatibility). |
| 1 | project-router.js | `qualify` wrapper, `scorerQualified`, `strictQualification`, `bandAllowed`/`outsideFirst` filtered by the scorer, `linkedReviewer` trace | superseded | Qualification under the protocol is `readQualification` (launch-decision.js:125), the shared scorer run through `readTeamRoute` over one snapshot. D re-derived it inside the router with a second filter, a second formula for eligibility, and a different legacy answer for the enabled-not-effective state (conflict with byte identity). |
| 1 | project-router.js | six call sites `cheapestQualifiedAlternative` replaced by `qualify` | superseded | Mechanical part of the previous row; no value without it. |
| 2 | src/global/team/routing-input-cache.js | `readTaskAdmissionInputs`: markers read first, usage-sample failure yields no samples | superseded | `collectLaunchEvidence` reads markers once, independently of usage telemetry (:180); exhausted providers become restrictions, rows P3/P11/P13a/P16. Under the protocol a telemetry failure cannot erase a marker already. Legacy-enabled path stays as is (byte identity). |
| 2 | routing-input-cache.js | `task_unreadable` returns a stamped `ADMISSION_UNAVAILABLE` answer | superseded | P5 (`task_unreadable`, admission bound). |
| 2 | routing-input-cache.js | unreadable markers return `WAIT_FOR_AVAILABLE_PROVIDER` with `exhaustionUnreadable` | superseded | P8 (linked, unreadable, a provider could be required), P13/P13a (unlinked), typed `exhaustion.state: unreadable` in the evidence. |
| 2 | routing-input-cache.js | `gate?.applicable === true` replaces `excludedProviders.includes(route.provider)` for `waitForReview` | superseded | P10/P11. |
| 2 | routing-input-cache.js | `linkedReview` argument, unlinked continuity labels | conflict | See row 1 (routeAuthority inputs, legacy output change). |
| 3 | src/global/team/service.js | `legacyContinuity`, `eligibilityFailure` copied into the plan route | conflict | routeAuthority inputs. |
| 3 | service.js | `readExhaustionMarkers` at the top of `routeProjectExecution`, capacity merged with markers, unreadable markers return a wait | superseded | Directive branch (service.js:2637) with P3/P8/P13a/P16. |
| 3 | service.js | `task_unreadable` and evaluation failure throw `ADMISSION_UNAVAILABLE`, `linkedReview` passed to the router | superseded | P5 and P9 through the directive branch. The throw also exists only for the legacy-enabled state, which must stay byte identical. |
| 3 | service.js | `startRun` recheck: a `WAIT_FOR_INDEPENDENT_REVIEW` route throws `Admission refused (WAIT_FOR_INDEPENDENT_REVIEW)` with that code | discard | `startRun` calls `routeProjectExecution` without `launchProtocol` (service.js has one negotiation site, :2637, reached only by callers passing the option), so this wording would change only the legacy enabled-contract path (S106 byte identity) and never a negotiated one. Nothing launches in either case today (generic drift error). |
| 4 | src/global/team/team-exec.js | `admit()` evaluates admission for unlinked and unreadable tasks, markers read, explicit-model qualification through `resolveProjectRoute` | superseded | `decideExecV1` (team-exec.js:143) and its `admit` branch (:211): the same denials come from decideLaunch rows P3, P5, P6, P11, P16. D builds a second qualifier for the explicit model, `modelRepresentable` plus `pairQualified` in decideLaunch already is that check. |
| 5 | integrations/.../hooks/register.ts | `routeAuthority`, `continuity` string, `credited`, payload changes | conflict | Forbidden by S118 (a second decision in the hook). The hook applies `applyDirective`; continuity is class `continuity` from the core. |
| 5 | register.ts | `Route` type extension | conflict | Types for the same fields. |
| 6 | integrations/.../README.md | one paragraph (per-task admission 0.9.0) rewritten to describe routeAuthority and the D legacy behavior | conflict | Documents behavior that is discarded. T4 adds its own README text for the protocol switch and activation. |
| 7 | docs/cli-reference.md | exec trace row is not evidence that a hook enforced or saw the launch | keep | True at the base: a `team exec` trace row records core's own pre-spawn check. Reworded in T4 docs. |
| 7 | docs/cli-reference.md | qualification-first text, `legacyContinuity` and `qualifiedKairoSelection`, hook continuity, `exhaustionUnreadable` | conflict/superseded | Describes discarded behavior; the protocol text lives in the T3 docs. |
| 8 | test/admission-no-hook-credit.test.js | `world()` strategy and cache fixture, `D exec: ...` tests (task_unreadable, unqualified explicit model, absent/not_found continuity, inactive, exhausted) | superseded, scenarios reused | The scenarios are the right ones; the assertions pin D's legacy-route code. T4.2 re-proves each scenario at the effective launch point through decideLaunch (rows P5, P6/P11, P7/P15, P3/P16) and keeps a legacy-compat test with the contract disabled. |
| 9 | test/admission-routes-active.test.js (+271) | route tests for qualification, continuity, policies 1-8, F2 | superseded | Same: legacy route code is discarded; the policies are covered by the matrix rows and the T4 scenario table. |
| 10 | test/admission-service-review.test.js (+286/-) | service tests: zero `startRun` calls, ADMISSION_UNAVAILABLE, exhausted approved or fallback, inactive legacy | superseded, scenarios reused | "zero startRun calls" is the right effective-launch assertion; T4 applies it to the negotiated service route. |
| 11 | test/task-governance.test.js | `SCORES` fixture and `continuity` assertions in the route matrix | superseded | Needed only by the discarded qualification filter and continuity fields. |
| 12 | test/team-exec.test.js | routing cache fixture for explicit model qualification | superseded | Needed only by the discarded exec qualifier. |
| 13 | integrations/.../hooks/register.test.ts (+181) | S104 routeAuthority tests | conflict | Pin the forbidden second decision. T4 hook tests run the real core through the T0/T2 loader instead of replaying core constants (blocker 4 of D). |

## Outcome of the reconciliation
- Kept as code: 0 items. Kept as text: 1 item (exec row is not enforcement evidence, docs/cli-reference.md).
- Kept as ideas: every D scenario, rewritten as an effective-launch test over the real core and the real hook (T4.2).
- Discarded: every D change to a legacy route output, to the hook (`routeAuthority`), and to the tests that pin them.
- No part of D is needed for "coordinated V1-V6 removal" (already present, one reader), "legacy compatibility" (T4 proves it with a differential, D's hunks would break it) or "task admission" (decideLaunch rows).
- Not in D, required by S118 and added by T4: the activation writer and the coordinated gate (the core never wrote the activation record before), a `team admission activate` command, and the proof tests.

## Policy conflicts that need Sam (nothing changed here)
- Under a file-enabled contract with no activation record, V1-V6 stay lifted (slice B/C and the committed D contract, `resolveAdmissionActive` reads the file and the declared capability). S106 says "configured, not effective" is legacy. Tightening the reader to require the activation record would change approved slice B/C behavior and many tests, so T4 does not touch it and reports it.
- `team exec` and the service `startRun` never negotiate in production: they negotiate only when a caller passes `launchProtocol` (T2 test `exec without negotiation is the legacy path ... an active contract changes nothing` pins this). Once the activation record is effective, only the hook is governed by `decideLaunch`; exec and plan execution stay on their legacy gate. Making them negotiate by default while effective would contradict that approved T2 behavior, so T4 does not do it and reports it as an open decision.
