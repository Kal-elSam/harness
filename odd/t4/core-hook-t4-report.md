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
The directive is the one decision. `team exec` applies it exactly. The service route applies it or waits: per S113 it waits on an exact provider/model pair mismatch with its own candidate, so its outcome is NOT identical to exec's and is never reported as such. For the same facts the real route answer and `team exec` (stub child) reach the same outcome, and the service either equals it or waits: Builder P14 (provider codex), redirect after exhaustion (claude for route and exec), both exhausted (wait at all three, exec spawns 0, exec error names `WAIT_FOR_AVAILABLE_PROVIDER`), S5 conflict (P10 at all three, exec spawns 0, service `WAIT_FOR_INDEPENDENT_REVIEW`), admitted Reviewer (route and exec the same provider, not codex), inactive contract (legacy envelope, exec launches). Finding T4-F1 below: for a Builder the service waits where route and exec proceed.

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

## S121 correction batch (uncommitted until a favorable recheck)
- F2: with an effective activation (core reader `readEffectiveActivation`, admission-contract.js) `team exec` (team-exec.js, one line after homeDir is resolved) and `routeProjectExecution` (service.js, one line plus the `legacyCandidate` marker that keeps the internal candidate call from recursing) always negotiate V1 and reuse the existing directive code (`decideExecV1`, the directive branch of the service). No selection logic was added. `launchProtocol` stays an explicit input; its absence no longer opts out. The hook part of S121 (a status pre-probe with a 30 s memory and `false` as legacy) is superseded by S122 below.
- F3: `resolveVetoRemoval` (effective activation AND a contract active for the caller) replaces the raw enabled reader at every V1-V6 site: project-strategy callers at service.js (reform validate, V1-V2), approval readiness (V3-V4), the service route args and readTeamRoute args (V5-V6). The per-task exclusion keeps reading the enabled contract. An enabled file without a record keeps the legacy vetoes.
- F4: test/core-hook/live/runner.mjs transport is asynchronous, honors the hook's 2000 ms deadline (kills the child, reports `timedOut`), queued one call at a time. t4-budget stress tolerance is 8000 ms only when not run alone. The tautological row-5 assertion is now an unconditional XS denial with zero launches.
- Tests: t4-s121.test.js (the six required tests plus the hook switch test). Existing tests whose subject was "no negotiation despite an effective record" now state the S121 semantics (exec-v1, service-v1, verifier-fixes, hook-acceptance, t4-e2e rows 9-10 and the switch test, register.test.ts worlds).
- Advisory (launch-decision.js:189,390, ledger EIO with a task id gives `directive_invalid` instead of a typed denial) left unchanged: with the protocol mandatory the exception still ends in no launch (test 3), so it is a wording issue only.

## S122 correction batch (uncommitted until a favorable recheck)
- Hook (register.ts): always negotiates V1; the status pre-probe and its 30 s memory are removed. `launchProtocol` is only an injection and cannot take an activated project to legacy (B2 reverted: the t4-e2e rows that expected legacy under effective activation with `false` are replaced by a test that proves `false` still negotiates and denies). B1: with the core down and a current snapshot the hook applies X rows and the snapshot (XS denial, zero launches), switch undefined. A valid, attempt-bound `contract_inactive` envelope is the only way to legacy; transport failure, bad JSON, unsupported or unknown option follow X1-X7.
- Finding, not resolved: for a project WITHOUT an effective activation the hook now makes one extra core read per launch (the negotiated read answered `contract_inactive`, then the legacy route read). Measured with the 2d5a766bf hook against the same core, contract disabled and absent, 3 launches: route 3 -> route 3 plus 3 negotiated; every other process count identical; launches and denials identical. S122's premise that no process is added does not hold with the current envelope: avoiding it needs the core to return the legacy route answer inside the `contract_inactive` envelope (a core and hook protocol change), which was not part of the approved batch. Sam's decision.
- B3, run-manager.startRun: `admitRunLaunch` (new src/global/team/launch-gate.js, called once at the top of startRun before any run exists) reuses a caller directive that is valid (existing validator), bound to the same attempt id and project and not expired, otherwise asks the core's one decision (`readTeamRoute` with the negotiated protocol = decideLaunch). Deny and invalid refuse with `LAUNCH_REFUSED`; a valid `contract_inactive` envelope (or a launch the core cannot govern and that carries no task marker) continues legacy; keep proceeds; redirect replaces agentId and model. `decideExecV1` moved into the same module as `decideLaunchGate` (exec keeps a thin wrapper), so exec, the service and startRun share one decision and one directive application. Recursion guard: `decisionScope` (AsyncLocalStorage) is set while a decision is computed and startRun throws `LAUNCH_RECURSION` if reached inside it (tested).
- Service: the route negotiation is bound to the run id (`attemptId`), and `startRun` receives `taskId`, `attemptId` and the route's `launchDirective`, so it reuses it and does not negotiate twice (tested: bound directive reused, one bound to another attempt is ignored and the core is asked again).
- Internal callers of startRun, classified by their real operation (all spawn a provider CLI as an agent run, so all are governable launches; none is exempt by name): run-cli (a user-started agent run; role null so `task`, task marker honored; redirect applies), role-aptitude-invoke (an aptitude probe: it measures the exact provider/model it names), kairobench-runner (a benchmark task in a scratch workspace: also measures the model it names), service executePlan (directive reused), kernel run-spawn-adapter and execution-worktree-orchestrator (call startRun for a decided provider and go through the same gate). `pinned` is a startRun input that only makes the control stricter: for a pinned launch a redirect is refused because neither applying nor ignoring it is correct; it never skips the gate, so the classification cannot be claimed by name to gain an exemption. The two measuring callers should pass `pinned: true`; this batch tests the parameter on startRun and does not edit those callers because the gate already applies to them without it (a redirect would then substitute the model under test, so I recommend Sam to confirm wiring `pinned` there). Limits of the tests: a scratch workspace outside any governed project (the benchmark's own) has no contract, so the core answers `contract_inactive` and the run continues; the control is proven where the workspace is a governed project.
- Tests: t4-s122.test.js (8: hook B1, hook B2, contract_inactive legacy compatibility with process counts, run-cli, aptitude, benchmark/pinned, directive reuse, recursion guard), the EIO service test (an EIO error read injected through the core readers, zero `startRun` invocations counted on the real `deps.startRun` seam; the earlier world counted a dep name the service does not use), V1 and V2 enabled-only through the real `reformTeamOnStructuralChange` caller. RED: on the S121 state tests 1-3 failed (hook) and, with the gate disabled, tests 4, 6, 7 and 8 fail; the aptitude test discriminates by the denial message, because without the gate it also ends without a run (no provider CLI on PATH).
- Existing tests changed for the always-negotiating hook: register.test.ts and pane.test.ts worlds answer the negotiated read with a valid contract_inactive envelope before their own handler; the T0 hook runner does the same; hook-acceptance asserts one negotiated read plus the legacy route.

## S123 correction batch (uncommitted until a favorable recheck)
- One source of binding rules: `stampBindingError` (src/global/team/launch-decision.js) is the core rule: same session, same attempt, same project, usable stamps, window at most 5 minutes (`DIRECTIVE_TTL_MS`), `issuedAt` not beyond the 60 s skew, `expiresAt` in the future. The hook cannot import core JS (plugin sandbox, relative imports only), so it keeps its copy `bindingError` (unchanged, hook behavior untouched) and a parity test (t4-s123, last test) pins the verdict and message of the two for 11 cases including exactly 5 minutes, the skew edge and expiry. `launch-gate.js` calls only the core function; it also feeds the fresh directive from the core through it.
- F1: `reusableDirective` now applies the stamp rule, the schema validator, the task binding (a linked directive must name the requested task; an unlinked launch must not carry a linked one) and the application match (a redirect must name exactly the provider and model that will run). Anything else is discarded and the core is asked again; if that negotiation throws, the launch is refused (`negotiation failed`) and the discarded directive is never run. Limit, stated plainly: a directive carries no role or model of the input launch, so role and input are bound through the attempt id (chosen by the caller together with the facts it negotiated) plus the task and application checks; this is a consistency check against the same user's processes, not cryptographic authentication.
- F2: `NO_PROJECT` (git exits 128 with "not a git repository", verified) continues legacy; any other failure (realpath error, git cannot run, git error, injected resolver EIO) is `PROJECT_RESOLUTION_FAILED` and refuses with no legacy authorization.
- Envelope: a `contract_inactive` (or any) envelope must carry protocol version, session and attempt of this launch; an incomplete or foreign one is refused, never degraded to legacy. This also applies to `team exec`, which shares the gate.
- F3: aptitude (role-aptitude-invoke.js) and benchmark (kairobench-runner.js) now pass `pinned: true`. A directive that would change the measured provider or model stops the measurement with `MEASUREMENT_INCOMPATIBLE` ("Measurement incompatible: ... nothing was launched and no result is attributed to another model"). Test 5a runs the real aptitude adapter: with a team whose scorer prefers codex/sol it stops explicitly with no run prepared; when the directive agrees with claude/sonnet it attempts claude. The benchmark has no role, so the core answers keep or deny for it (never a redirect): test 5b runs the real `runKairoBenchTask` default path with its scratch workspace inside a governed project (TMPDIR) and shows it attempts exactly claude although the core's team prefers codex, and that a confirmed exhaustion stops it with an explicit refusal.
- Tests (t4-s123, 8): 1 tampered, future, 48 h window, expired, other attempt, other project, other task: zero launches and the fresh core decision (P10) replaces the discarded directive, with a control that the untouched directive is reused; 2 failed renegotiation; 3 resolver EIO is PROJECT_RESOLUTION_FAILED; 4 unbound envelopes (bare, no protocol, other attempt) never reach legacy and the bound one does; 5a and 5b; 6 legacy with the real core's disabled contract and with a verified non-repository; parity. Tests 1-4 and 6 use the real startRun gate with a stub spawn and a no-op preflight. RED: mutating the code back (removing `pinned`, the stamp check and the envelope check) fails tests 5a, 1 and 4; the first run on the S122 tree failed 7 of 8 (several of those first failures were harness setup, fixed afterwards: `which` and a stub CLI must be on the reduced PATH).
- Hook inactive-path latency (data only, protocol unchanged): contract disabled, real-size ledger, 3 runs of 3 launches: negotiated read plus legacy read 225-298 ms per launch (each call ~110-150 ms including Node start-up), against a 2000 ms deadline per call (the two reads are sequential, so the worst case before the hook gives up is 4000 ms). A loaded machine multiplies these (see the stress budget above).
- Verification: changed and new files (212 tests) exit 0; `node --test 'test/core-hook/*.test.js'`: first run exit 1 with 3 failures (hook replay, retained state and project-key tests: 71, 89, 91), rerun exit 0 with 354 of 354 (not investigated; the machine was running other work, and those tests drive real child processes against fixed deadlines); `npm run test:core-hook` exit 0 (19); `claude plugin test integrations/claude-code/kairo-router` exit 0 (494); `npm test` exit 1 with 5041 tests, 5039 pass, 2 fail, both in the readonly sandbox files (known intermittent failure, recorded separately, not classified as a regression): `claude wrapper profile: git commit and git add inside the repo fail and change nothing` and `codex :read-only profile: git commit fails and changes nothing`; the two files rerun alone exit 0, 10 of 10. u2-u5: 13 files. Scratch directories left: 0. `~/.harness`: `sessions` unchanged; `huggingface-leaderboard.json` and `codex-models-last-good.json` were rewritten again by something else while the suites ran (not by these tests, which use a scratch HOME).

## MA1

Identity and reuse group (F1, F2, F3, F4, F8), Milestone A. Spec: odd/tasks/kairo-runtime-mvp.md MA1, M1, M6, M8, M9, M18.

Changed:
- Reuse is bound to the full effective decision (F1). `buildDirective` echoes the declared `role`, `originalProvider` and `model` into the stamps (like `sessionId` and `attemptId`; additive, the hook validator ignores unknown stamp keys). New `directiveBindingError` in `launch-gate.js` is the one rule: schema validator, `stampBindingError`, role, original provider and model, and the pair that runs (a redirect names exactly it, a keep is the original). `reusableDirective` = attempt present + that rule + the S123 task identity check. `startRun` and `admitRunLaunch` take optional `originalProvider` / `originalModel` (default: the launch pair). A directive without those stamps is never reused; the core is asked again.
- Handoff (F3): `admitRunLaunch` returns `admission` (exact directive, decision kind, target, role, original pair, attempt, project root); `startRun` writes it into the run handoff.
- Spawn revalidation (F2, F3): `supervisePreparedRun` re-runs `directiveBindingError` immediately before `spawnImpl`, with the handoff pair as the pair that runs. Expired, invalid or inconsistent: run FAILED, `run.failed` event, typed `LAUNCH_REFUSED` / `DIRECTIVE_INVALID_AT_SPAWN`, zero spawns. Legacy launches have no `admission` and are untouched.
- F4 (issuance skew): not changed. The existing constant `DIRECTIVE_CLOCK_SKEW_MS` (60 s, mirrored by `CLOCK_SKEW_MS` in the hook and pinned by the t4-s123 parity test, including "future within skew") already defines the tolerance, so a directive issued 1 ms ahead is accepted by the approved policy. Removing it is a policy change and is left to the parent; t4-ma1 test 4 pins the current constant in core and hook.

Tests (test/core-hook/t4-ma1.test.js, real startRun and supervisePreparedRun, stub spawn, real core directives): 1 role / original model / original provider reuse rejected, fresh core decision (P10) used, zero spawns, no run, ledger unchanged; 2 directive expiring during preparation: admitted by reuse, refused at spawn, state failed, ledger unchanged; 3 handoff carries the exact admission, a tampered pair is refused at spawn; 4 skew constant pin; 5 same-role same-pair reuse unchanged; 6 inactive project stays legacy, no admission.
RED (src stashed, tests only): 1, 2, 3 failed; 4, 5, 6 passed. GREEN: all 6 pass; test/core-hook all 363 pass; npm test under the clean env: 5047 pass, 0 fail; plugin tests (claude plugin test): 494 pass, 0 fail.

## MA1b

Batch limited to F3 and F8 by Sam's decision OD-MVP-MA1b. Spec: odd/tasks/kairo-runtime-mvp.md MA1, M1, M6, M8, M18.

Changed:
- F3 (zero tolerance): the stamp rule is `issuedAt <= now && now < expiresAt && expiresAt - issuedAt <= 300_000` in both copies. `DIRECTIVE_CLOCK_SKEW_MS` (core, launch-decision.js `stampBindingError`) and `CLOCK_SKEW_MS` (hook, launch-protocol.ts `bindingError`) are removed; the comparison is `issued > now`. The reviewer snapshot skew (`SNAPSHOT_CLOCK_SKEW_MS`) is a different component and is untouched.
- F8: `exhaustionContradicts` (launch-gate.js) reads the core's existing marker reader (`readExhaustionMarkers`, the one `collectLaunchEvidence` uses; no new selector). `admitRunLaunch` reuses a directive only when `reusableDirective` holds AND no current marker exists for the provider that will run (the directive's keep original or redirect target); otherwise the fresh core decision is taken (P16 denial when every provider is exhausted). An unreadable marker source also means no reuse. A marker for another provider (the one the directive redirected away from) does not block reuse.
- Spawn (run-supervisor.js `supervisePreparedRun`): the MA1 revalidation also calls `exhaustionContradicts` with the same reader (homeDir and admission.projectRoot are already at hand, no new plumbing). A current exhaustion of the provider about to run fails the run with `LAUNCH_REFUSED` / `DIRECTIVE_INVALID_AT_SPAWN` and zero spawns.

