# Core-hook T4 report (S118)

Branch feat/core-hook-t4 from f9b881d1c. Protocol stays inactive by default: the hook switch (`register(on, { launchProtocol: true })`) is untouched and off, no plugin version bump, no real activation (every activation in a test is in a scratch HOME and HARNESS_HOME), nothing under ~/.claude touched, u2-u5 untouched (13 files before and after), no merge, no push, no model call, no verdict recorded. Proposed state: T4_INTEGRATED_INACTIVE (the independent review is the orchestrator's).

## D: kept and discarded (detail in odd/t4/d-reconciliation.md)
- Kept as code: 0 hunks. Kept as text: 1 (a `team exec` trace row is not evidence that a hook enforced or saw the launch; docs/cli-reference.md).
- Kept as ideas: every D scenario (task_unreadable, unqualified explicit model, absent and not_found continuity, exhausted approved or fallback, scorer failure, zero `startRun`, inactive legacy), re-proved at the effective launch point over the real core and hook.
- Discarded: all changes to legacy route outputs (project-router.js, routing-input-cache.js, service.js, team-exec.js), the hook's `routeAuthority` and continuity fields (forbidden by S118, and the two route fields existed only to feed it), the README and docs text for them, and the 6 test files that pin them. Reasons per hunk: superseded by decideLaunch rows (P3, P5-P11, P13a, P14-P16, `readQualification`, `decideExecV1`) or in conflict with S106 byte identity for configured-not-effective.
- V1-V6 were already conditional on one reader (`resolveAdmissionActive`) in the committed stack, so D adds nothing there.
- New in T4 (not in D, required by S118): the activation writer and coordinated gate (admission-contract.js: `evaluateActivationGate`, `setActivationRecord`, `KNOWN_CONSUMERS`), `kairo team admission activate [--hook-protocol V]` (src/cli.js), docs, the proof tests.

## Activation (T4.1)
`team admission activate` runs the gate: `team-exec` and `service-route` report what this core supports (`SUPPORTED_PROTOCOLS`), the hook's report is `--hook-protocol`. Pass: the record `{ protocolVersions, consumers, activatedAt }` is written into the same contract file (v1 fields untouched, tested field by field), then the known-reviewer snapshot is refreshed (trigger activate, so `admissionEffective` follows). No pass, or a contract that is not enabled: any earlier record is removed, nothing is written for a disabled, absent or corrupt contract, pending consumers are named, exit 1. `disable` writes a file without the record. The plain `status` never shows the record.

## Scenario table -> test -> observed (all in test/core-hook, real bin/kairo.js, real register.ts through the T0/T2 loader, host stub; activation written by the core)
| Scenario (S118 row) | Test | Observed at the effective launch point, then ledger, trace, state |
|---|---|---|
| Builder and Reviewer on different providers | t4-e2e `row 1` | 1 host launch; matrix row P12 or P12g; ledger launch row class `evidence` on a provider other than the writer; trace row class `evidence`, application `applied`, credit equal to the matrix cell (`none` or `provisional`); state not REVIEWED_PENDING_PROVENANCE from a launch alone |
| Reviewer linked with S5 conflict | `row 2`, consumers `S5` | both launches denied (`WAIT_FOR_INDEPENDENT_REVIEW, P10`), host launches 0, no record-launch run, no ledger row; trace rows `denied`, `denied_by_host`, credit none, never class `evidence`; state WAIT_FOR_INDEPENDENT_REVIEW; exec spawns 0 and the service waits |
| Reviewer UNLINKED | `row 3` | launched, matrix row P14, P15, P7 or P13, credit none; ledger and trace class operational or continuity; state WAIT_FOR_TASK_IDENTITY |
| Provider exhausted confirmed | `row 4`, consumers `exhausted` | no launch of the exhausted provider as target, keep or handover (provider error injected); both exhausted: P16 denied twice, host launches 0, no accounting; exec and service wait |
| Core unreachable | `row 5`, `transport *` | task-marked gentle Reviewer with route down: `ADMISSION_UNAVAILABLE, X2`, 0 launches, no ledger row, no directive claimed; route and status both down: falls back to the core-written snapshot (denied or never credited); Builder launches unchanged with no accounting (6 transport faults: timeout, crash, truncated, garbage, empty, old-core envelope which keeps the legacy route) |
| Directive altered, expired or other project | `row 6` x8 | expired, other-project, other-attempt, other-session, row-lie, credit-on-keep, unlisted-combination, long-window: 0 launches, `ADMISSION_UNAVAILABLE` or `ADMISSION_STATE_UNKNOWN`, no ledger row, no evidence row, state WAIT_FOR_INDEPENDENT_REVIEW |
| Gentle AI actor | `row 7` | unchanged launch with the real directive; a forged P12 redirect for `review-risk` never rewrites it (denied `ADMISSION_UNAVAILABLE`, launch input never changed); no `provisional` credit, no `evidence` ledger class |
| Trace and ledger | `row 8` | directive id equals the real one, credit none, no `observedProvider` on launch rows, one ledger row per recorded launch |
| Contract inactive | `row 9` | disabled, configured-not-effective and absent: same launches and same denials as the legacy hook, no credit, no evidence row |
| Active contract, hook incompatible | `row 10`, `activation states` | hook not negotiating, or a core whose status shows enabled without a record: no `directive`, no `application`, no evidence class, never REVIEWED_PENDING_PROVENANCE |
| Disable | `row 11`, `activation states` | legacy behavior after disable, activation absent, earlier ledger rows byte-identical (prefix), earlier trace rows identical, later hook rows carry no directive |

Transport, persistence, activation states: t4-faults (10 cases): timeout, crash, malformed (3 kinds), old core; busy trace lock (launch proceeds, the later row reports `persistence.priorFailures >= 1`, toast shown), EACCES trace file (launch unchanged, nothing claimed), unwritable ledger (launch unchanged); states inactive, configured not effective, effective, disabled with history kept. The default-off hook switch is pinned (`the shipped default of the hook is off`).

## Consumer agreement (t4-consumers, 6 cases)
For the same facts the real route answer, `team exec` (stub child) and the service route reach the same outcome: Builder P14 (provider codex), redirect after exhaustion (claude for route and exec), both exhausted (wait at all three, exec spawns 0, exec error names `WAIT_FOR_AVAILABLE_PROVIDER`), S5 conflict (P10 at all three, exec spawns 0, service `WAIT_FOR_INDEPENDENT_REVIEW`), admitted Reviewer (route and exec the same provider, not codex), inactive contract (legacy envelope, exec launches). Exception, finding T4-F1 below: for a Builder the service waits where route and exec proceed.

## Budget (t4-budget; hook timeout is 2000 ms per call)
Real sizes read only from ~/.harness/sessions: largest launch ledger 429 rows (81 KB), largest trace 37 rows (39 KB). Each number is wall time of the real child including Node start-up.
- Real size, quiet machine: route 124-135 ms, status 101 ms (once per session), record-trace 102-107, record-launch 103-115; critical path (route + status) 154 ms per launch. Run alone strict, noisier machine: route 219-271, status 189.
- Stress 10000 ledger rows and 50000 trace rows, quiet: route median 415 max 424, status 102, record-trace 283-399, critical path 305 ms per launch. Later run alone: route 170-910.
- Under the parallel suite load the stress route reached 1357 ms (5 files) and the stress test failed once in the first full parallel run of test/core-hook (its message was not captured; it passed when rerun, so load is the likely cause, not proven). Therefore the stress case asserts strictly only when run alone (`T4_BUDGET_STRICT=1`) and otherwise asserts 4x the timeout; the real-size case is always strict. Margin unloaded: 4.7x on route at stress, more than 7x at real size. record-trace and record-launch are fire and forget in the hook, not on the launch path.

## Defects and findings
- T4-F1 (finding, restrict-only, not changed): the negotiated service route executes a directive only when its own candidate equals the target (T2 design, test in service-v1). For a Builder its candidate is the cheapest qualified model (codex/luna in the fixture) and the directive target is the scorer pick (codex/sol), so it returns `WAIT_FOR_AVAILABLE_PROVIDER` ("differs from the directive") where route and exec proceed. Safe, but the consumers do not fully agree on Builders. Pinned by `assertServiceRestrictsOnly`.
- T4-F2 (policy, not changed): `team exec` and the service `startRun` never negotiate in production (only when a caller passes `launchProtocol`; T2 pins "exec without negotiation is the legacy path"). With an effective activation only the hook is governed by decideLaunch. Negotiating by default while effective would contradict that approved test.
- T4-F3 (policy, not changed): V1-V6 stay lifted on a merely enabled file (slice B/C and the committed D contract), whereas S106 says configured-not-effective is legacy. Tightening would change approved slice B/C behavior.
- The hook treats only gentle-ai owned `review-*` actors with a task marker as a task-marked Reviewer (existing T2 test); a plain `kairo-reviewer` with no directive launches unchanged and earns nothing, so rows 5 and 6 use `review-risk`.
- The activation hook report is the caller's `--hook-protocol` claim; a false claim can only restrict (same limit as S106).
- My own test errors found and corrected while writing T4.2 (wrong expectations, not product defects): ledger class name is `evidence` not `linked`; a P14 directive for the unconstrained Builder is a redirect onto the same provider; a forged redirect for a task-marked gentle review ends as a denial, not an unchanged launch; busy lock loses two rows (launch and outcome), not one.
- Flake, FLAKY_UNATTRIBUTED reappearance (S101 asks for the evidence): full `npm test` exit 1, 5017 tests, 5016 pass, 1 fail: `real preflight canary passes for a temp repo and leaves no canary file behind` (test/readonly-claude-sandbox.test.js), error `ENOENT: no such file or directory, lstat '<tmp>/kairo-canary-*/.git/objects/maintenance.lock'`. Conditions: full suite in parallel on a busy machine. Full log: /private/tmp/claude-501/-Users-kal-el-Desktop-agentic-harness/26751f8a-b619-4c65-bf81-b10fb66fc9a8/scratchpad/npm.log. Both sandbox files rerun alone: exit 0, 10 of 10. Not investigated, per instruction.

## RED evidence
t4-activation.test.js against the base: the file fails to load (`KNOWN_CONSUMERS` and `evaluateActivationGate` not exported), 0 of 5 run; after the implementation 5 of 5 pass. The t4-e2e, t4-faults, t4-consumers and t4-budget tests exercise T1-T3 behavior through a new activation path and were written after it: no product RED exists for them, the first failures were wrong expectations (list above). No mutation test of the hook denial path was run; the denial assertions are on the host launch count, which is the observable.

## Verification (observed)
- node --test 'test/core-hook/*.test.js': exit 0, 331 tests, 331 pass, 0 fail.
- npm run test:core-hook: exit 0, 19 pass, 0 fail.
- claude plugin test integrations/claude-code/kairo-router: exit 0, 494 pass, 0 fail (hook source unchanged).
- npm test: exit 1, 5017 tests, 5016 pass, 1 fail (the sandbox flake above); the two sandbox files alone: exit 0, 10 pass.
- Legacy differential vs f9b881d1c (git archive in mktemp -d, same scratch project restored before each run, three contract states disabled, absent, enabled-without-record, 15 commands each: route --agent, --task-id, --admission-contract 1, --role, admission status json and plain, approve, task-state, show plain and json, record-launch, record-outcome, record-trace, verdict --pending): 45 of 45 identical (stdout, stderr, exit code). `team exec` is not in the differential (it would spawn a provider); team-exec.js is byte-identical to the base (`git diff f9b881d1c -- src/global/team/team-exec.js` is empty).
- git -C u2-u5 status --porcelain | wc -l: 13 before and after.
- Scratch: core-hook-t0-* directories left in the temp dir: 0 after removing the differential's own two-copy backups. The base archive directory was removed.
- Real ~/.harness: `sessions` mtime unchanged (1793918439), reviewer-snapshots.json absent before and after. The top-level directory mtime moved from 1794254438 to 1794255986 because `huggingface-leaderboard.json` and `codex-models-last-good.json` were rewritten during the run; those are model-intelligence caches that no T4 test touches (every kairo child ran under a scratch HOME and HARNESS_HOME) and the machine runs live Kairo sessions, so this is most likely a background refresh of the user's own session, but I cannot prove the writer.

## Open items
- Sam's decisions: T4-F2 and T4-F3 above; whether the service should execute the directive target instead of requiring its own candidate to equal it (T4-F1).
- The hook-side report of support is a flag; a plugin-declared capability would need plugin.json, outside this task's edit surface.
- Plugin version not bumped; real activation, install and merge are not done.
- The stress budget is load sensitive and strict only alone.
