# Core-hook T2 report (S113)

Verdict proposal: T2_IMPLEMENTED_INACTIVE. Branch feat/core-hook-t2 on da4056085. No model called, nothing installed, plugin 0.7.5 and everything under ~/.claude untouched, admission not activated, no merge, no push, no Kairo command against the real HOME, u2-u5 untouched (13 uncommitted files before and after), no T3 file touched (routing-trace.js, task-governance.js, launch-ledger schema), no plugin version bump (`.claude-plugin/plugin.json` is outside the allowed surfaces; see open item 2). All scratch lives under `mktemp -d` outside the worktree and is removed by the harness (U1); 0 `core-hook-t0-*` directories remain after the suites.

## What changed (commits in order)
1. U1 `test(core-hook): remove every scratch directory the harness creates, including on failure`: `scratch()` registers each root; `cleanupScratch()` runs from the guard's `after` and from a process `exit` hook, so a failing or crashing case leaves nothing. Test: test/core-hook/scratch-cleanup.test.js (3 cases run a generated failing/passing/guarded test file in a child with a private TMPDIR; RED on the old harness 3 of 3, GREEN after).
2. U2 `feat(core): bind launch directives to the declared attempt and report negotiated admission status`: `--launch-facts` accepts `attemptId` (token, at most 64 chars; a malformed one is `invalid_launch_facts`, exit 1); the core stamps `stamps.attemptId` (and `sessionId`) in every directive and echoes both in the `contract_inactive` and `contract_corrupt` envelopes; the core validator checks the stamp. `kairo team admission status --json --launch-protocol V` (src/cli.js, runLaunchAdmissionStatusCli in launch-decision.js) reports state, `effective` and the activation record from the same single contract read; the plain status output is unchanged (pinned). Tests: test/core-hook/directive-binding.test.js (10). Cached restrictions: verified, not RED: the current core never renews a TTL on re-read (a marker keeps the ledger row's own expiry across reads 20 minutes apart; a declared cached restriction keeps its declared expiry; beyond the five hour horizon, expired, other project and other session are ignored and reported). Those three tests pass on the unmodified core and pin the behavior.
3. `fix(core): name the legacy target agent in the launch directive` found by the integrated tests: the directive's `target.agent` fell back to a descriptive `agentName` (for example `team-builder-claude`) that is not in the project catalog, so the hook would rewrite a launch to a non-existent agent and record-outcome failed ("Unknown agent"). Now `target.agent` is the legacy route's `targetAgent` (null when the launched agent stays). RED 2 of 2, GREEN. Test: test/core-hook/target-agent.test.js.
4. U3 `feat(router): apply core launch directives through one applyDirective and classify transport failures`: new hooks/launch-protocol.ts (classification H1 to H7, schema and matrix mirror, binding, single use, cached restrictions, stage 1 S1 to S7, stage 2 X1 to X7, `applyDirective`) and the integration in register.ts. Plugin tests: hooks/launch-protocol.test.ts (9).
5. U4 tests, plus README, `test:router-plugin` script and the T0 vocabulary scan updated for the validator mirror.

## How the hook works now
- Switch: `register(on, { launchProtocol: true })`. Default off (the shipped hook does not negotiate), so the hook is implemented and inactive until the coordinated activation. Off, or any legacy outcome, runs the old code unchanged (register.test.ts 479 of 479 unchanged, plus the differential below).
- Negotiation: `kairo team route --agent A --cwd C --json --host claude-code --launch-protocol kairo.launch-directive/v1 --launch-facts JSON`. Facts: agent, originalProvider (the vendor the launch reaches if nothing rewrites it), explicit Claude model, sessionId (per hook session), attemptId (= the launch trace/execution id, fresh per launch and per handover), task marker, attemptKind, handover facts, cached restrictions. Nothing else.
- Single path: `applyDirective(directive, launchInput, rewrite)` is the only function that changes a launch, for the initial launch and for the handover. `deny` denies, `keep` returns the input unchanged, `redirect` realizes exactly the target provider and model (through the existing wrapper, alias and agent plumbing) or waits with `TARGET_UNREPRESENTABLE` and the reason (a Claude target with no Agent-tool alias is the case); no other model runs for convenience.
- Binding: a directive counts only if it passes the deep schema and closed matrix check, its `stamps.sessionId` and `stamps.attemptId` equal this launch's, its project key equals the session's bound key, it is not expired, not issued in the future (60 s skew), has a window of at most five minutes, and its attempt was not applied before. Anything else is H2 `malformed` and never permission. A redirect for a Gentle AI actor is not an applicable combination (rule A) and is H2 too.
- No valid directive: stage 1 reads the contract state from the core's own read (`team admission status --json --launch-protocol`, or the plain status for an older core, where an enabled file is configured-not-effective), then stage 2 X1 to X7. A failed status query is `corrupt` (never disabled, never absent). X1 and an older core (H3) continue with the legacy flow; X7 launches unchanged without routing; denies are traced `denied`.
- Handover: a replacement is a new negotiation with attempt kind `handover` and the prior provider, model, failure category (capacity or provider_error), attempt and budget. `attempt.replacementAllowed: false` (Reviewers), `keep`, `deny`, no valid directive, or a target equal to the failed pair means no replacement launch.
- Persistence: no change. Redirect rows use the existing launch accounting and trace shape (kind `valid`, code = reason code, reason `directive ROW`); keep rows write the existing `absent` trace with the directive row in the reason and no ledger row; Gentle AI keeps its `caller_selected` name-claim trace. Directives and traces grant nothing the legacy ones did not.

## Acceptance rows to test to observed effective launch
All in test/core-hook/hook-acceptance.test.js unless noted. The hook is the unmodified register.ts under node strip-types with the T0 resolver and stub; every `kairo` process is the real bin/kairo.js; the host launch is a recorder.

| Row | Test | Observed effective launch |
|---|---|---|
| Valid current directive applied exactly once | `valid current directive: applied exactly once...`, `a directive is never reused...` | one host launch: `kairo-codex` with prompt `kairo-model: sol\nKairo-Execution-Id: <attemptId>\n<prompt>`; 1 negotiated query, 0 legacy route reads, 0 status queries; replayed answer for a second launch: launch unchanged, toast "another attempt" |
| Incomplete, malformed or expired directive | hook-transport-rows.test.js `bad answer, <14 cases>` | Builder: launched byte-unchanged, no record-launch/outcome; task-marked reviewer: denied `ADMISSION_UNAVAILABLE` X2, 0 host launches; no legacy route read |
| Linked Reviewer, contract active, core inaccessible | `Reviewer with the contract active and the core unreachable: OD-C1...` | route timeout: denied X2; crash plus unreadable status: denied `ADMISSION_STATE_UNKNOWN` X3; 0 host launches, no ledger rows, only a `denied` trace |
| UNLINKED qualified Reviewer | `reviewer UNLINKED and qualified...` | P14: launch `team-reviewer-codex` with `model: sonnet`; credit none, traceClass operational |
| Gentle AI actor | `Gentle AI actor P12g / P4 / P4 UNLINKED / P10 / P3`, `a redirect directive for it is not applicable` | P12g, P4: launch byte-unchanged, no record-launch; P10, P3: denied, 0 launches; tampered redirect: denied X2, nothing launched; credit none in all |
| Exhausted provider not back through fallback | `confirmed exhausted provider does not come back through the handover` | first launch claude/sonnet; claude then stops on quota; handover decision P16 deny; 1 host launch, no codex wrapper, no legacy route read; facts: attemptKind handover, capacity |
| Old core or inactive contract: legacy | hook-legacy-differential.test.js (6) | inactive/disabled/configured/no file and older core 62a9dd6f8: normalized launches, denials and legacy route argv equal the hook of da4056085 |
| Reviewer handover, contract active | `Reviewer handover under an active contract...` | `replacementAllowed: false`: 2 host launches total (the original, then the manual relaunch), none carries a handover prompt; attempt kinds initial, handover, initial; 3 distinct attempt ids |
| Builder handover | `Builder handover is a new decision...`, `handover with a provider error and no different target...` | capacity: replacement claude/sonnet with the handover prompt under its own attempt; no different target: original result kept, toast |
| Protocol off | `with the protocol off (the default)...` | 0 negotiated argv, 1 legacy route with `--admission-contract 1`, no status query |

## X1 to X7, S1 to S7, H1 to H7 coverage
hook-transport-rows.test.js (31) through the real core, plus launch-protocol.test.ts (pure, exhaustive crossing of 5 channels x 5 file states x cached x TR x K = 200 combinations: exactly one S and one X each; only X1 may drop a known restriction; the exact table cells).
- X1: disabled with a task-marked reviewer after a timeout; X1 over a cached restriction (disablement written between two launches).
- X2: task-marked reviewer, effective file, timeout. X3: corrupt file (real H5 envelope), Builder in the same state launches unchanged. X4: file removed between launches with a current cached directive. X5: file rewritten enabled-without-record between launches. X6: cached core marker on the original provider denies, never redirects. X7: Builder with effective file; task-marked reviewer in S5 (configured only) and S7 (no file).
- Cache binding: other session (new session.start), expired restriction (clock +6 h), expired directive (clock +6 min, S5 not S4), other project (mutated project key on the second launch), no TTL renewal on re-declaration (cached expiry equals the core marker's on every later launch).
- Channels: H1 timeout and crash, H2 truncated, garbage, empty, array, unknown schema, expired, other attempt, other session, longer window, no attempt stamp, credit on a row without credit, row lie, reason mismatch, H3 older-core flag rejection (real 62a9dd6f8) and a protocol_unsupported envelope, H4 envelope without a negotiated version, H5 corrupt, H6 inactive (legacy route read follows), H7 valid. An envelope answering another attempt is no directive.
- Hook validator parity: test/core-hook/hook-validator-parity.test.js (core and hook agree on 8 real directives x every mutation (over 200 comparisons), and the matrix and constants are equal).

## Hook decision sites (before at da4056085 register.ts, after)
The spec's `routeAuthority` (register.ts:36-45) does not exist at da4056085 (it lives only in the unapplied u2-u5 files), so there was nothing to remove. Every other site stays, because the legacy path needs it, and runs only on the legacy path (protocol off, `contract_inactive` envelope, disabled contract X1, older core H3). With a valid directive none of them runs (test `legacy decision sites do not run with a valid directive`; the same argv assertion in every directive test: no legacy route read).

| Site | Before | After | Status |
|---|---|---|---|
| gentle-owned bypass | :719-724 | :796 `if (gentleName)` | kept; with a directive the core already applied P3 to P12g, the launch is the unchanged input |
| explicitModelVerdict | :53 (use :892) | :53 (use :981) | kept, legacy path only (`if (!directed)`) |
| pacing downgrade | :84, :908 | :84, :997 | kept, legacy path only |
| claudeModelAlias | :48 (use :800) | :48 (use :869); directive path checks the alias exists and waits otherwise | kept, legacy path only for the fallback |
| admissionRefusal | :861 (call :914) | :930 | kept, legacy path only |
| excluded/exhausted rejection | :903-905 | :994 | kept, legacy path only |
| nextCandidate and forbidden | :1067-1080 | :1156-1170 | kept, legacy path only; directive handover is `directiveReplacement` |
| route read argv and capability | :771-787 | :840 | kept for the legacy read |
Byte-identity on the legacy path: register.test.ts 479 of 479 unmodified, and hook-legacy-differential.test.js.

## D dependencies and discoveries
- No code from u2-u5 was needed or reused.
- Core fix found by the integration tests (commit 3): `target.agent` named an agent absent from the catalog.
- Stage 1 needs the contract state and the hook cannot derive the project key, so the core now reports it (`team admission status --launch-protocol`). This is an addition inside the allowed surfaces; the plain status is byte-unchanged.
- Project binding is first-observation: the hook compares the stamped project key with the key of the first valid directive of the session (the hook cannot derive the key; T0 finding). The strong replay protection is the attempt binding (a fresh random attempt id per launch and handover, single use).

## Open items
1. Declared review operation: the hook has no source for "role independentReview or marker kind review", so TR (task-marked reviewer) is a task marker plus a `review-*` name. A non-gentle reviewer agent (for example `team-reviewer-codex`) with no directive is therefore X7 (launched unchanged, no credit, no accounting), not denied (test `Reviewer named outside the gentle-ai set...`). The core still treats it as admission-bound when it answers. Needs a product decision or a declared fact source before activation.
2. Activation: the switch `launchProtocol` is off by default; flipping it, the plugin version bump and install, and the activation record writer are T4. `.claude-plugin/plugin.json` was not touched.
3. A failed `admission status` query is treated as a corrupt file (S2), so a task-marked reviewer is denied (X3) while the core cannot be asked at all. This is the conservative reading of "corrupt is never disabled"; a missing `kairo` binary has the same effect only for task-marked `review-*` launches under the protocol.
4. The hook trace vocabulary is unchanged (T3): linked, operational and continuity classes are not written; keep rows are `absent`, redirect rows `valid`, Gentle AI `caller_selected`.
5. hook-legacy-differential.test.js extracts fixed commits (da4056085, 62a9dd6f8) from git history into scratch and is skipped, not passed, where the history is absent. This was requested explicitly for U4; it is the only test that reads history.
6. The U4 commit also carries README, `test:router-plugin`, the one-line used-set bound in register.ts and the T0 vocabulary-scan update (the scan now allows the hook's validator mirror and still forbids register.ts). docs/cli-reference.md was not updated (outside the allowed surfaces); the help text in src/cli.js was.
7. Engram: `mem_save` was not available to this builder; the discoveries above are the content to save.

## Verification run (foreground)
- `npm test`: 4896 of 4896 pass, exit 0 (the known statusline flake did not appear).
- `npm run test:core-hook`: 19 of 19 pass (after allowing the validator mirror in the vocabulary scan).
- `node --test 'test/core-hook/*.test.js'`: 210 of 210 pass, 0 skipped.
- `claude plugin test integrations/claude-code/kairo-router` (also `npm run test:router-plugin`): 488 of 488 pass across 5 files (479 baseline plus 9 new).
- `git -C .../u2-u5 status --porcelain | wc -l`: 13.
- `ls -d $TMPDIR/core-hook-t0-* | wc -l`: 0.

Risk: item 3 (the negotiated surface is additive; `target.agent` of the directive changed to the legacy route's value, a T1-introduced contract not yet consumed by anything but the new hook path) and item 5 (activation stays off by default; the shipped hook behaves as before).