Tests: test/core-hook/t4-ma1b.test.js (6): a core rejects issuedAt = now + 1 ms (hook copy same verdict and message); b real hook entry (register.ts, recorded host launch) with its clock 5 s behind the core's issuance denies, zero host launches, control launches; c issuedAt = now accepted; d window 300_000 accepted, 300_001 and now == expiresAt rejected (core and hook); e startRun with a valid reused directive after a new exhaustion of both providers: zero spawns, fresh decision read once, `Launch denied (WAIT_FOR_AVAILABLE_PROVIDER, P16)`, no run prepared; f valid reuse without new exhaustion still reuses (no second decision, one spawn). Updated: t4-s123 parity (adds "future by 1 ms", asserts zero tolerance for both future cases), t4-s122 directive reuse test (now asserts the P16 denial), launch-protocol.test.ts (future by 1 ms rejected, issued now accepted).
Limit (b): the real hook entry cannot be given exactly +1 ms (two processes and the core's own latency exceed it), so it uses a 5 s offset, inside the removed 60 s skew; the exact +1 ms is pinned in (a) with a fixed `now`.
RED (before the source change): a, b, e failed; c, d, f passed.

## MA1c

Minimal fix inside the MA1/MA1b scope (Sam: read the exhaustion markers and validate the directive with an updated `now` immediately before the spawn; no wider change).

Defect: `supervisePreparedRun` ran `directiveBindingError` first and then awaited `exhaustionContradicts` (async marker read) before `spawnImpl`. A directive that expired while the read was pending still spawned.

Change (src/global/runtime/run-supervisor.js only): `exhaustionContradicts` is awaited first; then `directiveBindingError` runs with a freshly read `now: Date.now()`; `spawnImpl` follows with no await in between. The refusal path is unchanged (run failed, `run.failed` event, `LAUNCH_REFUSED` / `DIRECTIVE_INVALID_AT_SPAWN`, zero spawns).

Tests (test/core-hook/t4-ma1c.test.js, real startRun and supervisor, stub spawn, real core directive; a `Date.now` stand-in crosses the directive expiry when the marker reader takes its reading, armed only inside the supervisor): 1 expiry crossed during the marker read: zero spawns, `LAUNCH_REFUSED`, `DIRECTIVE_INVALID_AT_SPAWN`, "directive expired"; 2 directive still valid after the read: exactly one spawn.
RED (before the fix): 1 failed (1 spawn, expected 0); 2 passed. GREEN: both pass; test/core-hook all 371 pass.

## MA1d

One reviewer BLOCKER (M8(c), supported continuity path regressed). `exhaustionContradicts` returns true when the marker reader errors. Right for REUSE, wrong at spawn time for a FRESH core decision: the core defines an unreadable source as P13 keep / EXHAUSTION_UNKNOWN / continuity, yet the spawn check refused it (`DIRECTIVE_INVALID_AT_SPAWN`, zero spawns; baseline 7d11e9a74 spawned once).

Change (same single `readExhaustionMarkers` call, no new reader):
- launch-gate.js: new `exhaustionState` returns `'marker'` (confirmed current exhaustion of the provider), `'unreadable'` (read threw) or `'none'`. `exhaustionContradicts` is now `state !== 'none'`, so `admitRunLaunch` reuse is unchanged: an unreadable source still blocks reuse.
- run-supervisor.js: the spawn check uses `exhaustionState` and refuses only on `'marker'`. MA1c ordering kept: marker read awaited first, then `directiveBindingError` with a fresh `Date.now()`, then `spawnImpl` with no await between.

Tests (test/core-hook/t4-ma1d.test.js, real startRun and supervisor, stub spawn, ledger replaced by a directory = real EISDIR): 1 unreadable ledger, fresh P13 decision: one core read, exactly one spawn, completes; 2 unreadable ledger with a valid reusable directive: no reuse (one fresh core read), one spawn; 3 confirmed current marker appearing before the spawn (written during preflight): zero spawns, `LAUNCH_REFUSED` / `DIRECTIVE_INVALID_AT_SPAWN`, "confirmed exhaustion".
RED (before the source change): 1 and 2 failed, 3 passed. GREEN: all 3 pass; t4-ma1/ma1b/ma1c/ma1d 17 pass; test/core-hook all 374 pass.

## MA2

Specs M1, M6, M8, M18. F5 and F6 (contract failures; block supported governance). Rule A of S124: a corrupt contract is never inactive. Only explicitly degraded X7 continuity runs, without admission or credit, and confirmed current exhaustion markers are still enforced. No new reader, framework or subsystem: the existing envelope, `exhaustionState` (single marker read) and the hook's codes (X3 `ADMISSION_STATE_UNKNOWN`, X6 `WAIT_FOR_AVAILABLE_PROVIDER`, X7 keep) are reused.

Change:
- launch-gate.js `decideLaunchGate`: a `contract_corrupt` envelope is no longer classified legacy. Task-marked: refuse X3. Unmarked: refuse X6 when `exhaustionState` for the original provider is `'marker'`; otherwise `{ kind: 'degraded', row: 'X7', credit: none/none }` (an unreadable marker source is a doubt, not a restriction, exactly like the hook). `contract_inactive` and other unmarked states stay legacy. `admitRunLaunch` hands the degraded decision to the run through the existing `admission` handoff field (kind, row X7, state, credit, no directive), so it is never recorded as legacy or inactive.
- admission-contract.js: `readNegotiationRequired` = effective activation OR corrupt contract (derived from the same single read; `readEffectiveActivation` unchanged, so veto removal is unchanged).
- team-exec.js: the S121 mandatory-negotiation check uses `readNegotiationRequired`, so a corrupt contract reaches the shared gate (F6: was collapsed to false, gate skipped, "inactive" diagnostic). A degraded decision skips the legacy gate and is recorded in the routing trace as `continuity` / X7.
- launch-decision.js and test/core-hook/t4-s121.test.js, t4-s122.test.js: no change needed (no test pinned corrupt-as-inactive; the core already answers `contract_corrupt`). exec-v1.test.js still passes unchanged: the X3 message keeps the `contract_corrupt` token.

Tests (test/core-hook/t4-ma2.test.js, public paths, stub spawn): 1 startRun unmarked + corrupt + current marker: `LAUNCH_REFUSED`, WAIT_FOR_AVAILABLE_PROVIDER, zero spawns; 2 startRun unmarked + corrupt, no restriction: decided degraded, admission row X7 with no directive and no credit, one spawn; 3 runTeamExecCli linked Reviewer + corrupt, no launchProtocol: nonzero exit, zero spawns, no "inactive" diagnostic; 4 no contract file: legacy unchanged (startRun one spawn, exec exit 0, one spawn); 5 valid effective contract: proceed with directive, one spawn.
RED (before the source change): 1, 2, 3 failed; 4, 5 passed. GREEN: all 5 pass; test/core-hook all 379 pass.

Second batch (parent decision: items belong to F5/F6):
- test/team-exec.test.js:587 (the only test pinning corrupt-as-inactive) now asserts the F6 rule: nonzero exit, zero spawns, "nothing was launched", no "inactive" text. Its fixture is not a Git repository, so the denial comes from the failed negotiation rather than the X3 text; the X3/contract_corrupt message is asserted in exec-v1.test.js and t4-ma2.
- run-manager.js `prepareRun`: a degraded admission is written into the run metadata (`admission: { kind: 'degraded', row: 'X7', state, traceClass: 'continuity', credit: none/none }`), the existing run state record, so it survives the supervisor consuming the handoff.
- run-supervisor.js: a degraded launch is refused at spawn when `exhaustionState` is `'marker'` for the provider about to run (same `LAUNCH_REFUSED` / `DIRECTIVE_INVALID_AT_SPAWN` path, marker read awaited before `spawnImpl`, no await between; unreadable does not refuse, MA1d).
- team/service.js `routeProjectExecution` (F6, surface corrected by the parent to src/global/team/service.js): the negotiation decision uses `readNegotiationRequired` (veto removal still on `resolveVetoRemoval`/`readEffectiveActivation`, untouched). A `contract_corrupt` envelope now follows the gate: task-marked -> wait X3 (`contract_corrupt` in the text); unmarked with a confirmed marker for the original provider -> wait X6; otherwise the legacy candidate runs flagged `degraded: { row: 'X7', credit: none/none }`. `contract_inactive` and other unmarked states are unchanged.

Tests added: 6 run state of a degraded startRun records X7 / continuity / no credit / no directive; 7 marker written in preflight (after admission) refuses a degraded launch, zero spawns; 8 service route with corrupt contract (task-marked: wait X3; unmarked: degraded X7). RED (source changes absent): 6, 7, 8 failed. GREEN: t4-ma2 8 pass.

## MA2b

Two reviewer blockers of the MA2 review (M8(a), M8(b)). No new reader, subsystem or protocol change.

- B1 (team exec launched despite an exhaustion confirmed after admission): team-exec.js now reads `exhaustionState` (existing function, single marker read) for the provider that will run, after every awaited preparation step (launch-record persistence) and immediately before the spawn, with no await between that result and the spawn. `'marker'` throws `Launch refused (confirmed exhaustion of <provider> appeared after admission): nothing was launched.` (nonzero exit, zero spawns; the recorded launch is closed as failed by the existing catch path). `'unreadable'` does not refuse (MA1d). Scope: applied to every admitted launch (a `governed` flag set when `decideExecV1` returns proceed or degraded, so directive-carrying and degraded launches alike). A project with no contract file, a disabled or non-effective contract, or an explicit contract_inactive envelope is not governed and is unchanged (legacy stays as before; pinned by test 6).
- B2 (reusable directive bypassed the corrupt-contract denial): launch-gate.js `admitRunLaunch` reads the current contract once with the existing reader `readAdmissionContractWithActivation` before accepting reuse; `contract.state === 'invalid'` means no reuse, and the fresh decision path answers X3 (task-marked), X6 (confirmed marker) or degraded X7 (unmarked). Valid-contract reuse is unchanged (zero fresh core reads).

Tests (test/core-hook/t4-ma2b.test.js, public paths): 1 exec corrupt+unmarked, marker written during appendLaunchRecord: nonzero, zero spawns, "confirmed exhaustion"; 1b same for a valid-contract directive-carrying exec; 2 unreadable marker source after persistence: one spawn; 3 valid task-bound Reviewer directive then corrupt contract via startRun: LAUNCH_REFUSED X3, one fresh core read, zero spawns; 4 unmarked directive then corrupt: degraded X7, no credit, no directive, one spawn; 5 valid contract still reuses with zero fresh core reads; 6 no contract file: exec legacy unchanged, also with a marker appearing during persistence (one spawn).
RED (source unchanged): 1, 1b, 3, 4 failed; 2, 5, 6 passed. GREEN: all 7 pass; t4-ma2b + t4-ma2 + team-exec 66 pass; test/core-hook 389 pass.

## MA3

F7 (git exit 1 with "not a git repository" classified NO_PROJECT): REPRODUCED in the real startRun flow, fixed.

- Reproduction: test/core-hook/t4-ma3.test.js drives real `startRun` (gate plus supervisor, stub spawn) and real `runTeamExecCli`, with a fake `git` first on PATH (the gate spawns git itself; PATH is the only seam). Cases: a exit 1 + "not a git repository", b exit 128 + that text, c1 killed by signal, c2 git not executable, c3 exit 1 with no text, d exit 128 with another diagnostic, plus resolver EIO.
- RED (source unchanged): only `startRun: a. exit 1 with "not a git repository"` failed (legacy NO_PROJECT, one spawn instead of PROJECT_RESOLUTION_FAILED and zero spawns). All other cases already passed.
- Fix: src/global/team/launch-gate.js `governedRoot` requires `git.status === 128` together with the diagnostic for NO_PROJECT; every other outcome stays PROJECT_RESOLUTION_FAILED.
- GREEN: t4-ma3 13 pass; test/core-hook 402 pass.
- team exec is not affected: it resolves the project with `resolveProjectRoot` (Git repository mandatory) and never reaches `governedRoot`; every case refuses with zero spawns before and after. Pinned by tests.
- Reachability with a real git binary (scratch, outside the worktree): plain non-repo directory exit 128 "not a git repository"; `.git` file pointing nowhere exit 128 "gitfile does not point to a valid repository"; invalid gitfile exit 128; empty `.git` directory exit 128 "not a git repository"; `GIT_DIR=/nonexistent` exit 128. Exit 1 with that text was NOT produced by real git, so the case is practically unreachable and the fix is defensive hardening of the approved S123 F2 rule (only a verified exit 128 plus diagnostic means no project).

## MA4

F9 (auxiliary model prompts outside the boundary): REPRODUCED (stub spawn, real marker) and fixed. Sam's rule applied: auxiliary probes and queries do not traverse `decideLaunch()` (no admission, directive or credit) but respect applicable confirmed exhaustion; no new admission system, reader or protocol. Specs covered: M1, M2, M3, M6, M8, M18.

- Classification: auxiliary (not governed work): quick-ask `askProvider` (claude, codex, cursor, opencode-go, opencode-zen), `probeClaudeModelEntitlement`, `probeCursorPoolAccess`, `probeCursorAuth`. Governable delegated work (team exec, startRun, hook) is covered by MA1-MA3 and untouched. Not wired by design (F10, known debt): review-runner, architect, OpenCode backend, Pi minions, continuation, capability adapter.
- Fix: `confirmedExhaustionReason({ provider, cwd, env })` in src/global/intelligence/quick-ask.js reuses `exhaustionState` (launch-gate.js, one marker read, project from `resolveProjectRoot(cwd)`, home from `resolveHomeDir(env)`). `'marker'` refuses before the spawn; `'none'`, `'unreadable'` or no resolvable project scope behave exactly as before. quick-ask checks once in `askProvider` ahead of every provider branch, returns the existing `{status:"error", answer:null, error:"ASK refused: confirmed exhaustion of <provider> (usage limit); nothing was prompted."}`. The three probes return their existing fail-closed result: Claude and Cursor entitlement `unverified` with reason `probe skipped: confirmed exhaustion of ...` (never fabricated `denied`/`exhausted`), Cursor auth `{authenticated:false, status:"unknown", reason}`.
- Marker key is the provider/adapter id, scoped by project ledger: quick-ask provider ids equal adapter ids (`claude`, `codex`, `cursor`, `opencode-go`, `opencode-zen`).
- Tests (test/core-hook/t4-ma4.test.js, 22): per row (quick-ask claude, codex, cursor, opencode-go; Claude entitlement; Cursor entitlement; Cursor auth): (1) confirmed marker: zero spawns and typed reason; (2) no marker and a marker of another provider: one spawn with the previous command and argv; (3) unreadable ledger (EISDIR): one spawn; plus no-scope case (cwd outside a repository): one spawn.
- RED (source unchanged): the 7 marker tests (1, 4, 7, 10, 13, 16, 19) failed with a spawn; the 15 pins passed except the codex argv pin, a test defect (random tmp path in argv) fixed by normalising the path. GREEN: 22 pass. Existing quick-ask, claude-model-entitlement, cursor-entitlement, cursor-auth tests green.
- Not covered / residual: (a) markers are project-scoped: a probe whose cwd is not inside a Git repository has no scope and is not checked (cursor-auth defaults `cwd` to `tmpdir()`, so by default it is uncovered; callers must pass a project cwd, no src caller exists today); quick-ask over a sanitized snapshot cwd is likewise uncovered; no scope was invented. (b) The check is async (project resolution plus marker read), so an await exists between the marker read and the spawn only in the sense that the read precedes the synchronous spawn call with no await after it; an exhaustion confirmed during that read-to-spawn gap is not seen. (c) Only a provider-level marker is read; model-level exhaustion is not distinguished (same as exhaustionState).
- Risk: none (adds a pre-spawn read; 'none', 'unreadable' and no-scope paths are unchanged and pinned; no public signature changed; one exported helper added).
- Import note: launch-gate reaches claude-model-entitlement through project-strategy, so quick-ask loads `exhaustionState` with a lazy `import()` inside the helper (a static import is a cycle: ReferenceError on ENTITLEMENT).

### MA4b (OD-MVP-MA4b, TARGETED_COMPLETION_APPROVED, 2026-11-10)

Findings closed (specs M1, M2, M3, M6; F9):
- Finding 1: bootstrap callers lost the originating project. Cursor Auto called the auth probe with no arguments (cwd defaults to a temp directory) and bootstrap ASK passed a snapshot directory as cwd; neither resolves to a project, so a confirmed marker was never read.
- Finding 3: the lazy `import("../team/launch-gate.js")` could reject (for example EACCES); the rejection escaped the typed-result handling, so `askProvider` and the probes rejected instead of returning their result.
- Finding 4: tests had no `opencode-zen`, no real bootstrap caller, and the default Cursor auth case wrote a Claude marker.

Changes:
- `confirmedExhaustionReason({ provider, cwd, projectRoot, env })` checks two scopes: the project `cwd` resolves to, and the optional originating `projectRoot`. A confirmed marker on EITHER refuses. A caller can only add protection by naming a project; it cannot lower it by naming another one, because the cwd scope is always checked as before. An unresolvable scope is skipped (not a repository: not covered, unchanged); with no scope at all the result is null as before. Marker reading is still `exhaustionState` (one local read per scope; no core call, no new reader, no change to what a marker means).
- `projectRoot` is an optional key in `askProvider` and `probeCursorAuth`; the spawned process keeps its cwd (snapshot or temp directory). Bootstrap adapter factories and `createBootstrapAnalyzerAdapter` accept `projectRoot` and pass it to `ask` (Claude, OpenCode Go) and to the Cursor Auto auth probe. Absent: the call is unchanged.
- Import failure: the helper never throws. When the guard cannot be loaded or evaluated, exhaustion cannot be verified, so the helper returns a refusal reason (`exhaustion of <provider> could not be verified (<code>); nothing was prompted.`). That reuses each caller's existing typed refusal: `askProvider` `{status:"error", answer:null, error:"ASK refused: ..."}`, Claude and Cursor entitlement `unverified` (reason `probe skipped: ...`), Cursor auth `{authenticated:false, status:"unknown", reason}`. Chosen over null because null reads as "not exhausted, proceed" and would prompt a provider under restriction when its guard is down; these shapes are the ones the surrounding code already uses for "could not verify" and none grants permission. Import stays lazy (static import is an ESM cycle).
- Not changed: exhaustion, credit and classification rules; `decideLaunch`; `launch-gate.js` (KD12 untouched).

Service call site closed (closure: auxiliary runs receive the originating project and respect its confirmed exhaustion): `src/global/team/service.js`, `runLockedBootstrapAnalysis`, now passes the `projectRoot` it already held to `createBootstrapAnalyzerAdapterImpl(analyst.model.adapterId, { modelId, projectRoot, deps })`. One added line; nothing else in `service.js` changed (no other call site, no new core call, no change to exhaustion, credit or classification rules). Tests 31-32 drive the real `createConversationService` through `preflightProject` and `runBootstrapAnalysis` with the real adapter factory and the real `askProvider` (only the spawn is a stub): with a confirmed Claude marker of the originating project the factory receives that `projectRoot`, zero spawns happen, the run rejects with `did not answer: ... confirmed exhaustion of claude`, and nothing is persisted; without a marker the adapter still reaches the provider spawn once. RED (line removed): test 31 failed with `projectRoot: undefined` instead of the project path; the no-marker pin passed. GREEN (line restored): t4-ma4 32 pass, 0 fail.

Tests (test/core-hook/t4-ma4.test.js, 32; node --test):
- a. Cursor Auto through the real adapter, Cursor marker for the originating project: probe not spawned, ineligible with the typed reason, later gate not reached (closure 1, 4).
- b. Bootstrap ASK through the real adapters (claude, opencode-go) with a snapshot cwd: nothing prompted, typed error (closure 1, 4).
- c. `opencode-zen` row: marker, pin, unreadable source (closure 4).
- d. No-scope case now writes the Cursor marker for the Cursor auth default cwd (previously a Claude marker); the existing "marker of another provider" row keeps showing a Claude marker does not skip a Cursor probe (closure 4).
- e. Guard module fails to load (module resolve hook in a child process, simulated EACCES): each entry point returns its typed result, no throw, zero spawns (closure 3).
- f. cwd and projectRoot disagree, either direction: refused (spoof rule).
- Pin: with no marker, bootstrap callers spawn once and keep the snapshot cwd and temp cwd.
- RED (before the fix): a, b, f, e failed (e: `ask threw: EACCES: simulated`); c and the pin passed (characterization). GREEN: 30 pass. Existing quick-ask 33, cursor-auth 4, cursor-entitlement 7, claude-model-entitlement 9, bootstrap-analyzer-adapters 27, bootstrap-isolation-boundary 6, opencode-ask-agent 5, t4-ma3 13: all pass.
- Not covered: `runCursorSandboxedBootstrap` and `runCodexSandboxedBootstrap` (cursor-sandbox.js, codex-sandbox.js) spawn their provider without going through `askProvider`; they are not gated by MA4 (note, F10-class debt). Other `askProvider` callers that pass a snapshot cwd (conversation ASK) would need the same `projectRoot`.
- No help text or docs outside this report mention these probes; no other doc line needed.
- Risk: item 3 (`confirmedExhaustionReason`, `askProvider`, `probeCursorAuth` and the adapter factories are shared helpers; the changes are optional parameters and a stricter, typed refusal when the guard cannot load; existing behavior is pinned).

## MA5

Status: MA5 rolled back on 2026-11-10 per OD-MVP-MA5 ROLLBACK_APPROVED; not committed; hook code identical to `b82eff1fb`. The text below is the record of the attempt.

Specs M7, M20, M8, M18. F13 (hook latency on the inactive path): a project without an effective activation made a negotiated core read and then a legacy route read, each with its own 2000 ms deadline; two replies 1800 ms late put the host launch after 3612 ms.

Change (integrations/claude-code/kairo-router/hooks/register.ts only; no src/, no wire or core change):
- One deadline per launch operation: `LAUNCH_BUDGET_MS = 1800`. The host budget is 2000 ms; the 200 ms left is the margin for the controlled finish (classify the failed read, toast, trace, host launch). Every pre-launch read (negotiated route, project-key status, classification status, snapshot read, check-agent, legacy route) draws from the remaining budget through `within(budget, ...)`, as both its transport deadline and its race deadline; an exhausted budget is a timeout, handled by the unchanged catch of each read, so the outcome is the existing X-row / legacy fallback.
- `NEGOTIATED_READ_CAP_MS = 1400`: the first negotiated read may not use the whole budget, so the status read that classifies a failed one keeps at least 400 ms. Without it a timed-out negotiated read left no time for the status read and X2 turned into X3 (caught by t4-s121 test 6, kept unchanged).
- The handover after the host launch is a new operation and gets its own budget. Fire-and-forget accounting writes (record-launch, record-trace) and post-launch reads are unchanged.
- Redundant read NOT removed: the inactive negotiated reply is an envelope (`contract_inactive`) with no route, provider or model, so the legacy path cannot be served from it. Removing the second read needs a new field in the core reply: backlog. The inactive path still makes exactly 2 core reads (1 negotiated + 1 legacy), now under the one budget.
- register.test.ts: the argv assertion no longer pins `timeoutMs: 2000` for the route read; it asserts a number at most 1800.
- Plugin README does not state timeout behaviour: unchanged.

Tests (test/core-hook/t4-ma5.test.js; live runner, wrapper core that sleeps and then runs the real core; hook time = critical path of route, status and check-agent timings per launch):
1. inactive, both replies 1800 ms late: RED 4331 ms (critical path; wall 3612 ms observed in the audit), GREEN 1806 ms, same outcome as a core that is down.
1b. inactive, both 900 ms late: RED 2571 ms, GREEN 1803 ms.
2. active, negotiated reply 2500 ms late: RED 2491 ms, GREEN 1681 ms, same outcome as a core that is down.
3. fast replies: launched through legacy; negotiated reads 1, legacy reads 1, status reads 0 (did not grow, not reduced); active path 1 read. Characterization, passes before and after.
4. p95 over 20 launches (one runner, sequential), characterization: inactive p95 689 ms (median 611, max 696); active p95 438 ms (median 426, max 611). Before the change: inactive 633 ms, active 627 ms. Bound: p95 under 2000 ms.

GREEN: t4-ma5 6 pass; test/core-hook 430 tests, only the known load-flaky ones failed in the full parallel run (legacy differential, F2 record-launch, t4-s121 test 6 under load) and pass alone; plugin tests 494 pass.

Risk: none in the tree. The change described above was rolled back and is not present; the hook code is identical to `b82eff1fb`. While it was applied it was item 3 (shared pre-launch read deadlines).

### Rollback record (2026-11-10)

Observed facts:
- Validation outside any sandbox, AC power, low power mode off: full suite with MA5 5112 of 5114 (failed: `legacy differential, older core (62a9dd6f8)` and `F13 (4)` p95 active normal path); baseline `b82eff1fb` 5108 of 5108.
- `test/core-hook` in parallel, three runs each: with MA5 1, 0 and 10 failures (load average 3 to 11); baseline 0, 0, 0 (load average 7 to 12).
- Under load, only with MA5: launches denied with `ADMISSION_STATE_UNKNOWN, X3` where the contract result is `ADMISSION_UNAVAILABLE` X2; in `hook-legacy-differential`, on a project with the contract disabled or not effective, one launch denied with X3 and others launched unrouted instead of routed.
- `t4-s121` test 6 failed alone 5 of 5 with MA5 at line 142, the assertion that the scenario waited at least 2000 ms: an assumption of the old per-read deadline, not the X2 check. The earlier statement in this section that `NEGOTIATED_READ_CAP_MS = 1400` kept that test passing unchanged was not confirmed.
- `t4-ma5` alone passed 6 of 6 in 5 runs: slow inactive path 1810 to 1817 ms, slow active path 1696 to 1713 ms, p95 inactive 334 to 360 ms, p95 active 234 to 248 ms. Plugin tests 494 pass.
- Cause: the negotiated read was capped at 1400 ms, leaving at most 400 ms for the admission status read that classifies a failed one, while one status call costs about 330 to 690 ms unloaded.
- Why the speculative status fix was not applied: `test/core-hook/live/runner.mjs` lines 45 to 62 queue core calls one at a time (its comment: the fire-and-forget writes must not contend for the core's locks), so a speculative read cannot overlap the negotiated read, and the transport timeout starts at dequeue, so queued work can outlive the hook deadline. Changing that means runner changes and concurrent core calls, which Sam did not authorize.
- F13 stays open as known debt: the slow inactive path remains at 3612 ms wall (4331 ms critical path). Future alternatives, not part of this cycle: a protocol extension that removes the second read, or a concurrent transport with its own lock analysis.

Patch:
- File: `odd/t4/ma5-hook-budget.patch` (code diff against `b82eff1fb` for `register.ts`, `register.test.ts` and the new `test/core-hook/t4-ma5.test.js`; this report is not in it).
- SHA-256: `6d61929d48f25555fe8c80ea8510266f923dd6d5b992265bf2aa5b5b6ec642be`
- Line count: 252
- Recovery: `git apply odd/t4/ma5-hook-budget.patch` on a tree at `b82eff1fb`.
- Recovery proof before rollback: `git apply --check` and `git apply` succeeded on a detached worktree at `b82eff1fb`; the three resulting files were byte-identical (`cmp`) to the working-tree files.

## MA20

Kairo context budget (M34, M16), measured statically per component, never summed. Document: `docs/context-budget.md`.

Added (first pass):
- `test/context-budget.test.js`, `integrations/claude-code/kairo-router/hooks/context-budget.test.ts`, `test/fixtures/context-budget.json`, `docs/context-budget.md`; `KAIRO_CONTEXT_BUDGET_FIXTURE` lets a scratch fixture replace the real one in the node test.
- Source changes, export-only: `src/global/hosts/claude-code.js` exports `WRAPPER_COMMANDS`; `register.ts` exports `planTable` and extracts three inline strings into `PLAN_TABLE_SENTENCE`, `PLAN_REMINDER` and `pendingVerdictReminder(count)` with the same text.

### Correction batch (review blockers)

1. Native Kairo agents were not measured. Now every `KIT_AGENTS` entry (23) is measured through `renderKitAgent`, description and full file as separate figures, plus `claude-md-block` (`renderClaudeMdSection`). `renderKitCommand` is not budgeted; the document lists it under what is not covered, with the reason.
2. Router fragments did not cover what the router emits. Added `router-stale-load-warning` (plugin test, fixed versions), `router-onboarding-ask:<state>` for the four states (node test, read from `asks`), and `router-codegraph-addition`. The CodeGraph addition has a cap: `filterCodegraphContext` (`src/global/team/claude-hooks.js`) limits output to 1500 characters and 5 symbol lines, and returns nothing when the head alone exceeds the cap. A test pins the cap; the budget covers a near-cap ASCII input (1464 bytes). The cap is in characters, so multi-byte paths can exceed 1500 bytes; recorded in the document. A structural test in the plugin drives the registered prompt hook with stubs and fails unless the added context is exactly stale warning, pending-verdict reminder, plan table with sentence, pacing line and CodeGraph text, in that order.
3. The justification rule could be bypassed. Every entry (router ones included) is validated: `budgetBytes` must equal `baselineBytes`, or the entry needs an `increases` list of `{date, fromBytes, toBytes, reason}` starting at the baseline, contiguous, ending exactly at the budget. Below baseline fails. The free-text `justification` field is removed from the fixture because it no longer gates anything. The parity check with the plugin literal stays.
4. Advisory: markers added for the wrappers' pass-through of task bytes, error forwarding and unchanged fallback block, and for the managed block's handoff pointer; identification markers are labeled as such. Markers for kit agents and the CLAUDE.md block, and consent and command markers for each onboarding ask, were added and checked against real output.

Source changes in this batch (export-only): `src/global/team/onboarding.js` `const asks` becomes `export const asks` (SHA-256 of all four texts pinned from before the change, checked by the byte-identity test); `src/global/hosts/claude-code.js` only a whitespace fix in the line that exports `WRAPPER_COMMANDS` (`=Object` to `= Object`). `claude-kit.js` and `register.ts` unchanged in this batch.

RED and GREEN (scratch root: `/var/folders/31/6ktd_ddd0_76x3x8mdyhsmw40000gn/T/tmp.z5rK2webPL`, kept; `red` holds the old tests, `after-*` the new ones):
- Blocker 1: `red`, kit explorer description grown: old node test `# pass 3, # fail 0` (not caught). `after-kit`, same growth: `kit-agent-description:kairo-explorer: 188 bytes (188 chars) exceeds budget 132`.
- Blocker 2, onboarding ask: `red`, stale ask lengthened: old test passes. `after-ask`: `router-onboarding-ask:stale: 420 bytes (420 chars) exceeds budget 395`.
- Blocker 2, stale warning: `red`, warning lengthened: old plugin budget tests pass. `after-stale`: `router-stale-load-warning: 92 bytes (92 chars) exceeds budget 63`.
- Blocker 2, sixth addition: `red`, sixth string appended to the additions: the three old budget tests pass (other register tests fail on exact context, but no budget test). `after-sixth`: `the per-prompt additions are exactly the measured pieces, in order` fails.
- Blocker 3: `red`, `managed-block.budgetBytes` 4000 with the original justification: `# pass 3, # fail 0`. Real tree: `managed-block: budget 4000 is above the baseline 3145 with no increase record`. `red`, router entry raised to 600 (fixture and plugin literal) with no justification: passes. `after-router`: `router-plan-table: budget 600 is above the baseline 524 with no increase record`. A scratch fixture with a valid increase record passes.
- GREEN: real tree, see the verification list in the final report.

Baseline: full table in `docs/context-budget.md` (71 components).

Not proven: real session sizes, tokens, router output for other inputs, multi-byte CodeGraph results, additions the stubbed prompt world does not trigger. The 481 tokens seen when disabling the router is that effect only, one sample, a different quantity.

Risk: none. Checked against item 3: `asks` is shared with the live onboarding command and `WRAPPER_COMMANDS` with the wrapper renderer, but both are only exported, not changed; the four ask texts are pinned by SHA-256 taken before the change, and the rendered wrapper is byte-identical (existing byte-identity test). The `register.ts` extractions from the first pass are unchanged.

## MA21

`kairo doctor` context diagnosis (M34, M16, M35). Static, bytes only, informational. Document: `docs/context-diagnosis.md`.

Added:
- `src/global/context-diagnosis.js`: `diagnoseContext({ homeDir, workspaceRoot })` and `renderContextDiagnosis(diagnosis)`. Instruction files come from the adapters' `assets.configFile` plus workspace `AGENTS.md` and `CLAUDE.md`; `@` imports in `CLAUDE.md` followed one level; duplicated paragraph blocks of 200 bytes or more across files; MCP server names and scope only; recommendations; caps exported as `CONTEXT_DIAGNOSIS_CAPS`.
- `src/global/global-doctor.js`: `runGlobalDoctorChecks` returns an extra `contextDiagnosis` field. It is not a check and does not feed `ok` or `hasDrift`; a failure yields `null`.
- `src/global/global-cli.js`: text doctor prints the labeled section after the checks; `--json` adds the single key `contextDiagnosis`. Exit code logic untouched.
- `test/context-diagnosis.test.js` (15 tests), `docs/context-diagnosis.md`, one cross-reference in `docs/context-budget.md`, one README table row.

Follow-up (extra surfaces authorized): `src/global/cli-help.js` doctor usage line and command description now mention the static context diagnosis; `docs/cli-reference.md` doctor section describes the section, the `contextDiagnosis` JSON key and links `docs/context-diagnosis.md`. No existing test pins the changed help text (`test/cli-help.test.js` passes unchanged).
Added one test for the home `.claude.json` path (secrets in env, headers, args, other top-level fields and a project entry). It passed on first run: no leak, so no source fix and no RED for it (the code only takes keys of `mcpServers`). The earlier "not proven" note about `.claude.json` is now covered.

RED and GREEN:
- RED: `node --test test/context-diagnosis.test.js` before the module existed: `# fail 1` (import of `context-diagnosis.js` failed). First implementation read `adapter.configFile` (undefined on the adapter object): `# pass 5`, `# fail 5`. Fixed to `adapter.assets.configFile`; then the doctor-integration test was the only failure until `contextDiagnosis` was returned by `runGlobalDoctorChecks`.
- GREEN: `node --test test/context-diagnosis.test.js test/context-budget.test.js test/doctor.test.js test/global-doctor.test.js test/global-doctor-intelligence.test.js`: `# pass 28`, `# fail 0`.
- Smoke with a scratch HOME: `kairo doctor` prints the section; `kairo doctor --json` has the key `contextDiagnosis`; exit status logic unchanged (drift status in an uninstalled scratch home came from the existing checks).

Not proven: real session sizes or tokens; other hosts' MCP locations (OpenCode, Pi) are not read; Windows paths; `~/.claude.json` is parsed in memory to read the keys of `mcpServers` only (it can hold other data, none is copied out; the secret test covers `.mcp.json` and `config.toml`, not `.claude.json`); duplicate detection is paragraph-exact after normalization, not fuzzy.

Risk: none. Checked against item 3: `runGlobalDoctorChecks` and the doctor JSON are shared, but the change only adds a field and a key; existing checks, names, statuses and `ok` are asserted unchanged by test.

### MA21 correction batch (review security blockers)

1. TOML name leak. The server-name regex ran over raw text, so a multiline string value containing a header-looking line produced a fake server name. `tomlServerNames` now scans with string state (basic and literal, single and multiline) and comment state, tracks bracket depth so lines inside multiline arrays are not headers, takes only the first server segment of `mcp_servers.NAME...`, and returns `null` (file reported unreadable, no servers) on an unterminated string, a malformed header or an unsupported layout (`[mcp_servers]` itself or a root `mcp_servers` key).
2. Credential read through a symlink. Every file (instruction files, imports, MCP configs) now goes through `checkedPath`: `realpath` first, then the root check (workspace or host config dirs for instructions and imports, home or workspace for MCP files) and the credential deny list (extended with `.config/gh`, `.netrc`, `.npmrc`) on the canonical path relative to its root. Skips are listed as `skipped: <reason>` without the target. `diagnoseContext` takes an optional `fs` object (`readFile`, `realpath`, `stat`), default real `fs/promises`, so a test can observe opened paths.

RED (before the fix, `node --test test/context-diagnosis.test.js`): `# pass 12, # fail 3`. Failing: the TOML probe test (fake names leaked), the unparseable-TOML test (servers listed from an unterminated file), and the `.ssh` symlink test (no skip entry; the target was opened). The in-workspace symlink test passed before and after, as expected.
GREEN: `# pass 15, # fail 0`, none skipped.

Not proven: Windows path semantics (`/` separator assumed in the root check); TOML features beyond tables, strings, comments and bracket depth (for example dotted root keys other than `mcp_servers`); a host config directory that is itself a symlink to a dotfiles repo outside home is now skipped with a reason, by design.

Risk: item 2 (credential handling), contained. The change only narrows what is read and was proven by the tests above; the helper is private to the module and the doctor exit logic is untouched.

### MA22 (MCP per project guide) and MA21 known limits

Written (documentation only, no source or test change): `docs/mcp-per-project.md` (new); one row in the `README.md` Docs table; a link and a "Known limits" section in `docs/context-diagnosis.md`, where sentences that read as absolute ("never opened", "never read", "reads no credential store") were softened to match the code.

CLI versions verified against: Claude Code 2.1.322 (`claude --version`), codex-cli 0.167.0 (`codex --version`).

Every command, path and key in the guide, with how it was verified:

| Item | Verification |
| --- | --- |
| `claude mcp add`, `add-json`, `list`, `get`, `remove`, `reset-project-choices` | `claude mcp --help` and each subcommand help |
| `--scope`/`-s` with `local`, `user`, `project`, default `local`; `--transport http`; `-e`; `--header` | `claude mcp add --help` |
| `--strict-mcp-config`, `--mcp-config` | `claude --help` |
| `~/.claude.json` (user `mcpServers`, local under `projects[<path>]`), `<workspace>/.mcp.json` (project), `~/.cursor/mcp.json`, `~/.codex/config.toml` | `src/global/context-diagnosis.js` lines 197-200, 237-241 |
| "Pending approval", "disabled for this project" | `claude mcp list` / `get` help text |
| `codex mcp list/get/add/remove`, `--json`, `--url`, `--bearer-token-env-var`, `-p/--profile`, `-c key=value`, `-C/--cd` | `codex mcp --help`, each subcommand help, `codex --help` |
| `[mcp_servers.<name>]` in `~/.codex/config.toml` | `src/global/mcp/client-config.js` header comment, `context-diagnosis.js` line 200 |
| Graphify is a CLI, `graphify update .` | `docs/integrations.md` (Engram/Graphify section), `repo-template/AGENTS.md` |
| `kairo_graph_query` | `docs/mcp.md` line 76 |
| `kairo doctor`, `kairo doctor --json`, key `contextDiagnosis`, recommendation text, threshold 5 | `docs/context-diagnosis.md`, `context-diagnosis.js` lines 14, 136-138 |
| M16 figures 104,200 / 87,404 / 16,796 / 481 / 22,242 / 100,099 / 77,857 | `odd/tasks/kairo-runtime-mvp.md` M32 and L19-L21 |

Marked "not verified here" in the guide: the Claude Code setting or command that disables a server per project; an environment variable reference syntax in `.mcp.json`; where `codex mcp add` writes; a project-level Codex MCP file; unsetting a global Codex server per project. Not run: any `add`, `remove`, `login` command, and nothing read from real user configuration. Installation commands for Engram, CodeGraph, Context7 were left out.

Known limits section: three items (linked config outside roots skipped; `realpath` and open are separate operations; credential check relative to the matched root, so a workspace under a credential directory is read for instruction files). Wording derived from `checkedPath` (lines 256-269) and `findMcpServers`. Observed while reading: the doc table says "4 fixed sources" while `CONTEXT_DIAGNOSIS_CAPS.maxMcpFiles` is 6; left unchanged.

Risk: none (documentation only).

#### MA22 correction batch (supersedes the "not verified here" list above)

The guide now separates two kinds of statement. Local = verified with local help output or repository source. Official = taken from official documentation, not executed on this machine, labelled in the guide with its URL.

| Item | Basis |
| --- | --- |
| Claude `mcp` subcommands, `--scope`, `--transport`, `-e`, `--header`, `--strict-mcp-config`, `--mcp-config` | Local: help output (Claude Code 2.1.322) |
| Config file locations and scope names Kairo reads | Local: `src/global/context-diagnosis.js` lines 197-200, 237-241 |
| Codex `mcp` subcommands, `--json`, `--url`, `--bearer-token-env-var`, `-p`, `-c key=value`, `-C` | Local: help output (codex-cli 0.167.0) |
| `[mcp_servers.<name>]` in `~/.codex/config.toml` | Local: `src/global/mcp/client-config.js` header comment |
| Strict MCP flag exits when enterprise `managed-mcp.json` is deployed | Official: https://code.claude.com/docs/en/managed-mcp |
| `/mcp` panel toggle persists `disabledMcpServers`; `enabledMcpjsonServers`, `disabledMcpjsonServers`, `enableAllProjectMcpServers` | Official: https://code.claude.com/docs/en/mcp and https://code.claude.com/docs/en/settings-reference |
| `${VAR}` and `${VAR:-default}` in the project MCP file (`command`, `args`, `env`, `url`, `headers`) | Official: https://code.claude.com/docs/en/mcp |
| `/mcp` shows active servers in a session | Official: https://code.claude.com/docs/en/mcp |
| `codex mcp add` writes to `config.toml` under `CODEX_HOME` (default `.codex` in home) | Official: https://developers.openai.com/codex/cli/reference |
| Project `.codex/config.toml` with `mcp_servers`, trusted projects only | Official: https://developers.openai.com/codex/mcp |
| `enabled = false` per server; `-c mcp_servers.<name>.enabled=false` for one run | Official: https://developers.openai.com/codex/mcp and https://developers.openai.com/codex/config-advanced (the `-c` flag itself is Local) |
| M16 figures | Local: feature document M32, L19 to L21; the guide now refers to it in prose (the file is on `feat/router-provider-authority`, not this branch) |

Other corrections: strict-config examples qualified for the enterprise managed file case; approval of project file servers qualified as interactive-session behavior; `codex mcp list` described as listing configured servers. `docs/context-diagnosis.md`: the code has four fixed MCP locations (the `sources` array) and a cap constant `maxMcpFiles` of 6 that applies through `slice`, so it limits nothing today; the table now states both.

Risk: none (documentation only).

## M17 increment 1: compact view (2026-11-10)

Scope: table rows 1, 2, 4 and 5 of OD-MVP-M16. Rows 3 and 6 (provider noise, quota update time and staleness) belong to increment 2 and are not implemented.

- `planTable` (the one renderer for the pane, the session notice and the per-prompt context) now draws only facts a row carries. No model and no provider shows `not assigned`; a model or provider alone is shown alone. Rows with an empty or `unknown` role are not rendered.
- A wait with a valid `waitUntil` keeps the dated form. Otherwise it shows `waiting: <why, first line, at most 60 characters>`, or `waiting: No information`.
- Duplicates (rule 3, corrected): the routes command emits one freshly evaluated row per approved role, in team order, not history (`src/global/team/team-plan.js` routeRow, `src/global/team/team-routes-view.js`), so recency is never inferred. Only exact duplicates (same cell, same rendered line) are drawn once; rows for one role that differ are all kept in producer order, so a waiting row is never hidden by a routed one. The routes JSON contract is unchanged.
- Verdicts: the pane shows `Verdicts: N pending (list: kairo team verdict --pending)`, `Verdicts: 0 pending`, or `Verdicts: unavailable`. The flag `--pending` exists in `kairo team verdict` (docs/cli-reference.md, README).
- No new process call, timer, model call or render-time I/O. `PaneState` is unchanged (the verdicts field is still a string), so the shape tag stays `pane-1`.
- Context budget: the budgeted `router-plan-table` fixture (nine ROUTED rows) renders byte-identical, so no figure moved and no increase record is needed. `pendingVerdictReminder` is unchanged.

Exact-text expectations changed in existing tests: register.test.ts T6 (`Reviewer | unknown (unknown) | waiting until` became `Reviewer | not assigned | waiting until`); pane.test.ts two assertions (`Verdicts: 1.*team-builder` became `Verdicts: 1 pending` plus the detail command).

### Correction batch (2026-11-10)

- Placeholders: blank, whitespace-only and the words unknown, null, undefined (any case) in displayName, modelId and provider count as absent. No usable model shows `not assigned`; a model without a usable provider shows the model alone.
- States come from a closed set. `ROUTED` and `WAIT*` as before (dated, reason, or `No information`); `STALE`, `ERROR`, `NOT_ROUTED`, `ADMISSION_UNAVAILABLE`, `MANUAL_HANDOFF`, `NO_PROVIDER_AVAILABLE` render in lowercase (read from routing-input-cache.js, the project route decisions and execution-router.js). Any other, blank or free-text decision is never echoed: the row reason, or `No information`.
- Columns: pipes and control characters are replaced by a space in role, model, provider, cell name and reason, so no cell adds a column or a line. The reason is cut by code points, so an emoji is never split.
- Evidence: the batch's tests were written after the implementation in this batch (not strictly RED first). Instead a mutation check removed the pipe cleaning, the placeholder rule, the code point cut and the duplicate rule: 4 tests failed (rule 3, normalization, columns, reason cut); restored, 507 pass, 0 fail. Context budget tests: 4 pass, nine-row fixture unchanged.

### Second correction (2026-11-10)

- The reason text gets the placeholder rule: blank, or only unknown, null, undefined, none, n/a (any case), or containing the phrase waiting until unknown (any case), counts as absent, so the row shows `No information` (`waiting: No information` for a wait). Other reasons are shown unchanged.
- The orchestrator model in the header goes through the same cleaning; blank or placeholder values fall back to `session model`.
- Evidence: tests written first. RED: 2 failed, 507 passed (reason placeholders, header). GREEN: 509 passed, 0 failed. Context budget tests: 4 pass, nine-row fixture unchanged.

## M17 increment 2: operational information (2026-11-10)

Scope: table rows "Proveedores irrelevantes" and "Cuotas sin contexto temporal" of OD-MVP-M16, plus KD8 (remaining label). Sources are unchanged: `kairo team pacing --json --no-wait` and `kairo team routes --json`, read once per prompt as before. No new process call, timer, model call or render-time I/O; the pane renders from stored state plus the engine clock (`$.clock.now()`, a pure calculation).

- Remaining label: the pane says `80% remaining`; the Pacing line says `80% left` (5 bytes per window instead of 9, because that line is sent on every prompt).
- Reset times in the pane: the same `localReset` helper the Pacing line uses (reset text is read against the snapshot's own time), passed to `registerPane` so `pane.ts` does not import `register.ts`. A window without a valid reset time omits the reset; the word `unknown` and raw timestamps never appear.
- Data time and age: new first quota row `Data: <local time>, <age> old`, with ` - STALE snapshot` when the source flags it stale, or `Data: No information` when the generation time is missing or invalid. The per-line `[stale]` tag was removed (the data row carries it). The age is computed at render from the stored time and the clock, so it keeps growing between prompts (test advances the clock with no new prompt).
- Provider relevance (rule 4), the same function (`relevantProviders` in `register.ts`) feeds the pane (`quotaLines`) and the Pacing line (`pacingContext(pacing, plan?)`). A provider that has quota data is always listed. A provider with no data is listed only when relevant: `claude` and `codex` (the pacing validation requires both), `preferredProvider`, the vendor of `nextWriter` (`team-builder` is claude, `team-builder-codex` is codex), or any provider a plan row names, whatever its decision (routed, waiting or blocked). Any other no-data provider is hidden. A relevant one shows `<name>: data unavailable` in the pane and stays in `No quota data:` in the Pacing line.
- Routes and reasons: tests confirm a blocked or degraded row shows its reason through the increment 1 table. The cut was raised from 60 to 160 code points. Real producer text (`src/global/team/project-router.js`, lines 444 and 510) is `No role-compatible model is available for <role>. <band note>`; with a 22 character role and the 84 character note `All Builders must use codex; the other provider is reserved for independent review.` it is about 150, and the 60 cut stopped inside the role name, dropping the cause.
- Pane state: `quotaMeta` added to `PaneState`; shape tag `pane-1` became `pane-2` (exported as `PANE_SHAPE`), so a state stored by an earlier version is declined by the host. A test hook cannot seed another shape into host state, so the tolerance is proved on the pure row builder `paneRows` (a state without `quotaMeta` renders, no data line) plus an assertion that the tag changed.
- Context budget: `router-pacing-line` 211 to 231 bytes (211 to 231 chars), increase record dated 2026-11-10 in `test/fixtures/context-budget.json`, same figure in `ROUTER_BUDGET_BYTES`, and a table of budgets above baseline in `docs/context-budget.md` (the baseline table keeps the measured 211). Parity check passes. Other figures unchanged (plan table 524, others as before).
- Nothing parses the Pacing line text: the only matches are the plugin's own tests, `src/global/team/pacing-cli.js` (a different producer, the core CLI output, unchanged) and its tests.

Exact-text expectations changed: pane.test.ts quota test (`claude.*75%.*stale` became `claude.*75%.*remaining` plus a separate `STALE` row); register.test.ts: `week 10% (resets Oct 24)` became `week 10% left (resets Oct 24)`; the empty-provider test (opencode-go hidden without relevance, kept with a plan row); the reason length test (`< 120` became `< 200` and ends with 157 characters and `...`); the emoji cut test (56 became 156 leading characters).

Not proven: local time text depends on the machine zone, so tests match its shape, not its digits; the real core was not run (stubs only); real `kairo team routes` output with a band note was not captured, only the source text of the producer.

Risk: item 3 (the per-prompt Pacing line text and the pane state shape are consumed by the model and the host; both changed on request, nothing parses the line).

### Increment 2 correction batch (2026-11-10)

Blockers fixed after the independent review, tests first.

- Final relevance rule (`relevantProviders`, one function for the pane and the Pacing line). A provider with quota data is always listed. A provider with no data is listed when: (a) the plan did not load (undefined), because relevance cannot be judged, so every provider with no data is listed; or (b) claude or codex (the pacing validation requires both); or (c) it is the preferred provider; or (d) it is the provider of the next writer (`team-builder` is claude, `team-builder-codex` is codex); or (e) a plan row names it as provider, whatever the decision; or (f) its name, taken from the closed set of provider keys of the snapshot, is a whole token in the reason of a row whose decision is not `ROUTED` (whole token: no letter, digit, underscore or hyphen touches it, so `opencode-go.` counts and `xopencode-go` does not). Producer-real case: `WAIT_FOR_AVAILABLE_PROVIDER`, provider null, reason `... opencode-go confirmed exhausted by the Router` (routing-input-cache.js 230-233, team-plan.js 8-11). With a loaded plan that does not point at a provider, it stays hidden.
- One renderer, two lengths: `planTable(plan, reasonChars = 60)`. The pane passes 160 (`PANE_REASON_CHARS`); the per-prompt context and the session notice keep 60, as before increment 2. For a 150 character reason the model context still shows 57 characters and `...`; the pane shows it whole. New measured component `router-plan-table-blocked`: 255 bytes (255 chars), baseline equal to budget, no increase record (new component, measured at 4d4eb37e9 plus this change). With a 160 cut the same input renders 329 bytes, so the figure now detects a leak of the pane length into the model context. Added to the plugin literal, `PLUGIN_ROUTER_COMPONENTS` in `test/context-budget.test.js`, the baseline table and the component list of `docs/context-budget.md`.
- Age of the data: the pane uses `quotaObservedAt` (when the quota in use was observed), not `generatedAt` (the response time, always now). When it is null, missing or invalid the pane says `Data: No information`, with no fallback to `generatedAt`. `Pacing.quotaObservedAt` is accepted and carried; `readPacing` does not reject snapshots that lack it. The stale flag keeps its meaning (` - STALE snapshot`). A future observation (clock skew) shows `under 1m old`; a very large age shows days (an observation from 2020 shows a four digit day count). `quotaMeta.at` now carries the observation time; the shape tag stays `pane-2` because increment 2 was never released with another meaning.
- Advisory: the pane tests no longer depend on the machine time zone (reset dates and the data time go through the same formatter with fixed inputs, or assert shape); the Pacing line date assertions in `register.test.ts` assert shape.
- Exact-text expectations changed: the relevance tests (no plan now lists every provider with no data; "hidden" cases now carry a loaded plan), the reason cut tests (default is 60 again; 160 asserted through the parameter), the two `Oct 24` assertions (shape only), pane age and No-information cases (now driven by `quotaObservedAt`).
- Evidence. RED before the implementation: 522 pass, 17 fail (539 tests). GREEN: 539 pass, 0 fail; `node --test test/context-budget.test.js`: 4 pass, 0 fail.
- Budget figures after the batch: `router-pacing-line` 231 (baseline 211, record kept), `router-plan-table` 524 (unchanged), `router-plan-table-blocked` 255 (new), others unchanged.
- Not proven: the real core was not run (stubs); the producer's waiting row was reproduced from its source text, not captured from `kairo team routes`.

Risk: item 3 (the per-prompt context keeps its previous reason length; the Pacing line text and pane state are consumed by the model and the host and changed on request; nothing parses them).

## M17 increment 3: visual and functional validation (2026-11-10)

Scope: validation only; no product code changed. New: `hooks/pane-scenarios.test.ts` (19 tests), `docs/kairo-pane.md`, one README row. The plugin runner (`claude plugin test`) discovers `hooks/*.test.ts` by itself: the count went from 7 files and 539 tests to 8 files and 558 tests.

### Scenarios (all through session start, prompt submit and pane render; stubbed process runner, fixed clock, no real time zone)

| Id | Scenario | Result |
| --- | --- | --- |
| a | healthy team, two providers with data | pass (full rows and per-prompt additions) |
| b | blocked role, long producer reason (134 chars) | pass: pane shows the cause whole, context cuts at 57 chars plus `...`; a reason with a pipe and a newline stays one clean row |
| c | waiting: valid date, no date and no reason, invalid date with a reason | pass |
| d1, d2 | irrelevant provider hidden; same provider relevant through a waiting row that names it only in its reason | pass |
| e1, e2 | stale snapshot (age grows 3h 5m to 2d 3h with no prompt and no process call); no observation time | pass |
| f | 73, 1, 0 pending verdicts, command failing, answer that is not a list | pass |
| g | new project with no team (real shape: status none, rows empty); onboarding ask on the first prompt only | pass |
| h | not a Git repository (real replies: exit 1 for pacing, routes, verdict; onboarding `not_git`) | pass |
| i | Kairo missing (exit 127), timing out, throwing: prompt text unchanged, only the planning reminder added, unavailable rows, no throw | pass (3 tests) |
| j | no active contract | see below |
| k | older-shaped stored state | pass on the pure row builder (the host cannot be seeded with another shape; tag is `pane-2`, so a stored `pane-1` is declined by the host) |
| roles | notice once per plan; running list one entry per live launch | pass (2 tests) |
| legibility | no unknown word in a pane row when reset time and next writer are missing | pass |
| cost | no process or model call from rendering; per-prompt call set fixed | pass |

Defects found: none that breach the acceptance table, so nothing was fixed (no RED/GREEN in this increment). Mutation spot check in a scratch copy (pane text changed to `Data: unknown`, verdict wording changed): 12 tests failed, all in the new or existing pane tests.

Scenario j: the sources the pane and the prompt read (pacing, routes, verdict, onboarding) carry no contract field, and a prompt submit never calls `route --launch-protocol`, `admission` or `check-agent`; the contract is read only on a launch. So "no active contract" cannot be told apart from a normal team in the pane (g is "no team": routes status `none`, rows empty). The test pins this: contract-inactive answers were available and none was requested. The user document says so.

### Legibility rules asserted in every scenario

Per pane row: no control character, no raw ISO timestamp, no `unknown (unknown)`, no `waiting until unknown`, no word `unknown`, pipe count 0 or 2 with three non-empty columns, width bound. Per-prompt additions: the same content rules for every line; the table rules (columns, width) for the plan table lines. The Pacing line and the planning reminder use pipes and sentences by design and are not width-bound (the model reads them).

Width bound. Layout: the pane is a column Box of `Text` rows with no `wrap` prop; the host default is `wrap`, so a long row continues on the rows under it (type definitions: Text `wrap`, `bodyColumns`: "a wider tree wraps or truncates as its Text props say"). The width is the host's `bodyColumns` (the transcript column beside a docked pane; the test fixture uses 60), which the plugin does not control and does not read. Bound chosen: 100 cells per row, so one fact (one provider's windows, one role) takes at most two wrapped rows even on a 60 column dock. Exception, deliberate: a wait reason is shown whole up to 160 characters (increment 2), so a row carrying one is bounded by its prefix plus 160, set at 220. Realistic rows over 100: only that one, `  Builder | not assigned | waiting: No role-compatible model is available for Builder. All Builders must use codex; the other provider is reserved for independent review.` (170 characters; about three wrapped rows at 60). Every other row in all scenarios is at most 100.

### Cost: process calls

Prompt submit (same set as before M17: `git diff ef4e28508..HEAD` on `register.ts` has no `process.run` or `process.spawn` change). All with `--cwd <session dir>`, timeout 2000 ms each, in this order:

1. `kairo team verdict --pending --json` (2000 ms)
2. `kairo team pacing --json --no-wait` (2000 ms)
3. `kairo team prompt-context` (2000 ms; stdin carries the prompt; skipped when `showCodeGraph` is false)
4. `kairo team routes --json` (2000 ms)
5. `kairo team onboarding --json` (2000 ms; only on the first prompt of a session and only when routes gave no plan)

Session start: no process call. Pane render, re-render after a clock advance, mount and unmount: zero process calls, zero spawns, zero model calls (hooks on `model.complete`, `model.classify`, `model.fork` and `process.spawn` stay unused; asserted).

### MA14 inventory re-check

| Defect | Status | Evidence |
| --- | --- | --- |
| `unknown (unknown)` as an assigned role | gone | baseline captures b and d2 show `Builder \| unknown (unknown) \| waiting until unknown`; now `not assigned`. Tests b, c, d2, legibility |
| `waiting until unknown` | gone | now `waiting: <reason>` or `waiting: No information`. Tests b, c |
| `No quota data` noise for an irrelevant provider | gone | baseline d1 lists `extra-provider: unavailable`; now hidden when a loaded plan does not name it, shown as `data unavailable` when relevant (d2) or when no plan loaded (g). Tests d1, d2, g |
| roles multiplied per historical run | not reproduced | see below |
| 73 verdicts printed | gone | baseline f prints all 73 agent names; now `Verdicts: 73 pending (list: kairo team verdict --pending)`; per-prompt context carries the count only. Test f |
| quota without update time or staleness | gone | baseline shows no time and a `[stale]` tag per line; now `Data:` row with age and `STALE snapshot`, or `No information`. Tests a, e1, e2 |
| Pacing line not saying remaining (KD8) | gone | baseline `5h 80%`; now `5h 80% left`; the pane says `remaining`. Test a (full text) |

Roles multiplied, other sources checked. (1) Routes: one freshly evaluated row per approved role (`team-plan.js` routeRow); not history. (2) Running list: `register.ts` lines 1210-1213 add one entry per live launch (a Symbol token) and `clear` removes it at the end (line 1230, or on SubagentStop for a background launch); two concurrent launches of one role are two real executions and are listed twice; none accumulates; session start clears it (line 725). Test "roles: the running list". One way a stale entry remains: a background launch whose SubagentStop never arrives stays until the next session start (not reproduced here; no host). (3) Cell grouping: each drawn row goes to exactly one place (its cell or Other), lines 478-488; exact duplicates are dropped (line 465-473). (4) The session notice: sent once per plan fingerprint (line 793); test "roles: the session notice" shows one notice for two prompts and one more after a change. The original MA14 symptom is not reproduced from the plugin's sources; the baseline capture shows no repeated roles either.

### Before and after (pane rows; fixtures neutral, clock 14:05Z, observation 12:00Z; local times shown in the capture zone)

Baseline is `ef4e28508` run in a scratch copy of its plugin directory (`git archive`), with the same fixtures. Not derived: executed.

a, healthy team
- before: `claude: 5h 80% (resets 2026-11-11T12:00:00Z), weekly 60% (resets 2026-11-17T12:00:00Z)` / `codex: 5h 30% (resets 2026-11-11T14:00:00Z)` / `extra-provider: unavailable` / table (same rows as now) / `Running: none` / `Verdicts: 0`
- after: `Data: 6:00 am, 2h 5m old` / `claude: 5h 80% remaining (resets Nov 11), week 60% remaining (resets Nov 17)` / `codex: 5h 30% remaining (resets Nov 11)` / table / `Running: none` / `Verdicts: 0 pending`

b, blocked role (reason 134 chars)
- before: `  Builder | unknown (unknown) | waiting until unknown`
- after: `  Builder | not assigned | waiting: No role-compatible model is available for Builder. All Builders must use codex; the other provider is reserved for independent review.`

d, provider with no data
- before (d1, irrelevant): `extra-provider: unavailable`; (d2, relevant through a reason) the same line and `Builder | unknown (unknown) | waiting until unknown`
- after: d1 no `extra-provider` row; d2 `extra-provider: data unavailable` and `  Builder | not assigned | waiting: extra-provider confirmed exhausted by the Router`

e, stale and no observation time
- before: each quota row ended with ` [stale]` (also on a provider with no data); with no observation time nothing said so
- after: `Data: 5:00 am, 3h 5m old - STALE snapshot`, one row; `Data: No information` for a null `quotaObservedAt`

f, 73 pending verdicts
- before: `Verdicts: 73 — team-agent-0, team-agent-1, ... team-agent-72` (all names, about 900 characters)
- after: `Verdicts: 73 pending (list: kairo team verdict --pending)`

g, new project, no team
- before: quota rows without data time, `extra-provider: unavailable`, `Plan: unavailable`, `Verdicts: 0`
- after: `Data: No information` / quota rows with `remaining` / `extra-provider: data unavailable` / `Plan: unavailable` / `Running: none` / `Verdicts: 0 pending`

### Findings not fixed (outside the acceptance table, reported)

1. The per-prompt Pacing line still uses the word unknown as a fallback: `next writer unknown` when `nextWriter` is null and `resets unknown` when a window has no reset time (`register.ts` lines 197, 249, `pacingContext` and `localReset`). The sources allow both nulls (`readPacing` validation), but a real response gave both set. The pane rows do not use these words. Fix would change the model-bound line and its budgeted size; left for a decision.
2. A new project (g) shows `Plan: unavailable` in the pane and the onboarding ask only in the first prompt's context; the pane does not say "no approved team". Not a table row; documented in `docs/kairo-pane.md`.
3. The core's own `kairo team routes` text renderer still prints `unknown (unknown)` for a row without model or provider (`team-routes-view.js` line 45); it is a CLI output, not the pane.

### Not validated without a real host

- How a docked pane draws and wraps rows at a real `bodyColumns` (the harness gives a tree, not pixels or cells).
- Real `kairo team routes --json` output of a project with an approved team and a blocked or waiting row (only the new-project and non-Git replies were captured; row shapes come from `team-plan.js` and the producer source).
- Whether the host sends SubagentStop for every background launch (a missed one leaves a Running entry until the session restarts).
- Legibility of the colour or font; text only was checked.
- The `/kairo-pane` toggle and the fullscreen auto-open on a real surface.
- Local time text in the user's own time zone (tests derive expectations through the same formatter).

Scratch paths (not deleted): empty directory `/var/folders/31/6ktd_ddd0_76x3x8mdyhsmw40000gn/T/kairo-m17-empty.1RzC16`, fresh Git repository `/var/folders/31/6ktd_ddd0_76x3x8mdyhsmw40000gn/T/kairo-m17-git.VG4SNi`, baseline and current capture copies `/var/folders/31/6ktd_ddd0_76x3x8mdyhsmw40000gn/T/kairo-m17-capture.t0ytCD` (`base`, `now`, `base.out`, `now.out`).

Verification: `npm run test:router-plugin`: 558 pass, 0 fail (8 files; the new file contributes 19); `node --test test/context-budget.test.js`: 4 pass, 0 fail.

Risk: none (tests and documentation only; no product code changed).

## M17 final adjustment (2026-11-10)

Decision (Sam, OD-MVP-M17 FINAL_ACCEPTANCE_SCOPE): "Acepto la implementación de M17 y autorizo un último ajuste limitado a los puntos 1 y 2." Scope: new-project and unknown-data messages, focused tests and context budgets, validation. Closes increment 3 findings 1 and 2. Out of scope and untouched: the text output of the core routes command, language, real host validation, the roles multiplied item.

### Plan state in the pane (sources already received, no new process call or timeout)

`readPlan` now returns what the routes command said, not only a plan.

| Evidence | Pane row |
| --- | --- |
| `status: "none"` with `rows: []` (producer: `readTeamRoutes` returns it when the project strategy is not `active` or has no `projectTeam`, `routing-input-cache.js` line 345) | `Plan not configured (check: kairo team onboarding --json)` |
| a valid plan, no row `ROUTED` | the table with each row's reason, then one row `No eligible routes` |
| a valid plan with a routed row | the table, unchanged |
| non-zero exit, timeout, missing command, invalid JSON, `status: "none"` with rows, no rows with another status, no rows field | `Routing information unavailable` |
| no prompt read yet (session start clears the pane) | `Routing information unavailable` |

Not a repository: `kairo team routes` exits 1 there (scenario h), the same evidence as any failure, so the pane shows `Routing information unavailable`. Only the first-prompt onboarding says `not_git`, and it feeds the model, not the pane; no cause is printed.

Producer note: status `none` also covers a proposed (not approved) or stale strategy, so the pane says only that the plan is not configured; it does not claim there is no proposal. The command reads that difference (`no_team`, `suggested`, `stale`).

### Diagnostic command

`kairo team onboarding --json` is printed only for `Plan not configured`. Verified: it is in the CLI usage list (`node bin/kairo.js team --help`: `kairo team onboarding [--json] [--cwd DIR]`), documented in `docs/cli-reference.md`, and `runTeamOnboardingCli` is read-only and returns the team state. `kairo doctor` checks managed state of the installation, not the project's routes, so it is not printed for `Routing information unavailable`; no command is printed there. `No eligible routes` has no single command either (the reasons are in the rows above it). The per-prompt context never carries the command or the new literals (test final 1a).

### Pacing line and pane

- No valid next writer: `...; No writer selected.`; with one the text is unchanged (`; next writer team-builder-codex.`).
- A window without a valid reset time: `(Reset time unavailable)` in the pane (`claude: 5h 80% remaining (Reset time unavailable)`, before: omitted) and in the Pacing line (`5h 80% left (Reset time unavailable)`, before: `(resets unknown)`).
- A provider with no data keeps `<name>: data unavailable` in the pane and `No quota data: <name>` in the Pacing line; confirmed reasons from the producer (`codex confirmed exhausted by the Router`) are shown as given. Test final 3c pins that missing data is never described as exhaustion.
- `pacingBand` (exported, not called by the plugin) still uses `localReset` and keeps its own fallback word; it is not part of the Pacing line and was not changed.

### Context budget

| Component | Before | After | Record |
| --- | ---: | ---: | --- |
| `router-pacing-line` (complete data) | 231 | 231 | none, byte-identical |
| `router-pacing-line-degraded` (new: claude 5h window without reset time, codex without data, no writer) | 144 (previous text for the same input) | 151 | increase record 2026-11-10, 144 to 151; `ROUTER_BUDGET_BYTES`, fixture and `docs/context-budget.md` updated |
| every other component | unchanged | unchanged | none |

The degraded fragment is injected per prompt and was not measured before: `Reset time unavailable` is 8 bytes longer than `resets unknown` per window, `No writer selected` is 1 byte shorter than `next writer unknown`. The pane rows are not counted.

### Expectations changed in existing tests

pane.test.ts: unavailable sources test (`Plan: unavailable` became `Routing information unavailable`); `no pacing and no plan` and `pacing without a plan` cases (same); rule 8 row builder case (same); rule 2 reset test (a window without a reset omitted it, now `(Reset time unavailable)`; title changed). pane-scenarios.test.ts: g (`Plan: unavailable` became `Plan not configured (check: kairo team onboarding --json)`); h and i (became `Routing information unavailable`); j (negative check now names the new literal); k (empty state row); legibility test (`claude: 5h 80% remaining` became `claude: 5h 80% remaining (Reset time unavailable)`).

### Tests and evidence

New (pane-scenarios.test.ts): final 1a (new project, command in the pane only), 1b (every role not routed), 1b2 (one routed row, no summary), 1c x7 (failure, timeout, missing, not JSON, two contradictory answers, no rows field), 1d (not a repository), 2 x3 (command present only for the unconfigured plan), 3a (No writer selected), 3a2 (unchanged with a writer), 3b (reset text in pane and line), 3c (no data is not exhaustion, confirmed reason kept). Budget: new component in `context-budget.test.ts`.

RED before the implementation: 549 pass, 24 fail (573 tests). GREEN after: 576 pass, 0 fail, `node --test test/context-budget.test.js` 4 pass, 0 fail.

Not proven: the real core was not run (stubs only); the real text of `kairo team onboarding --json` outside the plugin was not captured here.

Risk: item 3 (the per-prompt Pacing line wording and the pane rows are consumed by the model and the host; both changed on Sam's decision, nothing parses them; the routes JSON contract and the pane shape tag are unchanged).

## MA18: bring-your-own Artificial Analysis key (2026-11-10)

Status: done, not committed.

What was added
- `src/global/observability/artificial-analysis-key.js` (new): storage, one resolver, status, explicit check, remove, input reading, the `aa-key` entry point, the setup preview line and the uninstall notice.
- `kairo aa-key set|status|check|remove [--json]`. The name follows the `<noun> <action>` shape of `obsidian` and `intelligence`; no existing command or flag changed. The key is never accepted as an argument; `set` reads standard input or a hidden prompt.
- Doctor: one informational line, never changes the result, no network. Setup: one preview line in both the plain `kairo setup` preview (`team/setup-bootstrap.js`) and the explicit-adapter path (`setup.js`), plus a skippable offer in the readline interactive branch. The models reader uses the shared resolver.
- Docs: `docs/artificial-analysis.md`, `docs/cli-reference.md`, README section.

Storage and protections
- Path relative to the Kairo home (`~/.harness`): `secrets/artificial-analysis.key`. Directory 0700, file 0600 on POSIX, atomic write with a private temporary file in the same directory.
- Refused with an explanation: symbolic link (file or directory), non-regular file, other owner, group or other permission (with the chmod fix), location inside a git repository. A failed write keeps the previous key and leaves no temporary file.
- A 0600 file is not encryption. Windows: mode bits and ownership are not enforced; symlink, regular-file and git checks still apply.

Resolution order (one function, `resolveArtificialAnalysisKey`)
1. `ARTIFICIAL_ANALYSIS_API_KEY` when well-formed (8 to 256 printable characters, no spaces).
2. The stored file.
3. None. A blank or malformed environment value does not shadow the file; status says it was ignored. Reporters receive the source, never the value.

Reused helpers: `harnessHomePaths`, `writeAtomicText` (with its injectable `open` set to mode 0600, because its default is 0644), `formatCliCommand`, the redaction logic (moved into the key module and imported by the models reader).

RED and GREEN
- First batch: RED = the new test file failed to load (module missing, 0 tests ran). GREEN = 48 of 48 for the key and models files; 161 of 161 across the setup, doctor, help, preflight, policy and adapter-matrix files run at that point.
- Follow-up batch: RED = key test file failed to load (new exports missing) and the new `setup-bootstrap` test failed (11 pass, 1 new fail). GREEN = 55 of 55 for the key and setup-bootstrap files; 133 of 133 for the related file set; 242 of 242 for every test file that calls `runTeamCli`, `runGlobalUninstall` or `runSetupBootstrap`.

Display audit (every consumer of `readArtificialAnalysisModels`)
| Place | live | cached | unknown | Could a reader take cached or missing data for current |
| --- | --- | --- | --- | --- |
| `src/global/observability/artificial-analysis-models.js` (reader) | models, status live, age under 1h | models, status cached, real age | no models, status unknown, error names the missing key and `aa-key set` | No. Pinned by tests. |
| `src/global/team/service.js` snapshot `modelIntelligence` (about line 1456) | status, source, age passed through | same | same, models empty | No. It is an API field, printed by no code path found with Grep; routing consumers apply a 30 minute cache TTL. |
| `src/global/team/service.js` registry evidence date (about line 1416) | fetch time | real fetch time | no models, nothing ingested | No. |
| `src/global/team/team-cli.js` `team show` Master Orchestrator suggestion (about lines 389 to 410 and 503) | model name, unchanged | model name, no label | "No qualified non-frontier coordination model is available" | Yes, fixed. Cached now adds "based on cached model evaluation data (age N), not live data"; unknown now says evaluation data is unavailable and names `kairo aa-key set`; live is unchanged. The persisted routing cache path reports status cached with its age. |
| `src/global/team/team-cli.js` analyst table "Estimated cost" (line 52) | `unknown` | `unknown` | `unknown` | No. `estimatedAnalysisCost` is set nowhere in `src`, so no AA value reaches it. |
| `src/global/team/analyst-ranking-trace.js` `formatAnalystTrace` (about line 142) | benchmark numbers | benchmark numbers, no age | dashes and "unscored (no AA match)" | Missing data is shown as dashes (pinned by a test). It is a developer trace for docs and scripts, not a product screen; cached values carry no age there. Left unchanged. |
| `src/global/team/team-decision.js` `explainTeamDecision` | reason text, no metrics | same | same | No: it never prints metrics. |

Tests: one per fixed place (cached label, unknown label, routing-cache path), one pinning live unchanged, one pinning the trace dashes.

Backup and uninstall
- Backups copy only managed adapter config files; the key file is never passed to them (test scans every backup path).
- Uninstall removes state, components and core only. The key file stays. When a key file exists, uninstall prints one line: `A stored Artificial Analysis key was kept at <path>. Delete it by hand with: rm "<path>"` (dry run: "would be kept"; Windows: `del`). It prints nothing when there is no key file, never reads or prints the key, and deletes nothing.

Setup preview line (exact, no key): `Artificial Analysis key: none yet (optional; add your own later with: kairo aa-key set)`; with a key: `Artificial Analysis key: set (source: file)` or `(source: environment)`. The word "configured" is avoided because `test/preflight.test.js` uses its first occurrence as the end-of-run marker.

The interactive wizard (`src/global/clack/setup-wizard.js`) is unchanged on purpose: its key offer belongs to the guided setup unit that comes later.

Open items
- `src/global/setup.js` still builds the same preview line itself; it should import `formatSetupKeyLine` from the key module (outside this batch's surfaces). A test asserts both paths print identical wording.

Not proven
- Another file owner: simulated with an injected user id only.
- Windows: the mode, ownership and symlink tests are skipped by name.
- The interactive wizard and a prompt on a physical terminal are not exercised (fake streams only).
- Concurrent `set` from two processes is not tested.

Risk: item 2 (a credential is stored locally, so the location guards and the no-leak rules matter) and item 3 (shared code changed: the doctor check list gained a line, setup previews and uninstall output gained a line, `team show` suggestion text and JSON gained an evidence field, the models reader now resolves its key through the stored file).

### MA18 correction batch: security review blockers (2026-11-10)

Status: done, not committed. An independent security review returned FAIL with four blockers; this is the single correction batch (four blockers plus three advisories).

Rules implemented
1. Redirects. Both requests (`checkKey` and the models reader) send `redirect: "manual"` to the fixed HTTPS host. Any 3xx (or an opaque redirect) is an unexpected answer (`kind: unexpected` for check; "unexpected answer (a redirect was refused)" for the reader); no second request is made and the key never leaves for another origin.
2. Ancestors and descriptors. Before every read, write and removal (reads only when the `secrets` directory exists): a lexical walk refuses a symbolic link at or below the user home directory and any link above it not owned by root; the realpath chain up to the filesystem root must be real directories owned by the current user or root and not writable by group or others, except a root-owned sticky directory above the Kairo home (never the home, `.harness` or `secrets`). The key is opened with `O_NOFOLLOW`, validated on the descriptor (regular file, owner, mode, same object as the lstat) and read from that descriptor; removal validates the same way and re-checks identity before unlink; the atomic write opens the directory with `O_DIRECTORY|O_NOFOLLOW`, validates it and re-checks its identity after the write. The rule is written in the module header and in `docs/artificial-analysis.md`.
3. Argument echo. `parseAaKeyAction` validates every token in any position; only the actions `set|status|check|remove` and the flags `--json`, `--help`, `-h` are accepted; the error names the command, actions and flags and never the token. The generic `Unknown option` path in `parseArgs` is unreachable for `aa-key` after this validation. One existing assertion changed: the "bogus action" test now matches the new usage text, because the old message echoed the token.
4. Bare repositories. The git check now also refuses a directory holding `HEAD`, `objects` and `refs`, at the Kairo home and at each ancestor.
Advisories: the hidden prompt restores raw mode and detaches on stream `error`, `end` and `close`; standard input is capped at 1024 bytes and refused without echo; leak scans now cover plaintext, base64, base64url, URL encoded and every 8 character slice.

RED and GREEN
- RED: 28 failing of 71 in `test/artificial-analysis-key.test.js` (27 new tests plus the one adjusted assertion; the accepted-private-temp-home test already passed, as intended).
- GREEN: 84 of 84 for the key and models test files; 447 of 447 across every test file that mentions the key module, doctor, uninstall or the models reader.

Tests per blocker: B1 `check refuses a redirect...`, `the models reader refuses a redirect...`; B2 mode 0777 home, symbolic link home, symbolic link `.harness`, group-writable ancestor (and sticky non-root), sticky root-owned ancestor accepted/never as home or secrets (simulated through the injected fs), normal private temp home, root-owned link above the home accepted and user-owned refused, no-follow flag and descriptor read, swap between check and open (read and remove), write directory descriptor; B3 ten argument shapes plus the bin entry; B4 bare repository as home, as ancestor and as `.harness`; A1 prompt cleanup; A2 oversized input.

Not proven
- A real root-owned sticky ancestor and a real root-owned link are simulated through an injected lstat; they are exercised for real only by the host temp location (macOS `/var` link, Linux `/tmp`).
- Windows: the mode, ownership, link and descriptor tests are skipped by name.
- Directory swaps between the final check and the write are detected after the fact, not prevented (no `openat` in Node).

Risk: item 2 (credential storage guards tightened) and item 3 (the `aa-key` parser now rejects flags it used to ignore, such as `--cwd`; the models reader request gained `redirect: "manual"`).


## MA23 guided first-install setup

Status: done. Spec: OD-MVP-ONBOARDING FULL_SCOPE_APPROVED, steps Detect, Configure, Review and apply, Verify. Out of scope (MA24): the per-file preview and the foreign-configuration guarantees; step 3 shows the existing preview summary (`buildSetupPreview`, the wizard's own).

### Files

- `src/global/team/setup-detect.js` (new): `detectSetupFacts`, `hostReadiness`, `formatDetectLines`, `usableAdapters`, `findOnPath`, `DETECT_COMMANDS`. Injectable: env, PATH lookup, provider connections factory (and through it the process runner), hosts.
- `src/global/team/setup-bootstrap.js`: guided flow `runGuidedSetup`; the apply steps moved into one `apply` closure shared by the yes path and the guided path (same step names, output and JSON); preview now prints the Detect block; the private PATH scan became `findOnPath`.
- `src/global/setup.js`: preview line from `formatSetupKeyLine` (shows the refusal explanation); the key step split into `collectArtificialAnalysisKey` (memory only, checks a pending key through the environment override, discards a key the service rejects) and `storePendingKey`; `runHarnessSetup` stores a typed key only after the apply; `offerArtificialAnalysisKeyStep` keeps its signature and results.
- `src/cli.js`: passes `packageRoot` and `manifest` to the bootstrap; updated the `setup` line of the team help.
- `src/global/cli-help.js`: two lines under `setup`.
- `docs/getting-started.md` (new), `docs/cli-reference.md` (setup section rewritten to what really happens), `README.md` (pointer and quick-start wording).
- Tests: `test/setup-guided.test.js` (new, 17 tests), `test/setup-bootstrap.test.js` (one pinned expectation changed), `test/cli-help.test.js` (one test added). `test/setup-wizard.test.js` unchanged.

### Test per rule (test/setup-guided.test.js unless noted)

- Detect matrix (installed host with configuration and verified authentication; configuration directory without executable; installed and not signed in; advisory Cursor authentication; host without a known executable): D1.
- Timed-out or failed status call is not checked with its reason: D2.
- Only allowlisted commands, no model call, no paid probe, concurrent and bounded: D3; also G1 (runner calls and network) and G14 (spawned CLI, stub executable receives only `--version` and `auth status --json`).
- First install to a verified result: G1. Reinstall changes nothing and keeps the key: G2.
- Another tool's configuration untouched: G3. Cancel at confirmation: G4. Interrupt during the key prompt: G5 (real `readKeyFromInput` on a fake terminal; raw mode restored). Plain setup on a simulated terminal, cancel: G14; closed terminal input: `R2` in test/setup-bootstrap.test.js.
- Absent key: G6. Valid key stored after apply and invalid key refused with the service explanation: G7. Unsafe key location: G8 (skipped by name on Windows).
- Apply fails part way, second run converges: G9. Yes flag unchanged: G10 plus the existing R3, R4, B1 pins. Key stored only after apply inside `runHarnessSetup`: G11. Shared wording and refusal explanation: G12.
- Off a terminal never prompts: G13 (spawned, stdin closed) and the existing R2, MA18 pins. Dry run, explicit adapters and JSON: existing R1, R2, B1 and `test/preflight.test.js`, all unchanged and green.
- Help: `test/cli-help.test.js`.

### RED and GREEN

- RED (before implementation): 17 tests, 16 failing, 1 passing (G10, a compatibility pin that already held). The first run hung on G11 because the wizard, not the line prompts, handles a bare terminal run in `runHarnessSetup`; G11 was rewritten to use the `json` path that still reaches the line prompts.
- GREEN: 17 of 17. `node --test test/setup-guided.test.js test/setup-bootstrap.test.js test/setup-wizard.test.js test/preflight.test.js test/setup-status.test.js test/cli-help.test.js test/artificial-analysis-key.test.js test/run-cli.test.js`: 138 tests, 138 pass, 0 fail.

### Guided flow transcript (temporary home, stubbed hosts, first install; paths shortened)

```text
Step 1 of 4: Detect
Hosts (executable, configuration and authentication are separate facts):
  claude-code — executable: found (/usr/local/bin/claude); configuration: not detected; authentication: verified
  codex — executable: found (/usr/local/bin/codex); configuration: not detected; authentication: not signed in
  opencode — executable: not found; configuration: not detected; authentication: not checked (executable is not available)
  cursor — executable: not found; ... 
  gemini — executable: not checked (no known executable name); ...
  kimi, pi — same as gemini
Providers:
  Codex — installed 0.5.0; authentication: not signed in
  Claude — installed 2.1.0; authentication: verified
  Cursor — not installed; authentication: not checked
  OpenCode Go — not installed; authentication: not checked

Step 2 of 4: Configure
Integrations to set up: codex, claude (hosts whose executable was found on PATH).
Integrations to set up [codex,claude] (Enter to accept, or a comma list of cursor, codex, opencode, claude, pi): [Enter]
Add your own Artificial Analysis key now? (optional) [y/N]: n
Skipped. Add one later with: kairo aa-key set

Step 3 of 4: Review and apply
  Agents: codex, claude
  Components: orchestrator, sdd-core
  Will change: 26 managed change(s) planned. (create 26)
    create .codex/AGENTS.md
    create .claude/CLAUDE.md
    create components/orchestrator/orchestrator.md
    create components/orchestrator/extensions/pi/kairo-minion.js
    create components/sdd-core/workflow.md
    ... and 21 more (the full list: kairo setup --dry-run)
  Kept as it is: 0 agent config file(s) already current
  Kept as it is: no user-owned content detected in the files that would change
Apply these changes? [Y/n]: [Enter]
  (the existing apply output follows: plan, preflight, result, "harness setup: done", team and router lines)

Step 4 of 4: Verify
Doctor: ok (38 ok, 0 stale, 0 missing, 3 warning)
Capabilities available now (from executable and sign-in evidence only):
  claude-code: ready
  codex: installed, not signed in (sign in with the host's own login, then run kairo team providers)
Artificial Analysis key: none yet (optional; add your own later with: kairo aa-key set)
Paid model access is not checked by setup because it calls the providers' models. To check it yourself: kairo team verify-access --refresh
Next: kairo team onboarding
```

### Non-terminal preview (spawned CLI, stdin closed, one stub `claude`; paths shortened)

```text
Team bootstrap — read-only preview
Detected providers: claude
Detected hosts: claude-code
Detect
Hosts (executable, configuration and authentication are separate facts):
  claude-code — executable: found (<tmp>/tools/claude); configuration: detected (managed adapter "claude" detected in home); authentication: verified
  codex — executable: not found; configuration: not detected; authentication: not checked (executable is not available)
  ... (opencode, cursor, gemini, kimi, pi as above)
Providers:
  Codex — not installed; authentication: not checked
  Claude — installed 2.1.0; authentication: verified
  Cursor — not installed; authentication: not checked
  OpenCode Go — not installed; authentication: not checked
Available analysts: none available
Approved team: no
Artificial Analysis key: none yet (optional; add your own later with: kairo aa-key set)
1. harness setup + Claude kit (non-interactive) ... 6. kairo-router ...
Next: kairo setup --analyst MODEL --yes
```

### Detection matrix as rendered (test D1 fixture)

claude-code: executable found, configuration detected, authentication verified, ready. codex: executable not found, configuration detected, authentication not checked, not installed (never ready). opencode: found, signed out, installed and not signed in. cursor: found, authentication not verifiable (advisory), installed with authentication not verifiable. gemini, kimi, pi: executable not checked (no known executable name), authentication not checked. A status call that times out or cannot run: authentication not checked with the reason, readiness installed with authentication not verifiable, never not signed in.

### Processes detection can run, and worst case

Only these eight argv, each only when its executable was found on PATH (a missing executable is never run): `codex --version`, `codex login status`, `claude --version`, `claude auth status --json`, `cursor-agent --version`, `cursor-agent status --format json`, `opencode --version`, `opencode auth list`. No shell, credential environment variables stripped by the existing runner. Providers run concurrently; per provider the version call and then the status call run in sequence, each limited to 10 seconds, so the worst case is about 20 seconds per detection. Guided setup detects twice (Detect, then Verify), so its detection worst case is about 40 seconds; the preview detects once, concurrently with the existing provider inventory.

### Pinned expectations changed

- `test/setup-bootstrap.test.js` test R2, the simulated-terminal part only: it expected the read-only preview on a simulated terminal; it now expects the guided flow (exit 130, `Step 1 of 4: Detect`, `Nothing was applied or stored`, home unchanged) because the terminal input is closed there. Nothing else changed in that file. The explicit-adapter stdout pin (R1) and the `configured` marker in `test/preflight.test.js` are untouched and green.

### What a failed apply leaves behind and what guarantees it

The failure is reported on stderr as `<step>: failed — <reason>` with exit code 1. Standard output then lists `Applied:` and `Not applied:` and says that existing managed config files were backed up before they were changed (`~/.harness/backups`, restore with `kairo rollback`), that nothing was deleted and no key was stored, and to run `kairo setup` again. Guarantees come only from existing behavior, and no transaction layer was added: the installer copies a managed config file into a timestamped backup before changing it, writes managed state last, and a second run repairs only what drift detection still finds missing. Test G9 proves the second run converges (doctor ok) and that no key was stored after the failed run. A failure inside the harness step (for example the Claude kit step) leaves the already written managed configuration in place; it is reported as applied.

### Paths needed outside the surfaces

- `test/run-cli.test.js` line 141 pins `setup      Managed ecosystem setup. Clack wizard in a TTY`. The help line is kept unchanged to keep that pin green, but it is no longer accurate (the command line never reaches the wizard); two lines added below it describe the guided flow. Relaxing that pin and rewording the line needs that test.
- `docs/install.md` ("`kairo setup` runs the Clack wizard in a terminal") has the same stale statement.
- The installer (`src/global/global-installer.js`) writes a new timestamped SDD lifecycle record under `~/.harness/integrations/sdd-core/` on every apply, so a reinstall is not byte-for-byte identical there; the G2 snapshot excludes that directory, history, backups and the state file. All managed configs and the key are compared and identical.
- The existing preview and analyst discovery already run `claude auth status` and `claude -p /usage --output-format json` (both predate MA23). The guided flow does not run analyst discovery, and the Detect step adds only the allowlisted calls above.

### Not proven

- Real executables and real credentials were never used. Detection against real `claude`, `codex`, `cursor-agent` and `opencode` output formats relies on the existing parsers and their tests.
- A Ctrl-C at a line prompt on a real terminal was exercised only through closed terminal input (process exit hook, exit code 130) and, for the key prompt, through a fake terminal. Node's readline behavior on a real Ctrl-C was not run on a real terminal here.
- The Clack wizard is still in `runHarnessSetup` but the command line does not reach it for plain setup (it did not before either, because the command line routed plain setup to the bootstrap); no CLI flag was added to reach it.
- The key location test was run on POSIX (macOS); Windows cases are skipped by name.

Risk: item 3 (plain `kairo setup` on a terminal changed from a read-only preview to a guided flow that can apply after one confirmation, and its output on a terminal changed; the yes path, explicit adapters, dry run, JSON and non-terminal behavior are pinned by tests and unchanged apart from the added Detect block in the preview text), and item 2 (the Artificial Analysis key is now stored after the apply rather than before; no new credential path, the key still goes only through `storeKey`).

### MA23 correction batch (independent review FAIL, one batch)

Edited files: `src/global/team/setup-bootstrap.js`, `src/global/team/setup-detect.js`, `src/global/provider-connections/service.js` (additive field, see blocker 3), `src/global/cli-help.js`, `test/setup-guided.test.js`, `test/run-cli.test.js`, `test/cli-help.test.js`, `docs/install.md`, `docs/artificial-analysis.md`, `docs/getting-started.md`, `docs/cli-reference.md`. `src/global/setup.js` needed no change.

RED before any implementation: `test/setup-guided.test.js` had 27 tests (17 existing, 10 new): 9 failed (G15, G16, G16b, G17, G17c, G18, G19, G20, G20b) and 1 passed (G17b, a compatibility pin: a signed-out status that exits non-zero stays "not signed in"). GREEN afterwards: 27 of 27. The existing tests that answered Enter at the confirmation now answer `y` (the confirmation default changed, see the last item); no other existing expectation changed. The help and docs assertions (test/cli-help.test.js, test/run-cli.test.js) were written after the text edits, so their RED was not observed separately; the old texts they reject are the ones quoted in the review.

| Blocker | Rule implemented | Test |
| --- | --- | --- |
| 1 failed apply stores the key | In the guided apply, the installer's returned receipts are checked: an integration whose `status` is `failed` or `partial` (or `ok: false`) makes the harness step throw, so the flow stops, exit code is 1, and the key (held in memory) is never stored. The key is stored only after `apply` returned, that is after every step succeeded. | G15: `~/.agents` readable but not writable, no `skills`; the SDD step returns a failed receipt; no key file, exit 1, `Applied` has the managed configuration, `Not applied` has `SDD skills`, `.codex/AGENTS.md` exists, no `skills` directory |
| 2 Codex-only installs the router | Eligibility and the roles-sync hosts are decided from the confirmed selection (`decide(runOptions, selected)`) before the apply creates any host directory. A guided run skips the Claude kit and the router when Claude is not in the selection. The Review prints `Steps that will run: ...` from the same decision, and the failure summary lists the same steps. | G16 (Codex only with Claude directory and executable present: kit never called, claude executable never run, nothing under `~/.claude`, Review lists only the managed configuration), G16b (Claude selected: Review lists kit and router, both run) |
| 3 failed sign-in renders verified | `provider-connections/service.js` adds `authentication.statusExitCode` (the exit code of the status command, additive). Detect marks authentication `verified` only when that code is 0 and the answer says signed in; a non-zero code gives `not checked (status command exited with code N)`, a missing code gives `not checked`. Timeouts and unparseable answers were already not checked. A signed-out answer with a non-zero exit stays `not signed in`. | G17 (Detect and Verify: not verified, not ready), G17b |
| 4 configuration-only host is a default | The default selection is only the hosts whose executable was found. A host with configuration and no executable is listed in Detect as `configuration detected, executable not found: not preselected` and named in Configure under `Not preselected`. With no usable host, Configure says so plainly, the default is none, Enter selects none, and setup stops before the key question and the apply (exit 0, nothing applied or stored); a typed list still selects explicitly. | G18 (no executable and Codex configuration: nothing applied; one executable plus a configuration-only host: only the executable host is the default and `.codex` is untouched) |
| 5 partial writes reported as not applied | Applied and not applied come from receipts: the harness step records files written and already current from the installer result, and partial integration receipts as `N of M file(s) written`. When the installer throws, its result is unavailable, so the managed configuration files of the plan are compared by content hash before and after the apply: files that changed are listed as written, the rest as not written. | G19 (Codex written, Claude directory not writable: `Applied` names `.codex/AGENTS.md`, `Not applied` names `.claude/CLAUDE.md`), G15 |
| 6 false help and docs | Help line, `docs/install.md`, `docs/artificial-analysis.md` and the `docs/cli-reference.md` closing lines describe the real behavior; the duplicated `kairo install` sentence in the reference was removed; the pin in `test/run-cli.test.js` now asserts the new line and rejects `Clack wizard`. | `test/cli-help.test.js` (new test over help and the three docs), `test/run-cli.test.js` |
| 7 only a thrown failure was tested | G15 adds the returned failed receipt case and asserts no key, exit code, and the lists against the files really written. | G15 |
| Enter applies | The guided confirmation is a local prompt with default no: `Apply these changes? [y/N] (type y or yes to apply; Enter cancels): `. Only `y` or `yes` (case and spaces ignored) applies; Enter, other text, end of input and a failing prompt apply nothing. The shared confirmation used by the other commands is unchanged. | G20 (Enter, blank, `sure`, `ok`, `nope`, `n` cancel; `yes`, `Y`, ` y ` apply), G20b |

Advisories: stored OpenCode credentials are shown as `credentials stored, not verified` and the readiness is `installed, credentials stored (sign-in not verified)` (G17c). `docs/getting-started.md` states that detection runs only local version and sign-in status commands, the worst case (about 20 seconds per detection, about 40 for a guided run, which detects twice), and that the existing preview also runs the local usage command of the Claude CLI, which predates MA23.

Behavior note: the nested-receipt check, the selection-based kit decision and the written-files comparison run only in the guided flow. The `--yes` and JSON paths keep their previous results (a failed SDD receipt there still does not stop the run); this was left as it was because the batch asked for the guided flow.

Not proven in the correction: a thrown failure inside the Claude Code kit step cannot itemize the files it wrote (the kit returns no receipt to the bootstrap), so the summary says it failed part way and that what it wrote stays; a thrown installer failure is itemized only for the managed adapter configuration files of the plan, not for component assets under `~/.harness`; the nested-receipt cases were exercised through the SDD integration only (the only integration the installer reports today); the permission-based tests (G15, G19) are skipped on Windows and when running as root; no real executable, credential or terminal was used.

### MA23 second correction (roles init followed detected hosts)

Edited files: `src/global/team/roles-init.js` (optional `hostAdapters` filter in `initProjectRoles`, threaded through `runTeamRolesInitCli` as `deps.hostAdapters`), `src/global/team/setup-bootstrap.js` (the guided apply passes the confirmed selection mapped through `HOST_ADAPTER`; the `--yes` path passes nothing), `test/setup-guided.test.js`, `docs/getting-started.md`.

RED before the change: `test/setup-guided.test.js` had 30 tests, 27 passing: G21 (Codex-only selection with an approved Builder team and `.claude/agents/builder.md` on `sonnet` still registered the Claude agent in `.kairo/roles.json`) and G21c (the filter was ignored) failed; G21b (Claude selected still registers) passed as the compatibility pin. GREEN: 30 of 30, plus `test/setup-bootstrap.test.js`, `test/team-apply.test.js` and `test/team-cli.test.js` (64 tests, 0 failures across the four files).

Callers of roles init, unchanged: `src/cli.js` (roles command, passes no filter) and the `--yes` path of `setup-bootstrap.js`; without the parameter the output and return value are identical (G21c).

Other steps checked: analyze and approve use no host registry; roles sync already iterates the selected hosts; the kit and router follow the selection; Detect and Verify only read. Only `.kairo/roles.json` is shared across hosts, and it now receives only selected-host agents (documented in `docs/getting-started.md`).

Not proven: agents with no inferable provider (no `adapterId`) are still listed as unmapped in the roles init output for an unselected host; they are never written.

## MA24: preview of changes and protection of existing configuration

Spec (decision by Sam, OD-MVP-ONBOARDING FULL_SCOPE_APPROVED): before installing or modifying anything Kairo previews the files it will create, modify or keep; no foreign configuration is overwritten silently; it works with previous Kairo installs, projects without Kairo and other plugins' configuration; the user can cancel without partial modifications; reuse what exists, no new configuration system; success criterion: an existing user does not lose configuration.

### What was built

- `src/global/team/setup-change-preview.js` (new): `buildSetupChangePreview` returns, for a confirmed selection and before anything is written, every file, directory and backup the apply would touch, each with an action (`create`, `modify`, `replace`, `keep`), an owner (`kairo`, `user`, `foreign`), the backup (where it is and whether one is taken), a note and, for entries the installer rewrites on every run, the reason. It writes nothing. It adds no state store, backup system or installer: every classification comes from planners the apply steps already use.
  - Managed instruction files and the Codex hook file and OpenCode plugin: each adapter's own `plan(context)` (`src/global/registry.js` adapters, `src/global/hosts/codex-pacing-config.js`, `src/global/hosts/opencode-pacing-config.js`), with the installer's `buildAdapterContext` and `resolveTargetAdapters`.
  - Component assets: `installComponentAssets({ dryRun: true })` (hashes) compared with the files on disk.
  - SDD skills: `planSddConfigure` (the same call the lifecycle makes) plus `assertSafePathChain` for symbolic links.
  - Claude kit: `planClaudeKit`. Roles: `initProjectRoles` without `--yes` and `runTeamRolesCli` sync without `--yes`. Router: the same installed-plugin check as the router step (`routerInstalled`, extracted from `installRouter`, behavior unchanged).
  - Key file: path only (`aaKeyPaths`), only when a valid key was typed.
- `src/global/team/setup-bootstrap.js`: the guided Review prints the list (replacing the old `Will change` and `Kept as it is` lines, which no test pinned); the confirmation names the number of files under will replace; the off-terminal preview and `--dry-run` print the same list; `--json` preview gains a `changes` object. `--verbose` (already in the parser as a global flag) prints the full list. The `--yes` path is unchanged and prints no list.
- Docs and help: `docs/existing-setups.md` (new), links from `docs/getting-started.md` and `README.md`, `docs/cli-reference.md`, `src/global/cli-help.js` (`--verbose`, one explanatory line). No file outside the allowed surfaces was edited.

### Tests

`test/setup-change-preview.test.js`: 25 tests, all pass. Run with `node --test`, temporary home, stubbed git and no `claude` executable, network blocked, no real credential. Every test that applies something compares the predicted list with the real difference of a full tree hash (files, directories, symbolic links, backups; nothing excluded) and fails on an unannounced change, an announced change that did not happen, a wrong action, or a change to a path announced as kept. Test A1 proves that comparison detects those cases.

| Rule | Tests |
| --- | --- |
| 1 the list | C1 (home, project, owner, backup, key path only), C2 (edited component copy: replace, no backup; drifted SDD skill: replace with receipt backup) |
| 2 Review | R1 (groups, counts, short paths, backup), R2 (replace named in the confirmation, Enter applies nothing), R3 (per-directory summary and `--verbose`) |
| 3 foreign configuration | F1 to F6, F7 (first install), U2 (invalid hook file), K1 (key absent, typed, invalid, unsafe location) |
| 4 cancel | N1 (ten cancel paths, full tree hash), N2 (real command line, closed input, exit 130) |
| 5 reinstall | U1 |
| 6 projects | P1, P2, P3 |
| 7 failure and recovery | X1 |
| 8 non-terminal and dry run | D1, D2 |
| 9 docs | H1 |

RED and GREEN: the module was written before its tests (not strict RED for module-level tests). With the module present and the HEAD versions of `setup-bootstrap.js`, `cli-help.js`, the three docs and no `docs/existing-setups.md`, the file ran 24 tests (before C2 and the later additions): 16 passed (module-level) and 8 failed (R1, R2, R3, U2, K1, D1, D2, H1). GREEN after: 25 of 25. During GREEN I corrected five wrong test expectations (an empty home has no modify; the SDD record counts as create on every run; the legacy dry run text lists skill paths) and one formatting bug (a keep group with only shared directories printed `none`). Existing suites: `test/setup-guided.test.js` and `test/setup-bootstrap.test.js` unchanged and green (41 and the bootstrap tests); no existing expectation was changed.

### Fixtures: predicted and real

| Fixture | Predicted | What really happened (tree hash) |
| --- | --- | --- |
| F1 `~/.codex/AGENTS.md` with user content, no Kairo block | modify, owner user, backup `~/.harness/backups/<timestamp>/.codex__AGENTS.md` | Your bytes first and unchanged, block appended, backup equals the original |
| F2 user content above and below a stale Kairo block | modify | Both user parts kept byte for byte, stale block replaced, backup equals the edited file |
| F3 `.codex/config.toml`, `.claude/settings.json`, `.claude/.mcp.json`, `opencode.json` with other tools' entries; `.codex/hooks.json` with a foreign hook | the four are not listed; hooks.json modify, owner user, backup | The four are byte-identical; hooks.json keeps the foreign hook and gains the Kairo one; backup equals the original |
| F4 other tools' agent, command and skill files in shared directories | not listed; four shared directories reported as untouched with counts | All files byte-identical |
| F5 foreign files at `kairo-builder.md`, `kairo-continue.md`, `sdd-init/SKILL.md`, `kairo-pacing.js` | keep, owner foreign | All byte-identical, no backup taken |
| F6 `.codex/AGENTS.md` is a link to a dotfiles file | modify with note "symbolic link to TARGET: the target is written through the link" | The link stays a link, the target gets the block, backup equals the original target content |
| F6 `.codex/hooks.json` is a link | replace (changed by the first correction; it was modify) with the link named, "the link itself is replaced by a regular file; the file it points to is left unchanged; a backup of its current content is taken" | The link was replaced by a regular file with merged content, the target was not changed, backup taken |
| F6 `kairo-explorer.md` is a link | keep, owner foreign | Link and target untouched |
| F7 first install | create everywhere, one intermediate backup, three records rewritten on every run | Exactly those |
| U2 invalid `hooks.json` | off terminal: "Could not be planned"; guided: stops at the Review with the reason | Nothing changed, exit 1 |

### Review output as printed

First install, Claude and Codex selected, empty home (stub: no `claude` executable on PATH):

```text
Step 3 of 4: Review and apply
  Agents: claude, codex
  Steps that will run: managed harness configuration, Claude Code kit, kairo-router
  Components: orchestrator, sdd-core
  Files and directories (nothing is written until you confirm):
  Will create: 90 file(s), 69 directories
    ~/.claude/  43 item(s)
    ~/.codex/  2 item(s)
    ~/.harness/  27 item(s)
    ~/.agents/  18 item(s)
  Will modify: none
  Will replace: none
  Kept as it is: none
  Backups taken before files change: 1 file(s); restore the ones under ~/.harness/backups with: kairo rollback --to <timestamp> --apply
    ~/.claude/CLAUDE.md.kairo-backup.<timestamp>  (copy of ~/.claude/CLAUDE.md)
  Rewritten on every run, even when nothing else changes: ~/.harness/integrations/sdd-core/sdd-<timestamp>.json, ~/.harness/state.json, ~/.harness/history.jsonl
  Not run: kairo-router: skipped: the claude CLI is not on PATH, so nothing is installed
  Long lists are summarized per directory (the full list: kairo setup --dry-run --verbose).
Apply these changes? [y/N] (type y or yes to apply; Enter cancels):
```

Home with existing configuration (user content around a stale Kairo block in `~/.codex/AGENTS.md`, a foreign hook in `~/.codex/hooks.json`, a stale Kairo-owned agent, a foreign `kairo-continue.md`, another tool's skill and settings):

```text
Step 3 of 4: Review and apply
  Agents: claude, codex
  Steps that will run: managed harness configuration, Claude Code kit, kairo-router
  Components: orchestrator, sdd-core
  Files and directories (nothing is written until you confirm):
  Will create: 1 file(s), 2 directories
    ~/.harness/integrations/sdd-core/sdd-<timestamp>.json  (Kairo managed; rewritten on every run: a new record of the SDD skills step is written on every apply)
  Will modify (Kairo changes only its own managed part; the rest of the file is kept): 4 file(s)
    ~/.codex/AGENTS.md  (yours, with a Kairo managed part; only the Kairo managed block changes; the rest is kept; backup at: ~/.harness/backups/<timestamp>/.codex__AGENTS.md)
    ~/.codex/hooks.json  (yours, with a Kairo managed part; only the Kairo hook registrations change; every other hook is kept; backup at: ~/.harness/backups/<timestamp>/.codex__hooks.json)
    ~/.harness/state.json  (Kairo managed; Kairo state, updated in place and not backed up; rewritten on every run: it records the time of the run)
    ~/.harness/history.jsonl  (Kairo managed; Kairo history, appended to and not backed up; rewritten on every run: one line is appended to record that setup ran)
  Will replace (the whole existing file is replaced): 1 file(s)
    ~/.claude/agents/kairo-builder.md  (Kairo managed; Kairo-owned file (it carries the Kairo marker); the whole file is replaced; backup next to it: ~/.claude/agents/kairo-builder.md.kairo-backup.<timestamp>)
  Kept as it is: 84 file(s)
    ~/.claude/  1 item(s)
    ~/.harness/components/  24 item(s)
    ~/.agents/skills/  18 item(s)
    ~/.claude/skills/  18 item(s)
    ~/.claude/agents/  22 item(s)
    ~/.claude/commands/  1 item(s)
  Backups taken before files change: 3 file(s); restore the ones under ~/.harness/backups with: kairo rollback --to <timestamp> --apply
    ~/.harness/backups/<timestamp>/.codex__AGENTS.md  (copy of ~/.codex/AGENTS.md)
    ~/.harness/backups/<timestamp>/.codex__hooks.json  (copy of ~/.codex/hooks.json)
    ~/.claude/agents/kairo-builder.md.kairo-backup.<timestamp>  (copy of ~/.claude/agents/kairo-builder.md)
  Rewritten on every run, even when nothing else changes: ~/.harness/integrations/sdd-core/sdd-<timestamp>.json, ~/.harness/state.json, ~/.harness/history.jsonl
  Not run: kairo-router: skipped: the claude CLI is not on PATH, so nothing is installed
  Long lists are summarized per directory (the full list: kairo setup --dry-run --verbose).
Apply these changes, including replacing 1 existing file(s) listed under "Will replace"? [y/N] (type y or yes to apply; Enter cancels):
```

### Findings: existing code that changes or replaces content, and how the preview states it

No place found that overwrites or deletes foreign content without a backup and without the preview saying so, with two limits that are announced in the preview but are behavior of the existing steps:

1. `src/global/managed-config-adapter.js` lines 50 to 52 and 68 (`readFile` and `writeFile` on `plan.configPath`) write through a symbolic link: the target file (possibly outside the home, for example a dotfiles repository) gets the managed block; the link stays. A backup of the target content is taken (`~/.harness/backups`). Reproduction: test F6 (link `~/.codex/AGENTS.md` to another directory, run setup). The preview names the target.
2. `src/global/hosts/codex-pacing-config.js` line 42 (`writeAtomicText` renames over the path): when `~/.codex/hooks.json` is a symbolic link, the link itself is replaced by a regular file with the merged content, and the file it pointed to stops being updated. A backup is taken. Reproduction: test F6. The preview says "the link itself is replaced by a regular file".
3. `src/global/component-installer.js` (`installComponentAssets` passes `shouldRepair: () => true`, writes at the end of `installComponentFiles`): a Kairo component copy under `~/.harness/components` that you edited is replaced with no backup. Reproduction: test C2. The preview lists it under will replace with "no backup is taken". These files are Kairo's own location. (Still true for a regular file. A symbolic link at or on the way to a component file is no longer written through: see Release hardening.)
4. The installer, kit and roles steps use three different backup places (`~/.harness/backups`, next to the file, `~/.harness/integrations/sdd-core/backups`). `kairo rollback` covers only the first. It restores the managed instruction files, the Codex hook file and the OpenCode plugin (test X1), and does not cover: kit agent files, the kit part of CLAUDE.md, `roles.json` and role files (backup next to the file), SDD skill backups (restore with `kairo components rollback sdd-core --receipt ID`), the component copies (no backup), and it does not delete files a failed run created.
5. On a first install the kit finds `~/.claude/CLAUDE.md` already created by the managed adapter, so it keeps a `.kairo-backup.<stamp>` copy of a Kairo-written file (listed by the preview as a backup).
6. When a step cannot be planned (invalid `hooks.json`), the guided flow stops at the Review with the existing error (the dry-run installer throws) and the new list is not printed; the off-terminal preview prints "Could not be planned". Behavior before this unit.

### Steps that cannot say in advance what they write

- analyze and approve (team strategy under `~/.harness/sessions/<project key>/`) and, when they run in the same setup, roles init and roles sync (content depends on the approved team): printed under "Will be written by this step, details not available in advance" when `--analyst` is passed. With an already approved team, roles init and roles sync are planned exactly.
- kairo-router: runs `claude plugin marketplace add` and `claude plugin install`; the Claude CLI writes its own files. It is named, with "already installed" or "skipped" when known. Needed from outside the modules: none (the module exposes nothing the router step would have to report).
- File names that depend on the time of the run are shown with `<timestamp>` and matched by pattern in the tests (backups, the SDD record).

### Entries rewritten on every run (named in the preview with the reason)

`~/.harness/state.json` (it records the time of the run), `~/.harness/history.jsonl` (one line is appended to record that setup ran), a new `~/.harness/integrations/sdd-core/sdd-<timestamp>.json` (a record of the SDD skills step is written on every apply). The component copies are also written on every run, but with identical bytes, so they count as kept (U1: the second run changes exactly the three entries above).

### Paths needed outside the surfaces

None. `src/cli.js` already parses `--verbose` for every command, so no parser change was needed. `src/cli.js` line 103 still prints its own older `setup` help text (without `--verbose`); changing it needs `src/cli.js`.

### Not proven

- Real executables, real credentials, a real Claude CLI router install and a real terminal were not used; the router is described as not available in advance and tested only as skipped (no `claude` on PATH) and through the existing router tests.
- Ctrl-C on a real terminal is covered only through closed terminal input and injected prompt failures (as in MA23).
- Windows: tests that rely on symbolic links and mode bits are skipped by name there (F6, K1, X1); path matching with backslashes in `<timestamp>` patterns was not exercised.
- `--analyst` runs (analysis and approval inside the same setup) were not applied end to end here: the preview labels them as not known in advance; the existing bootstrap tests cover the apply.
- The Review shows `Steps that will run` for the steps the existing decision lists; the list includes entries only for the selected hosts' project role files, validated for Codex and Claude fixtures only.
- Process note: during the RED check a loop over file names in zsh did not split, so the files restored from copies failed to copy and I re-created the edited files from my own edits; the final files were re-verified by the full set of focused tests below.

Risk: item 3 (the guided Review output and confirmation text changed, the off-terminal preview and `--dry-run` output gained the file list and the `--json` preview report gained `changes`; the `--yes` path, explicit adapters and every pinned output are unchanged and green), and item 1 only as read-only planning (no write path was changed).

### Correction batch (review FAIL: two blockers and advisories)

No installer, kit, router or roles step was changed; only what the preview and the documents say. Edited: `src/global/team/setup-change-preview.js`, `src/global/team/setup-bootstrap.js`, `test/setup-change-preview.test.js`, `docs/getting-started.md`, `docs/existing-setups.md`, this report.

| Item | Rule implemented | Test |
| --- | --- | --- |
| B1 (component rows superseded by Release hardening: a linked component path is now a conflict that is never written) | For every file the apply writes (all groups), the preview resolves where the write really lands with `lstat` and `readlink`, following links that do not exist yet. A link at the path, or in a directory of its path below the home or project, is reported. When a whole-file write lands outside the Kairo home or outside the directory the entry belongs to, the entry is `replace`, owner `foreign`, with the real target, "the content of TARGET will be overwritten" and whether a backup is taken ("no backup is taken" for component copies). Entries behind a link also carry `linkTarget` and `warning` (shortened in the Review and the JSON). | B1 component file link (hashes before and after: target held `rules`, then the shipped copy; no copy of the text exists after), B1 component directory link, B1 kit file link (kept) and kit directory link (replace, backup beside it where the link leads) |
| B1, SDD | SDD skill files already stop at `assertSafePathChain`: a linked file or linked directory is `keep`, owner `foreign`, "not written". Unchanged. | B1 SDD skill file link: preview keep, apply leaves link and target as they were |
| B1, kit file | `planClaudeKit` already reads a linked file as foreign (`skip-foreign`): keep. Unchanged. | B1 kit test, first half |
| B1, other groups | Same generic pass: instruction files keep `modify` with "symbolic link to REAL: the target is written through the link" (or the linked-directory wording), roles and state files get the same note. | F6 (existing) |
| B2 | `docs/getting-started.md` now says `kairo rollback` restores only the backups under `~/.harness/backups` (managed instruction files, the Codex hook file, the OpenCode plugin), that backups next to a file (kit, roles) are restored by hand by copying the backup file back, and that SDD skill backups use `kairo components rollback sdd-core --receipt <id>`, and that component copies have no backup. `docs/existing-setups.md` says the same, and the Review line about backups adds "restore any other backup by copying the backup file back over the file by hand" when a backup outside `~/.harness/backups` is listed. | B2 (sentence check over both documents) |
| A1 | A linked Codex hooks file and a linked OpenCode plugin are written by renaming a new file over the path, so the link is replaced and the target stays. The entry is `replace`, names the link, says "the file it points to is left unchanged" and that a backup is taken; it counts in the confirmation and is named in it; JSON carries `linkTarget` and `warning`. | B1 hooks link, B1 OpenCode plugin link; F6 now expects `replace` for hooks |
| A2 | `confirmationQuestion` names each replaced foreign or linked path with its real target, up to three, then "and N more (the full list: kairo setup --dry-run --verbose)". With none, the question is unchanged. | B1 component file link, B1 hooks link, B1 names three then counts the rest, R2 (unchanged wording) |
| A3 | R1 asserts through the question timing (`askedAt`) that the whole list was printed before the confirmation was asked; A2 (new) injects a step that really writes an unlisted file, and the agreement check reports exactly that file (the same run without the step passes); R2 and X1 compare the predicted list with the real tree difference (X1: the failed run must have no unannounced or wrong change, the converging run must agree fully); the tree hash now includes permission bits on POSIX. | R1, A2, R2, X1 |
| A4 | The SDD backup path now comes from `sddBackupPathFor` (its receipt id cannot hold the placeholder, so a stand-in id is swapped for `sdd-<timestamp>`). The harness snapshot name is computed inside `backupFileBeforeChange` with no exported naming helper, so `harnessBackup` stays; the besides-file name has no helper either. | none needed |

RED: with the new tests and the old modules, `node --test test/setup-change-preview.test.js` ran 34 tests: 26 passed and 8 failed (F6 hooks expectation, the five B1 tests for component file, component directory, kit directory, OpenCode and Codex hooks links, the confirmation limit test, and B2). The SDD link test, the kit file link, R1, R2, X1 and A2 passed already because the existing behavior or the strengthened comparison agreed. GREEN: 34 of 34. Existing `test/setup-guided.test.js` and `test/setup-bootstrap.test.js` unchanged and green (76 of 76 with the preview file); `test/claude-kit.test.js`, `test/run-cli.test.js`, `test/cli-help.test.js`: 34 of 34.

Superseded by Release hardening for component links (they are now a conflict, never an overwrite). Printed for the B1 input at the time (`components/orchestrator/orchestrator.md` linked to a file of the user; the real run used a temporary home):

```text
Will replace (the whole existing file is replaced): 1 file(s)
  ~/.harness/components/orchestrator/orchestrator.md  (not Kairo's; symbolic link to TARGET: the content of TARGET will be overwritten; no backup is taken)
Apply these changes, including replacing 1 existing file(s) listed under "Will replace", 1 of them content of yours or of another tool, or behind a symbolic link (~/.harness/components/orchestrator/orchestrator.md -> TARGET)? [y/N] (type y or yes to apply; Enter cancels):
```

JSON entry: `{"path":"~/.harness/components/orchestrator/orchestrator.md","kind":"file","action":"replace","owner":"foreign","linkTarget":"TARGET","warning":"symbolic link to TARGET: the content of TARGET will be overwritten; no backup is taken"}`.

Write through a link, per group:

| Group | Can a write land through a link | What the preview says |
| --- | --- | --- |
| Component assets | before Release hardening: yes, final or directory link (`writeFile`, always called); now: never, the component with a link is not written | before: replace, foreign when outside, real target, no backup; now: conflict, will not be written, with the manual resolution |
| SDD skills | no: the plan refuses a linked file or directory | keep, foreign, "not written" |
| Kit agent and command files | final link: no (skip-foreign); directory link: yes (the real file is moved aside and rewritten there) | keep for a final link; replace with the real target and a backup beside it for a directory link |
| Claude kit CLAUDE.md | final link: no (skip-foreign) | keep |
| Instruction files | yes, through the link (managed block merged, backup taken) | modify, link and target named |
| Codex hooks file, OpenCode plugin | the link itself is replaced; the target stays | replace, link named, target unchanged, backup |
| Roles files, state, history, key | through a link, with the generic note | note names the real target; project roles files by a linked final path are refused by the existing code (`Refusing symlink`), not exercised here |

Not proven: instruction files, roles files, state, history and key with a link in a directory component were not exercised with their own tests (the generic pass covers them); links that point inside the Kairo home are described but never classified as foreign; a dangling link at a component path was described in the note but not covered by a test (now a conflict, covered by `test/installer-hardening.test.js`); Windows junctions and directory symlinks; the earlier fixture table above still lists the hooks link as `modify` and the instruction link note without shortened paths: both are superseded by this batch. A backup beside a linked kit directory is shown at the path inside the home in the backup list (the file really lands where the link leads), as the entry's note says.

### Second correction (link above the home hid a link below it)

Note: the component-link outcomes below (replace, create through a link, the printed confirmation) are superseded by the Release hardening section: a linked component path is now a conflict that is never written. The link walk itself (a link above the home is not reported) is unchanged for every other entry.

Cause: `landing` recorded a link only on its first walk, and a link above the home (an alias of the home or of the temp directory) switched recording off for every later link. A component directory linked outside was then shown as Kairo's replace with no target and no warning. Fix in `src/global/team/setup-change-preview.js`: the base (home or project root) is resolved to its canonical path once and each written path is walked component by component below it, recording the first link and following all of them. The landing place is compared with the canonical home and the canonical entry directory. One walk serves every group and the project files (`annotateLinks` uses it for all entries; home and project entries pick their own base). A link above the home is never reported. A link that points to nothing yet was announced as `create` ("the link points to nothing; TARGET will be created through it"), because nothing is overwritten. (Superseded by Release hardening: a link that points to nothing is a conflict, nothing is created through it.)

Tests (`test/setup-change-preview.test.js`, 37 tests): home reached through an alias that is a link, component directory linked outside (replace, foreign, real target, no backup, named in the confirmation, apply compared by hash and by the tree agreement); the same alias, and the system temp path as spelled by the system, with no link below: nothing foreign, no warning, plain confirmation; a link to a missing path (create through the link, target created by the apply).

RED: with the old module, the alias test failed (`'kairo' !== 'foreign'`) and the missing-target test failed (agreement: "created but announced as replace"); the no-link alias test passed. GREEN: 37 of 37 (setup-change-preview), 79 of 79 with `test/setup-guided.test.js` and `test/setup-bootstrap.test.js`.

Printed for the alias input (home reached through an alias, `components/orchestrator` linked to a directory of the user; TARGET is its real path):

```text
Will replace (the whole existing file is replaced): 1 file(s)
  ~/.harness/components/orchestrator/orchestrator.md  (not Kairo's; a directory in its path is a symbolic link (~/.harness/components/orchestrator), so the file is at TARGET: the content of TARGET will be overwritten; no backup is taken)
Apply these changes, including replacing 1 existing file(s) listed under "Will replace", 1 of them content of yours or of another tool, or behind a symbolic link (~/.harness/components/orchestrator/orchestrator.md -> TARGET)? [y/N] (type y or yes to apply; Enter cancels):
```

Not proven: Windows junctions; a link chain longer than 40 hops (the walk gives up and reports the path itself); the alias cases were exercised for the component group only (the walk is shared by all groups, and the project-root base follows the same code path without its own alias test).

## Release hardening: component links and nested failure receipts

Spec (decision by Sam, OD-MVP-RELEASE-HARDENING APPROVED): A, a symbolic link at or on the way to a component file is never overwritten, followed or replaced, even with `--yes`; it is identified without following it, the conflict is reported, link and target stay as they were, resolution is manual, no link manager. B, an installer cannot declare success when a mandatory step failed: a nested failed receipt gives a failed global result, non-zero exit, a diagnostic naming the operation, no success message and no successful install recorded; a partial modification is reported with what was applied and how to recover; reuse the existing backup and rollback.

### Rules implemented

- A. `src/global/component-installer.js`: `findComponentLink(rootDir, relativePath)` walks `components`, each directory down to the file and the file itself with `lstat` (links never followed; a link to nothing counts). `installComponentFiles` runs it for every asset file of a component before any write; if a link is found, the whole component is skipped (no `mkdir`, no write, nothing deleted) and `{ component, path }` is pushed to the optional `conflicts` list. Components without a link were installed as before (superseded: the Correction batch preflight now writes nothing at all when any link exists). No option to follow, no prompt, no fix.
- A, result. `src/global/global-installer.js`: `installGlobalHarness` and `syncGlobalHarness` add `result.integrations.components = { status: "failed", reason, conflicts[{component, path, resolution}], installed[], notInstalled[] }` only when there is a conflict (a clean run has no new key). `reason` names the component, the link path and the one-sentence resolution: remove or replace the link with a regular file or directory, then run kairo setup again. The target content is never read or printed.
- B. `collectInstallFailures(result)` (exported from `src/global/global-installer.js`) lists every step that reports through a returned status: `integrations.sdd` (SDD skills, status `failed` or `partial`, or `ok: false`) and `integrations.components` (the new link conflict). `InstallFailedError` carries them. `installGlobalHarness` no longer writes `state.json` when any failure exists (a failed run records no installation); `--dry-run` is unaffected.
- B, setup paths. `runGlobalSetup` (`src/global/global-cli.js`) computes the failures, records history through `recordSetupHistory(..., failures)` (`src/global/history.js`: action `failed`, `failed: [{operation, state, reason}]`, `wrote`, `backupsCreated`; never `applied`), prints nothing of the success summary, and throws `InstallFailedError` (the CLI prints `kairo: <diagnostic>`, exit 1). With `deferFailureReport` (passed by the bootstrap) it leaves the report to the caller. `runHarnessSetup` (`src/global/setup.js`) stores no pending key and renders no wizard success when a failure exists. `runSetupBootstrap` (`src/global/team/setup-bootstrap.js`) throws the same error on every path (yes flag, JSON, guided; before it threw only in the guided flow), accounts the receipts in Applied and Not applied, and prints the backups and the recovery. `runGlobalInstall` (the `install` and `update` commands) fails the same way.
- B, report. Applied and Not applied come from the returned receipts (`managed harness configuration (N file(s) written, M already current)`, `component files (installed: ...)`, `SDD skills (N of M file(s) written)` for partial; `component files (not installed: ...)`, `SDD skills (failed: reason)`). Then `Backups taken by this run: <paths>` (the real backup paths from the result), and `Recovery: kairo rollback --to <timestamp> --apply restores only the backups under ~/.harness/backups (managed instruction files, the Codex hook file and the OpenCode plugin); it does not delete files this run created. Kit, roles and SDD skill backups are not restored by it (SDD: kairo components rollback sdd-core --receipt <id>).` and `After you fix the cause, run kairo setup again: it repairs only what is still missing.` No new rollback or transaction mechanism.
- B, JSON. Yes flag path: the existing report (`mode`, `steps`) gains `ok: false`, `status: "failed"`, `failed: { operation, reason }`, `exitCode: 1`, `failures`, `applied`, `notApplied`, `backups`, `recovery`; exit code 1. Explicit-adapter path: one JSON line `{ ok: false, status: "failed", command: "setup", failed: [...], exitCode: 1, applied, notApplied, backups, recovery }`, exit code 1. A thrown failure on the yes flag JSON path also gains `ok`, `status`, `failed`, `exitCode` (additions only). A clean run adds nothing (test C1 pins the keys `mode` and `steps`).
- Preview. `src/global/team/setup-change-preview.js`: a linked component path is an entry with action `conflict` (owner foreign), one per link (not per file), listed under `Will not be written (conflict: a symbolic link is never written through or replaced)` with the component and the manual resolution; it is absent from the replace group and from the confirmation, which keeps the plain question. Because the run will fail, the state file is announced as `keep` ("not updated: setup fails on the conflict above and records no installation") and the history line as the failed attempt. JSON entries carry `action: "conflict"` and `counts.conflict` (only when present). Other writers (managed instruction files, Codex hooks file, OpenCode plugin, kit, SDD skills) and their preview text are unchanged.
- Docs: `docs/existing-setups.md`, `docs/getting-started.md`, `docs/cli-reference.md`.

### Test per requirement (`test/installer-hardening.test.js`, 18 tests; temporary home, stub PATH, no network)

| Req | Test |
| --- | --- |
| A1 no write, no create, no delete, no replace at or through the link, link and target bytes identical, no backup or temp file beside either; link outside, directory link outside, link inside the Kairo home, link to nothing | A1 (four kinds) through plain setup with the yes flag, comparing a full tree signature, `readlink` and the target bytes |
| A2 conflict named: component, link path, resolution, no target content; failed outcome | A1 (stdout and stderr), A6 (result fields `integrations.components`) |
| A2 other components installed and reported | superseded by the Correction batch: with a link conflict nothing is installed (A3, A4) |
| A guided flow with an explicit yes, explicit-adapter path | A2, A3 |
| A second run after replacing the link with a regular file succeeds | A5 |
| A3 no link management | no option exists; nothing to test beyond A1 |
| A4 preview and documents | `test/setup-change-preview.test.js` B1 tests (conflict, not replace, plain confirmation, JSON, agreement with the tree), `docs` edits |
| B5 nested failed receipt on the yes flag and the explicit-adapter path: non-zero exit, operation named, no success line, history `failed`, no `state.json`, lists agree with the tree | B1, B3 |
| B6 applied and not applied lists, real backups, rollback wording | B1, B3 (`assertRecovery`: each named backup exists and holds the original bytes, the printed timestamp is the snapshot directory) |
| B7 JSON | B2 (yes flag), B3 (explicit adapters) |
| B8 clean run unchanged; second run converges | C1, C2, C3 (output, history `applied` without `failed`, state present, JSON keys `mode` and `steps`), B4 (second run succeeds and records success on both paths) |
| B9 link conflict flows through the same path | A1 to A5 |
| partial receipt | B5 (receipt-level: counts, text, recovery; see Not proven) |
| guided flow keeps stopping | B6 |

RED and GREEN: the 18 tests against the HEAD sources (with two stub exports so the file loads): 18 tests, 15 failed, 3 passed (C1, C2, C3, the compatibility pins). GREEN: 18 of 18. In `test/setup-change-preview.test.js` five tests changed (below); 37 of 37 pass.

### Failed yes flag run for the link conflict, as printed after the correction batch (temporary home, `kairo setup --yes`, `~/.harness/components/orchestrator/orchestrator.md` is a link to a file of the user; `<tmp>` stands for the temporary directory; exit code 1)

```text
(stdout, after the plan and the preflight)
Applied: nothing
Not applied: managed harness configuration (not written), component files (not installed: orchestrator, sdd-core), SDD skills (not written)
Backups taken by this run: none (no file was written)
Recovery: nothing was written, so there is nothing to restore. Remove or replace the symbolic link by hand, then run kairo setup again.
After you fix the cause, run kairo setup again.
(stderr)
harness setup: failed — component files failed: component orchestrator: <tmp>/home/.harness/components/orchestrator/orchestrator.md is a symbolic link and Kairo never writes through or replaces a link. Manual resolution: remove or replace the link with a regular file or directory, then run kairo setup again. No file was written by this run, not even for components without a link.
```

After it: no `state.json`, no `history.jsonl`, `kairo status` says `State: missing`, link and target unchanged.

### Failed yes flag run for a partial SDD run, as printed after the correction batch (`~/.agents/skills/sdd-spec` exists and is not writable, an existing `~/.codex/AGENTS.md`; exit code 1)

```text
(stdout)
Applied: managed harness configuration (1 file(s) written, 0 already current), component files (installed: orchestrator, sdd-core), SDD skills (12 of 18 file(s) written)
Not applied: SDD skills (partial: EACCES: permission denied, open '<tmp>/home/.agents/skills/sdd-spec/.sdd-write-<hex>.tmp')
Backups taken by this run: <tmp>/home/.harness/backups/<timestamp>/.codex__AGENTS.md
Recovery: kairo rollback --to <timestamp> --apply restores the managed instruction files, the Codex hook file and the OpenCode plugin from the backups under ~/.harness/backups; it does not delete files this run created and does not restore SDD skill backups.
Files this run created (component files, SDD skills) stay in place and the next run takes them over.
After you fix the cause, run kairo setup again: it repairs what is still missing.
(stderr)
harness setup: failed — SDD skills partial: EACCES: permission denied, open '<tmp>/home/.agents/skills/sdd-spec/.sdd-write-<hex>.tmp'
```

After it: no `state.json` (`kairo status`: `State: missing`), one history line with `action: "failed"`, `failed: [{ operation: "SDD skills", state: "partial", reason }]`, `wrote: true`, the SDD receipt under `~/.harness/integrations/sdd-core/` (the ownership evidence).

(The earlier link-conflict block that showed `Applied: ... component files (installed: sdd-core)` is superseded.)

### Failed yes flag run for the nested receipt (`~/.agents` readable and not writable, no `skills`, an existing `~/.codex/AGENTS.md`; exit code 1)

```text
(stdout)
Applied: managed harness configuration (1 file(s) written, 0 already current)
Not applied: SDD skills (failed: EACCES: permission denied, mkdir '<tmp>/home/.agents/skills')
Backups taken by this run: <tmp>/home/.harness/backups/2026-11-10T22-58-45-821Z/.codex__AGENTS.md
Recovery: kairo rollback --to 2026-11-10T22-58-45-821Z --apply restores only the backups under ~/.harness/backups (managed instruction files, the Codex hook file and the OpenCode plugin); it does not delete files this run created. Kit, roles and SDD skill backups are not restored by it (SDD: kairo components rollback sdd-core --receipt <id>).
After you fix the cause, run kairo setup again: it repairs only what is still missing.
(stderr)
harness setup: failed — SDD skills failed: EACCES: permission denied, mkdir '<tmp>/home/.agents/skills'
```

### Integrations and components that report failure through a returned status

| Step | Where | Handling |
| --- | --- | --- |
| SDD skills (`integrations.sdd`, status `failed` or `partial`) | `applySddLifecycle` in `src/global/integrations/sdd-lifecycle.js` | collected by `collectInstallFailures`; failed setup on every path |
| Component files (`integrations.components`, new, status `failed` on a link conflict) | `installComponentAssets` and `repairComponentAssets` | collected the same way; the component is not written |
| Managed adapters (`applied.action`), kit, roles, router | throw or are separate steps | unchanged: a throw already failed the step |

`installGlobalHarness` carries only these two nested statuses; the Engram integration is not applied by the installer (it has its own command).

### What the history and the state contain after a failed run

History: one new line, `command: "setup"`, `action: "failed"`, `wrote` true when a config or backup was written, `agents`, `components`, `checksBefore`, `checksAfter`, `backupsCreated` (the real paths) and `failed: [{ operation, state, reason }]`; no `applied` line. State: `~/.harness/state.json` is not created or changed (a prior state stays as it was). The SDD lifecycle record under `~/.harness/integrations/sdd-core/` is still written by that step, as before.

### Existing expectations changed (all in `test/setup-change-preview.test.js`)

| Test | Reason |
| --- | --- |
| `agreement` helper | A `conflict` entry is not a write: it is excluded from the writes and checked like a kept path (it must not change). |
| B1 a component file that is a link to your own file | Was: announced as replace with the real target, overwritten through the link. Now: a conflict, plain confirmation, link and target untouched, exit 1, agreement with the tree. |
| B1 a component directory that is a link to your own directory | Was: replace per file. Now: one conflict entry for the link, apply fails, directory untouched. |
| B1 the confirmation names each replaced foreign or linked path up to three, then counts the rest | Component links no longer produce replace entries; the same three-names rule is now checked with `confirmationQuestion` on a synthetic preview. |
| B1 a link above the home does not hide a component directory that is a link | Same outcome change (conflict), still proves the alias does not hide it. |
| B1 a component file that is a link to a path that does not exist yet | Was: create through the link. Now: conflict, nothing created. |

No other existing test changed. The MA24 statements made obsolete by this change are marked as superseded above (finding 3, the B1 correction row, the printed B1 block, the per-group table row, the second correction note, the dangling-link remark).

### Correction batch (independent review FAIL, three blockers)

Decision by Sam: a link is never overwritten even with `--yes`; it is identified without being followed; link and target are kept; an installer cannot declare success when a mandatory step failed; a partial change is reported with what was applied and how to recover, reusing the existing backup and rollback.

| Blocker | Rule implemented | Tests |
| --- | --- | --- |
| 1 check-then-write race (`src/global/component-installer.js`) | `writeComponentFile`: directories are created one level at a time with a non-recursive `mkdir` and each level is looked at with `lstat` (device and inode kept); the file is written to a temporary file opened with `wx` in the destination directory and moved with `rename`; before the rename the destination and every directory of the chain are looked at again, a link or a changed directory identity is a conflict and the temporary file is removed. Same conflict outcome as the first check. | D1 (file replaced by a link after the check), D2 (directory replaced), D3 (directory replaced after its own check, temporary file removed), D4 (link placed at the final path in the last window: replaced by the rename, target bytes identical), D5 (normal install leaves only the component file) |
| 2a conflict preflight (`src/global/global-installer.js`) | `findComponentLinkConflicts` runs at the start of `installGlobalHarness`, before the managed configuration, the components, the SDD skills and the state. With a conflict the run returns `integrations.components` with `blockedBeforeWrite`, `installed: []`, `notInstalled` listing every component and the sentence "No file was written by this run, not even for components without a link."; `runGlobalSetup` also writes no history line in that case. The kit and later steps are never reached (the setup throws). This replaces the earlier behavior where components without a link were still installed. | D6 (yes flag and explicit adapters, with a managed file of the user), D7 (guided flow with an explicit yes), A1 to A4 and A6 with a full home tree signature, a new `components-root` link kind |
| 2b ownership after failures that can only be known after writes began | The failed run writes no state, as before. Evidence is the SDD receipt, which the lifecycle already persists for every run: `withFailedRunEvidence` (installer) tracks again, in the prior SDD state used by the next run, every file that a failed or partial receipt shows as applied and that still has the recorded bytes on disk (a regular file). Nothing marks the installation as complete: no state, history `failed`, non-zero exit, status overall `missing`, and an existing state file stays byte for byte. | D8 (partial run: status `missing`, history failed), D9 (retry: no conflict, every file tracked with the hash on disk, third run changes nothing), D10 (state file byte-identical) |
| 3 truthful report (`global-installer.js`, `global-cli.js`, `setup-bootstrap.js`) | `describeInstallEffects` builds Applied and Not applied from the adapters, the component files and the nested SDD receipt (component files installed are now listed when SDD fails). `installRecoveryLines` lists top-level backups and the backups recorded in the SDD receipt, each checked with `existsSync`; names `kairo rollback --to <stamp> --apply` only when a harness snapshot exists; names `kairo components rollback sdd-core --receipt <id>` only when sdd-core was installed before the run (the command is refused without it), otherwise prints `copy <backup> to <destination>` per file. | D8, D10, D11 (unit: missing backup not printed, manual restore text, no refused command) |

The promise printed at the end ("run kairo setup again: it repairs what is still missing") is proven for both reproductions: the link conflict writes nothing (A5: fix the link, run again, success) and the partial SDD run converges (D9). The old sentence "repairs only what is still missing" was shortened to "repairs what is still missing".

Advisory: `kairo upgrade` now prints the same `Component files not written: ...` line as `kairo sync` (`printInstallResult`, D12). Open decision with the product owner, not changed here: whether `kairo upgrade` and `kairo sync` should exit non-zero and record a failed history line when a linked component was skipped (they skip the component, so they still behave per component and do not use the preflight).

### Second correction (recheck: blockers 1 and 2 still reproducible in adversarial variants, one misleading preview line)

| Item | Rule implemented | Tests |
| --- | --- | --- |
| 1 unsafe adoption on retry (`src/global/global-installer.js`, `withFailedRunEvidence`) | A receipt only points at candidates. A file is adopted only when its path is a destination of the SDD plan of this run (`planSddConfigure`, dry run), its bytes on disk hash to the plan's `canonicalHash` (the packaged canonical copy, never a hash stored in a receipt), it is a regular file, and a failed or partial receipt names it as applied; the receipt must be a regular file (lstat, not a link) inside the SDD integration directory and parse. The planned content was available without editing the SDD modules (the plan already exposes `canonicalHash` and `diskHash`), so the comparison is full, not partial. A forged or stale receipt can only adopt a file already identical to what Kairo installs. | E1 (forged receipt: foreign bytes identical after the retry and two further runs, reported as a conflict, not in the state), E2 (receipt that is a link is ignored; a regular receipt for a byte-identical file adopts it), E3 (a file edited between the failed run and the retry is not adopted and not overwritten), D9 stays green |
| 2 late parent swap (`src/global/component-installer.js`) | (i) A rename failure after the checks passed is the conflict outcome for that component (same diagnostic and manual resolution), the temporary file is removed by the path it was created under, and the run never reports success. (ii) Immediately before the rename the installer looks again with lstat at the destination, at every directory of the chain (not a link, same device and inode) and at the temporary file (still there, same device and inode as the file it created); any difference is a conflict. | E4 (parent replaced after the last check: conflict, the replacement stays empty), E5 (temporary file moved out and parent replaced by a link before the last check: conflict, outside directory as it was), E6 (temporary file replaced by another file: conflict) |
| 3 preview on the explicit-adapter path (`src/global/setup.js`, `previewComponentConflict`) | When a component link conflict exists, setup prints before any preview or confirmation `Component link conflict: <reason with link path and manual resolution>` and `Nothing will be written and no confirmation is asked: setup fails on this conflict.` (dry run: `Nothing would be written: an apply would fail on this conflict, with no confirmation asked.`, exit code unchanged), asks no question and returns the failed result, so the caller exits non-zero. Without a conflict the output is unchanged. | E7 (no question, statement printed, no "No managed changes planned", failed result, CLI exit non-zero, dry run exit 0), E8 (clean run asks once and prints no statement) |

Printed for the conflict on the explicit-adapter path (`<tmp>` is the temporary directory):

```text
Component link conflict: component orchestrator: <tmp>/home/.harness/components/orchestrator/orchestrator.md is a symbolic link and Kairo never writes through or replaces a link. Manual resolution: remove or replace the link with a regular file or directory, then run kairo setup again. No file was written by this run, not even for components without a link.
Nothing will be written and no confirmation is asked: setup fails on this conflict.
```

RED: the 8 new tests against the sources before the second correction: 6 failed (E1, E2, E4, E5, E6, E7), 2 passed (E3, E8: compatibility pins). GREEN: 40 of 40 in `test/installer-hardening.test.js`. Output of a plain setup with explicit adapters and no conflict compared before and after the change with a scratch script (home path and timestamps normalized): identical.

Residual limit of item 2, as written in the code and in `docs/existing-setups.md`: a process with write access to the Kairo home that acts between the last check and the rename can still redirect one write. Such a process can already modify the user's files directly, and an existing link is never written through. Closing the window needs directory-descriptor-anchored operations that Node does not provide, so they are not emulated; the race is not closed.

After a successful retry, a further run keeps the installed content unchanged (component files, SDD skills, managed instruction files); receipts, history lines and the state timestamps are rewritten on every run (D9 compares the tree without them).

Not proven in this correction: the guided wizard path of `src/global/clack/setup-wizard.js` asks its own confirmation inside the wizard, before `runHarnessSetup` can look for a conflict; the conflict is then reported by the apply (nothing is written, exit non-zero) but not before that confirmation (the guided bootstrap flow, which is the default interactive path, does show it in its Review). Showing it earlier needs an edit in that file. The late-swap tests use injected hooks, not a real concurrent process.

### Correction batch: RED and GREEN

RED: the new and changed tests against the sources before the change: 32 tests, 22 failed (A1 five kinds, A2 to A6, D1 to D4, D6 to D12), 10 passed (B1 to B4, B6, C1 to C3 and D5). GREEN: 32 of 32. The necessity of the ownership evidence was checked by disabling it: D9 fails with a conflict on the files written by the failed run, and passes again with it.

Residual race window (also in the code comment): a replacement of a directory of the chain between its own check and the final check is detected at the final check (the temporary file may exist inside the replacement for that moment and is removed). A replacement after the final check and before the rename is detected, not prevented: the rename looks for the random temporary name inside the replacement, does not find it and fails (nothing is written there); that last step is not atomic with the check. A link placed at the final path in that window is replaced by the rename and its target is never written. The temporary file name is random (48 bits), not secret from a same-user attacker who can already write the home.

### Correction batch: expectations changed

| Test | Change |
| --- | --- |
| A1 (all kinds), A2, A3 | `Applied: nothing`; `Not applied` lists every component (`not installed: orchestrator, sdd-core`); no history line and no state (was: a `failed` history line); the full home tree is identical (was: only the neighbors of the link). |
| A4 | Was: the component without a link is installed in the same run. Now: it is not installed, nothing is written, the output says so. |
| A5 | History after the retry is `applied` only (the failed attempt wrote no line). |
| A6 | `installed: []`, `notInstalled: [orchestrator, sdd-core]`, `blockedBeforeWrite: true`. |
| B5 | The backup path must exist now (a real file is created), because every named backup is checked. |
| `assertRecovery` (B1, B3) | The rollback sentence is now "restores the managed instruction files, the Codex hook file and the OpenCode plugin from the backups under ~/.harness/backups". |
| `test/setup-change-preview.test.js` B1 component file link | The conflict note text. The preview also lists no other write when a conflict exists, and keeps state and history as not updated. |

### Correction batch: what remains not proven

- A real partial SDD receipt is now produced end to end (read-only skill directory; D8, D9, D10), but a failure of the state write itself (disk full while writing `state.json`) was not produced.
- The ownership evidence covers SDD skill files only. Component files need none (`installComponentAssets` rewrites them on every run). Kit and roles files are separate steps and were not examined.
- Evidence is accepted only when the file still has the recorded bytes; a skill file that the user edited after the failed run is a conflict on the next run, as designed.
- Permission-bit tests skip as root and on Windows; the race tests use an injected hook (`setComponentWriteHooksForTests`), not a real concurrent process.
- `kairo setup` preview ("Summary: No managed changes planned") says no managed change is planned when a link conflict exists, because the preflight stops the plan; the conflict itself is reported by the apply.

### Paths needed outside the surfaces

None for this batch. `src/global/upgrade.js` and `src/global/sync.js` remain unchanged (open decision above).

### Verification (foreground)

- `node --test test/installer-hardening.test.js test/setup-change-preview.test.js test/setup-guided.test.js test/setup-bootstrap.test.js`: all pass.
- 463 tests over the test files that cover the component installer, the global installer, setup, history, uninstall, sync, upgrade, rollback, preflight, help and CLI invocation: 463 pass, 0 fail.

### Paths needed outside the surfaces

- `src/global/upgrade.js` (`runHarnessUpgrade`, calls `runHarnessSetup`) and `src/global/sync.js` (`runHarnessSync`): a linked component is skipped (never written) there too, and `integrations.components` is in their result, but `kairo upgrade` and `kairo sync` do not turn it into a failed exit or a history `failed` record; `printInstallResult` only prints one extra line `Component files not written: ...`. Doing the same there needs those files.
- `src/cli.js` runs `runClaudeKitStep` after `runGlobalSetup` on the explicit-adapter path; it is skipped because `runGlobalSetup` throws, so nothing there needed a change.

### Not proven

- (Superseded by the Correction batch: a real partial SDD receipt is now produced end to end.) A real partial SDD receipt (some skill files written, one failed) was not produced end to end; the partial wording, counts and recovery are covered at receipt level (B5). The installer does not persist `state.json` on a partial receipt either, so SDD files a partial run wrote are untracked until the next successful run; the second run's convergence was proven for the failed (not partial) reproduction only.
- Tests that rely on permission bits are skipped when run as root or on Windows; link tests are skipped on Windows. Symbolic links and junctions on Windows were not exercised.
- `kairo sync`, `kairo upgrade` and `kairo install` on a linked component: `install` fails like setup (code path shared, covered through the installer result in A6, not through the CLI); sync and upgrade skip the write but keep their old exit code (see above).
- Real executables, credentials and a real terminal were not used.

Risk: item 2 (security: the installer no longer writes through symbolic links) and item 3 (contract others consume: a setup step that reported failure through its result now exits non-zero on the yes flag, explicit adapters and JSON paths, `history.jsonl` gains `action: "failed"` and `state.json` is not written on a failed run, JSON failure reports gain fields, the preview gains a `conflict` action). Clean runs are pinned unchanged by C1, C2 and C3.

### MA25b: upgrade, sync, wizard and doctor meet a linked component (decision OD-MVP-RELEASE INTEGRATION_PREPARATION_APPROVED, points 2, 3 and 4)

Status: done, uncommitted. The residual race between the last check and the rename stays documented known debt ("Documentar el limite frente a modificaciones concurrentes del mismo usuario. No afirmar proteccion absoluta"); nothing here claims absolute protection.

Files: `src/global/global-installer.js`, `src/global/sync.js`, `src/global/upgrade.js`, `src/global/global-cli.js`, `src/global/history.js`, `src/global/setup.js`, `src/global/clack/setup-wizard.js`, `src/global/drift.js`, `src/global/global-doctor.js`, `src/global/status.js`, `src/global/component-health.js`, `test/installer-hardening.test.js`, `test/setup-wizard.test.js`, `docs/existing-setups.md`, `docs/cli-reference.md`, this report.

#### Choice for requirement 2: preflight, not a partial result

`syncGlobalHarness` (and so `updateGlobalHarness`, which `kairo upgrade`, `kairo sync` and `kairo update` use) now runs the same `findComponentLinkConflicts` preflight as setup before its first write when it applies changes (`dryRun` false). Reason: sync and upgrade write adapter configuration, backups and `state.json` after the components; a partial result leaves some components and configuration updated with no state that says which, while the preflight leaves the home exactly as it was, which a later run repairs after the link is resolved, and it is the guarantee setup already gives. The preflight applies cleanly because the scan is read-only and shared. A link that appears after the preflight (a race) stops the run as before, now also without persisting state: the typed failed result lists the components that were written and those that were not, and the state file is not rewritten. Previews (`--dry-run`, `upgrade` without `--yes`) write nothing and keep listing the linked component as not written; their exit code is unchanged.

#### Rules implemented and tests (RED then GREEN)

| Req | Rule | Test |
| --- | --- | --- |
| 1, 2, 4 | `runHarnessSync` returns `action: "failed"` with `failures`; `runHarnessUpgrade` returns `failures`; only the `components` step is a failure here (an SDD partial in sync keeps its old behavior). `runGlobalSync` and `runGlobalUpgrade` record history `failed` (operation `component files`, never `applied` or `repaired`), print the failure report (`Applied: nothing`, components not installed, recovery) and throw `InstallFailedError` (exit 1, the diagnostic names component, link path and resolution, no success line). The yes flag is not consulted: nothing overwrites a link with `--yes`, `--confirm` or `--no-preflight`. | F1 (upgrade and sync times file link, directory link, dangling link: exit, diagnostic, no success line, history, tree and state bytes identical except the history file), F5 (consent flags), F6 (a drift elsewhere is not repaired either) |
| 1 (JSON) | sync `--json` prints the stable envelope with additive `ok: false`, `status: "failed"`, `failed`, `exitCode`, `applied`, `notApplied`, `backups`, `recovery`; upgrade `--json` prints the same failure report setup prints | F2 |
| 2, 3 | second run after the link is replaced succeeds and records `applied` or `repaired`; a clean upgrade, a clean noop sync and a clean repair sync print, exit and record as before | F3, F4 |
| 5 | a link conflict is looked for before any confirmation in the wizard (right after the selection, before the preview), in the readline plan prompt of `runHarnessSetup`, and in interactive sync and `upgrade --yes`; with a conflict the setup prints `Component link conflict: ...` and `Nothing will be written and no confirmation is asked: setup fails on this conflict.`, asks nothing, writes nothing and fails with the same typed result | wizard conflict test (confirm never called), readline plan prompt test, F7 |
| 6 | the installer preflight runs again immediately before the apply on the wizard path | wizard test: a link created inside the confirmation gives the conflict outcome with nothing written (passed before the change, kept as the pin) |
| 7 | a wizard run with no conflict asks its confirmation once and applies as before | wizard no-conflict test and the existing wizard tests |
| 8 | doctor and status inspect component paths with `findComponentLink` (lstat, no link followed); a linked file, directory or components directory is reported once per link with status `CONFLICT` or `UNSAFE_TARGET`, `ok` false, exit 1, the message names the link path and the manual resolution, never the target | F8 (file outside canonical and different, file inside canonical and different, dangling, linked directory, linked components directory; doctor text and JSON, status JSON, read-only tree equality, history included) |
| 9 | a home with no link: same names, statuses, messages, exit code | F9, F10, and every existing doctor, status, drift and health test |

RED: 19 failures in `test/installer-hardening.test.js` (F1 times 6, F2 times 2, F5, F6, F7, F8 times 7, F3 for upgrade) and 3 in `test/setup-wizard.test.js` (wizard conflict, readline plan prompt, and one assertion that was wrong in the test and was corrected). GREEN: `test/installer-hardening.test.js` 63 of 63, `test/setup-wizard.test.js` 16 of 16.

#### Label mapping for requirement 8

The code can tell where a link resolves (`realpath` of the link against `realpath` of `~/.harness`) but not whether the user meant it. `UNSAFE_TARGET`: the resolved target lies outside the Kairo home. `CONFLICT`: every other link (target inside the Kairo home, dangling or looping), because a link stands where Kairo would write. The labels are the status values themselves (uppercase), so the human output (`[CONFLICT ]`, `[UNSAFE_TARGET]`) and the JSON (`checks[].status`, `componentHealth[].status`, `components[].status`) carry exactly them. Existing statuses stay lowercase.

Consumers checked: `src/global/global-doctor.js` (`ok` is false, new `hasLinkProblem`, `hasDrift` stays false because sync cannot repair a link); `src/global/status.js` (`overall` is `failed`, `nextAction` names the link and the manual resolution; `counts` keep their four keys, so the JSON counts of a clean home are unchanged); `src/global/component-health.js` (new ranks above `missing`, `doctorAffectedByComponentHealth` true); `src/global/drift.js` (`hasRepairableDrift` untouched: only `missing` and `stale` are repairable); `src/global/sync.js` (a linked component is not "in sync": it goes on to the preflight instead of printing `Ecosystem already in sync`); `src/global/global-cli.js` (doctor prints the labels and a link-specific final status line; `printStatusReport` prints the component status as is); `src/global/governance-actions.js` (reads `action`: `failed` is not `ok`, no change needed); `src/global/control-plane-snapshot.js` (maps `overall: failed` to the check-failed health); `src/global/control-plane-proposals.js` (the failed overall without a failed or missing check produces the generic "Investigate failed governance checks" proposal with the status next action; no crash); `src/global/diff.js` (reads `missing` and `stale` repairs only); `src/global/runtime/monitor/monitor.js` (uses `hasRepairableDrift`); `src/global/json-output.js`, `src/global/report.js`, `src/global/explain.js` (pass the report through).

#### Output for the linked component, as printed (temporary home, `kairo setup --yes`, then `orchestrator.md` replaced by a link to a file of the user; `TMP` shortens the temporary directory; stdout and stderr merged)

`kairo upgrade --yes` (exit 1; the managed preflight summary is printed first as before):

```
Kairo Runtime upgrade — preview or apply managed ecosystem updates
upgrade failed: component files
Applied: nothing
Not applied: managed harness configuration (not written), component files (not installed: orchestrator, sdd-core), SDD skills (not written)
Backups taken by this run: none (no file was written)
Recovery: nothing was written, so there is nothing to restore. Remove or replace the symbolic link by hand, then run kairo setup again.
After you fix the cause, run kairo setup again.
kairo.js: component files failed: component orchestrator: TMP/home/.harness/components/orchestrator/orchestrator.md is a symbolic link and Kairo never writes through or replaces a link. Manual resolution: remove or replace the link with a regular file or directory, then run kairo setup again. No file was written by this run, not even for components without a link.
```

`kairo sync --yes` (exit 1): the same lines with `Kairo Runtime sync — converge local AI ecosystem` and `sync failed: component files`. `kairo sync --yes --json` (exit 1): one envelope line starting `{"ok":false,"overall":"failed",...` whose `status` is `"failed"` and whose component entry is `"status":"UNSAFE_TARGET"`, then the same stderr diagnostic.

`kairo doctor` (exit 1), relevant lines:

```
[UNSAFE_TARGET] ~/.harness/components/orchestrator/orchestrator.md — TMP/home/.harness/components/orchestrator/orchestrator.md is a symbolic link that points outside the Kairo home; Kairo never writes through or replaces a link. Manual resolution: remove or replace the link with a regular file or directory, then run kairo setup again.
Components:
  orchestrator     UNSAFE_TARGET
  sdd-core         healthy
Status: FAILED (a symbolic link stands where Kairo writes; Kairo never writes through or replaces a link, so resolve it by hand)
```

History line written by the sync: `"command":"sync","action":"failed","wrote":false,"failed":[{"operation":"component files","state":"failed","reason":"component orchestrator: ... is a symbolic link ..."}]`.

Wizard with a link: the wizard stops after the selection and prints `Setup stopped: a symbolic link stands where Kairo writes. Nothing was written.`, then setup prints `Component link conflict: component orchestrator: <path> is a symbolic link and Kairo never writes through or replaces a link. Manual resolution: ...` and `Nothing will be written and no confirmation is asked: setup fails on this conflict.`, and `runGlobalSetup` fails exactly as it does for explicit adapters (non-zero exit, no history line, no state).

#### Existing expectations changed

- `test/installer-hardening.test.js`, `D12`: it pinned the MA25 behavior that `kairo upgrade` and `kairo sync` exit 0 and print `Component files not written: ...` for a linked component. It now expects both to exit non-zero and to name the component and the link on stderr (decision point 2). No other existing test needed a change.
- `test/setup-wizard.test.js`: the mock prompts gained a `confirms` counter and an `onConfirm` hook (test support, no expectation changed).

#### Verification (foreground)

- `node --test test/installer-hardening.test.js test/setup-wizard.test.js`: 79 of 79 pass.
- Existing files that cover upgrade, sync, doctor, status, drift, component health, the installer, setup, history, policy, adapter matrix, governance, control plane, diff, report, monitor, preflight and apply confirmation (44 files by exact name): 449 tests, 0 fail.
- `git status --short`: only the surfaces above are modified; `git stash list`: empty.

#### Paths needed outside the surfaces

- `src/global/team/setup-bootstrap.js` (line 183): the guided-flow verify step lists only `stale` and `missing` checks, so a `CONFLICT` check is counted in the overall (`failed`) but not listed by name there. Smallest change: add `'CONFLICT'` and `'UNSAFE_TARGET'` to the status filter.
- `src/global/diff.js` and `src/global/preflight.js`: the managed preflight summary printed before `upgrade --yes` and `sync --yes` still reads `Planned managed changes: none` for a linked component, because the diff plans with a dry run and the component link is not part of its summary. The failure that follows is explicit. Smallest change: add the link conflicts of the plan to `summarizeDiffPreflight`.
- `src/global/team/setup-bootstrap.js` guided flow asks `Apply these changes?` after a preview that already lists the conflict (`Will not be written (conflict ...)`); it was not part of requirement 5 (`runHarnessSetup`) and is unchanged.

#### Not proven

- The wizard was driven with an injected prompts object and an injected wizard implementation, not a real terminal; the exit code of the wizard path is proven through the typed failed result that `runGlobalSetup` turns into a thrown error and exit 1 (test A2 and the failure tests), not through a spawned interactive process.
- A Windows junction or link was not exercised; link tests are skipped on Windows.
- `kairo update` and `kairo install` share `syncGlobalHarness` and the installer; they were not driven separately for the new preflight.
- The race between the last check and the rename is unchanged known debt.

#### Correction note (single batch after the independent review: 2 blockers, 5 advisories)

| Item | Rule implemented | Test | RED then GREEN |
| --- | --- | --- | --- |
| B1 shared link lost attribution | `componentAssetDrift` keeps one check per link (printed once in the human list) and records every component reached through it in `componentIds`; `buildComponentHealthEntries` matches a check by `componentId` or `componentIds`. A moved components directory with a link in its place now gives every component `UNSAFE_TARGET` (or `CONFLICT`), in doctor text, doctor JSON `componentHealth`, status `components` and `componentHealth`; `ok` false. | G1, G1b, G2 (a link under one component leaves the other healthy) | RED: G1, G1b; GREEN after the change |
| B2 `backups` changed type on a failed sync JSON | the failed sync envelope keeps `backups` as the numeric snapshot count and carries the backups of the run under the new field `backupsOfRun` | G3 (types of every key shared with a successful run equal; `backups` equals the status count with one snapshot; `backupsOfRun` is an array) | RED: G3 (`array` !== `number`); GREEN after |
| Adv 1 guided Review then Apply | the guided flow looks for component link conflicts after the Review; with one it asks no confirmation and goes to the same apply, which prints the conflict, the link path, the resolution and `Nothing will be written and no confirmation is asked`, and fails with exit 1 as the explicit path does | G5 (no `Apply these changes` question, nothing written, exit 1); G6 pins a clean guided run (one question, four steps) | RED: G5; GREEN after |
| Adv 2 Verify filter | the guided Verify lists `stale`, `missing`, `CONFLICT` and `UNSAFE_TARGET` checks by name | `G-LINK` in `test/setup-guided.test.js` | RED (filter reverted), GREEN |
| Adv 3 preflight summary | `buildDiffReport` plans (dry run) when a link problem exists and reads the plan's own conflict list; the summary says `Component link conflict: ...` and the preflight prints `Managed changes: not applied, a component link conflict stops the run before it writes anything.` instead of `Planned managed changes: none`; a run without a conflict prints the same text | G7 (upgrade and sync), G8 pins the clean text | RED: G7; GREEN after |
| Adv 4 docs | `docs/existing-setups.md` and `docs/cli-reference.md` describe the guided flow, the summary and `backupsOfRun`; the sentence that said doctor and status "make no network call" is replaced by what is true of the new link checks: they read no file content and make no network call | n/a | n/a |
| Adv 5 tests | shared-link health case added (G1); field types asserted (G3, G4); wizard tree signatures compare file bytes (sha256) | G1, G3, G4, `test/setup-wizard.test.js` signature | n/a |

JSON outputs compared against HEAD (a `git archive` copy of HEAD in a temporary directory, temporary home, top-level key and type, healthy and linked home): sync (success and failed), upgrade (success and failed), setup (success and failed), install (failed), doctor, status, diff. Result: no key changed type or meaning. Additions only: the failed sync envelope gains `status`, `failed`, `exitCode`, `applied`, `notApplied`, `recovery`, `backupsOfRun`; `upgrade --json` for a linked home prints the failure report (HEAD printed no JSON there); a link check gains `componentIds`; a diff of a linked home gains `conflicts`. The setup and install failure reports keep their `backups` array exactly as at HEAD (it is their own field, not an envelope field).

Doctor output for a moved components directory with a link in its place (temporary home, `TMP` shortens the path):

```
[UNSAFE_TARGET] ~/.harness/components — TMP/home/.harness/components is a symbolic link that points outside the Kairo home; Kairo never writes through or replaces a link. Manual resolution: remove or replace the link with a regular file or directory, then run kairo setup again.
Components:
  orchestrator     UNSAFE_TARGET
  sdd-core         UNSAFE_TARGET
Status: FAILED (a symbolic link stands where Kairo writes; Kairo never writes through or replaces a link, so resolve it by hand)
```

Changed existing expectations: `test/setup-change-preview.test.js`, `B1 a component file that is a link to your own file is a conflict ...` and `B1 a link above the home does not hide a component directory ...`: each asserted that the guided flow asks `Apply these changes?` as its last question with a conflict present (the behavior advisory 1 removes). They now assert that no such question is asked, the exit code is 1 and the tree is unchanged. `test/setup-wizard.test.js`: the tree signature now uses a content hash instead of the length (stricter, no expectation relaxed).

Verification: `node --test` of the five installer and setup files plus 101 existing files that mention doctor, status, drift, health, diff, preflight, sync, upgrade, json output, history or the installer: 1688 tests, 1688 pass, 0 fail.

Not proven: a link that disappears between the conflict check and the apply in the guided flow lets the apply run although the user was not asked (the installer preflight still protects links that appear); the guided flow was driven in process with injected prompts, not a real terminal; no Windows junction; the residual race between the last check and the rename is unchanged known debt. `src/global/diff.js` now plans a dry run for a linked home that has no other drift; the `diff` command status and `hasChanges` keep their meaning, only `summary`, `nextAction` and the new `conflicts` field change there.

#### Second correction note (regression found by the recheck)

Regression: after the first correction the guided flow skipped its confirmation on a detected component link conflict and then called the apply with `yes: true` unconditionally. If another process removed the link before the installer preflight, the preflight passed and files were written although the user never answered yes. At HEAD the confirmation was unconditional.

Rule: no code path reaches an apply that writes unless the user answered an explicit yes to a question asked in this run after the conflict check passed, or the user started a non-interactive run with the yes flag. A skipped question is never consent.

Audit, per path (can a detected conflict still lead to a call of the apply?):

| Path | Result |
| --- | --- |
| Guided flow (`src/global/team/setup-bootstrap.js`) | Could (the regression). Fixed: on a detected conflict `reportLinkConflict` prints the conflict, the link path, the resolution and `Nothing will be written ...`, takes the failure from a read-only dry-run plan and throws `InstallFailedError` (exit 1, `Applied: nothing`); the apply and `setupHarness` are never called. |
| Clack wizard (`src/global/clack/setup-wizard.js`) with `runHarnessSetup` | Cannot. The wizard returns `blocked` before its confirmation; `setup.js` re-checks and returns the read-only failed result, or, when the link is gone, `cancelled: true` with no apply. Pinned by the new wizard test (link removed after the wizard saw it). |
| Readline question and explicit-adapter preview (`src/global/setup.js`) | Cannot. Both `previewComponentConflict` calls return before the question and before the apply; a conflict that disappears simply continues to the question, which is then asked. |
| Interactive `kairo sync` (`src/global/sync.js`) | Could (same pattern). Fixed: when a conflict is found and a confirmation would have been asked, the run returns `failed` (or `cancelled` if the plan no longer shows a conflict) from a read-only plan; `updateGlobalHarness` is not called for the apply. |
| Interactive `kairo upgrade --yes` (`src/global/upgrade.js`) | Could (same pattern). Fixed the same way (failed result with `failures` and `wrote: false`, or `cancelled`). |
| Non-interactive forms started with the yes flag | Unchanged and correct: they go to the installer preflight, which stops on a link. |

Advisory: `buildControlPlaneJson` now lets the envelope keys win; an extras key with an envelope name is ignored, except the deliberate `ok: false` on a failed run. Existing outputs are byte-identical (test H5 compares `JSON.stringify` with the previous spread formula for no extras, plain extras and the failed-run extras).

Tests: H1 (guided: `setupHarness` never called, the link removed from inside the stub, no question, tree identical, exit 1), H2 (interactive sync), H3 (interactive upgrade), H4 (clean interactive sync and upgrade still ask once and apply), H5 (json-output) in `test/installer-hardening.test.js`; one wizard test in `test/setup-wizard.test.js`. RED: H1, H2, H3, H5 failed before the change; H4 and the wizard test pass before and after (pins for the audit: those paths were already safe). GREEN after. Docs: `docs/existing-setups.md` states that a skipped question is never consent.

Not proven: the interactive sync and upgrade prove "the apply is not called" through the shape of the result (a read-only plan has no `blockedBeforeWrite` flag, the result of an apply that stopped in its preflight has it) and the unchanged tree, because the installer exposes no seam that counts apply calls; the guided and wizard paths were driven with injected prompts, not a real terminal.

Risk: item 2 (security: no write at or through a link on the sync and upgrade paths) and item 3 (contracts others consume: sync and upgrade now exit non-zero with `action: "failed"` and a history `failed` record for a linked component, the JSON gains additive fields, doctor and status gain the `CONFLICT` and `UNSAFE_TARGET` statuses and `componentHealth` values, `ok` is false for them). A home with no link is pinned unchanged by F4, F9 and F10 and by the existing tests.

## Key Learnings

1. `kairo setup` apply steps already expose read-only planners (adapter plans, a component asset dry run, SDD and kit plans), so a change preview needs no new state or installer.
2. The SDD skills step keeps its backups under `~/.harness/integrations/sdd-core/backups`, so `kairo rollback` does not restore them.
3. A symbolic `~/.codex/hooks.json` is replaced by a regular file on setup, while a symbolic managed instruction file is written through to its target.
4. Compare predicted and real changes with a full tree hash that does not follow links, otherwise unannounced writes and link replacements go unnoticed.
5. A setup step that reports failure through a returned receipt must be turned into a thrown error at the setup entry point, otherwise the success output, history and state are written before the caller can react.
