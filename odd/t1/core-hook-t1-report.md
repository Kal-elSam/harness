# Core-hook T1 report (S112)

Branch feat/core-hook-t1, base 748c243f0 (T0 harness on 62a9dd6f8). Worktree agentic-harness-worktrees/core-hook-t1. No hook, plugin or register.ts file touched. No model called, nothing installed, admission not activated, no merge, no push, no Kairo command against the real HOME. All scratch lives under mktemp dirs outside the worktree; none deleted.

Commits (each its own unit): U1 harness separation, U2 task identity via commondir, U3+U4 decideLaunch and kairo.launch-directive/v1, U3 wiring of team exec and the service route, U5 legacy pins and the CLI patch. This report is added to the last commit.

## The three S112 questions

1. Does the core produce correctly every directive of the matrix? Yes for the rows the core owns: P3 to P16 including P12g and P13a, each driven through the real core in a child process over real scratch state (22 row cases, 16 attempt-kind cases, 4 envelopes), plus P8 through real-core fault injection (see open item 3 for why). P1 is the explicit `contract_inactive` envelope. P2 and X1 to X7 are hook-side (T2) and are not core rows. Every directive passes the core's own schema validator, and 10 mutations of a real directive fail it.
2. Do legacy consumers keep working unchanged? Yes. Without explicit negotiation (`--launch-protocol` absent) no new code path runs. Differential against base 62a9dd6f8, 270 command and state combinations (15 route-family commands x 5 contract states x with and without exhaustion markers x 2 teams): stdout, stderr and exit code identical in 270 of 270. Committed pins: test/core-hook/legacy-compat.test.js. One deliberate exception, see U2: a linked worktree now sees tasks registered in the main checkout.
3. Which exact integration does T2 need? See "T2 integration contract" below.

## U1 harness separation (S112 2C)
`npm test` and `npm run test:cool` now list explicit globs (`test/*.js`, `test/*.mjs`, `test/*.cjs`, `test/helpers/**/*.js`, `test/core-hook/**/*.js`). Resolved by `fs.globSync`: 445 files, versus 456 under the old glob; the 11 missing files are exactly `test/core-hook-t0/**`. `npm run test:core-hook` runs the T0 harness (19 of 19). test/core-hook/test-separation.test.js pins both facts. T0 tests were kept. Two T0 tests that recorded pre-T1 observations were updated: the pre-U2 gap (task not_found from a linked worktree) and the P12g scan, which now allows the new vocabulary (ROUTED_LINKED, governed-provisional) only inside src/global/team/launch-decision.js and still forbids any other consumer.

## U2 task identity via commondir (S112 2B)
Cause: Architect records live in `<git toplevel>/.ai/tasks`, so a task opened in the main checkout was `not_found` from a linked worktree, while the ledger and the admission contract already shared the commondir key. RED observed first: 5 of 7 new tests failed before the change.
Fix: `canonicalTaskRoot(projectRoot)` in src/global/architect/architect-store.js maps a real linked worktree (`.git` file, gitdir with `commondir`, pointing at a `.git` directory) to the main checkout; everything else keeps its root. `readCanonicalTaskRecord` is the default reader of task identity (resolveTaskIdentity) and of the authorship reader (readTaskAuthorship); `team task open` registers in the canonical root. Test `derivation` asserts the canonical root has the same `projectKeyForPath` as the linked worktree, so task identity and ledger evidence use one project.
Compatibility choice (no migration, no silent merge): read order is canonical record first; only when the canonical root has no such task, a record that an older release wrote in the worktree's own `.ai/tasks` is still read there. A corrupt record in the canonical root is an error (unreadable), never a fallback. A worktree-local legacy record is not visible from the main checkout and is never copied. Tests: correlation (main to worktree, worktree to main and to a second worktree, symlinked path), isolation (two repositories and their worktrees never see each other's tasks), legacy read (worktree-only record stays readable there, not merged; canonical wins over a corrupt shadow record). Existing records were not touched.
Behavior change to flag: tasks opened from a linked worktree after this commit land in the main checkout's `.ai/tasks`.

## U3 and U4 decideLaunch and the directive
New module src/global/team/launch-decision.js. `parseLaunchFacts` keeps exactly the declared facts (role, agent, originalProvider, model, sessionId, task id and kind, attemptKind, handover facts, cached restrictions) and drops every other key, so the core depends on no hook-invented field (criterion 4; test `invented hook fields are ignored` shows a directive with forged credit, decision, sets and identity equals the plain one). `collectLaunchEvidence` reads each source once, with a typed state: contract (with activation record), exhaustion markers (ok or unreadable), task identity (linked, task_unreadable, unlinked), qualification (the shared scorer over one routing snapshot; ok or failed), restrictions (markers, declared cached restrictions that can only restrict, request-local handover restriction). `decideLaunch` is a pure ordered matrix over that snapshot. `buildDirective` stamps projectKey, sessionId (echoed from the declared fact), protocolVersion, issuedAt and expiresAt (5 minutes); `validateLaunchDirective` is the closed schema and the only list of valid combinations.
Directive fields: schema, row, action, target (redirect only), reasonCode (closed list of 12), identity, qualification (qualified, S5-excluded, eligible), restrictions (exhaustion read state; each restriction with source marker, cached or attempt and a verified flag), credit {selection, independence}, routing {ledger, trace} (the operational class, apart from credit), traceClass, attempt {kind, replacementAllowed}, activation, id, stamps.
Negotiation: `team route --launch-protocol kairo.launch-directive/v1[,...] --launch-facts JSON` (the CLI parser patch is a separate file, see open item 1). Answers: a directive, or `kairo.launch-envelope/v1` with state `contract_inactive` (disabled, absent, or configured_not_effective with pendingConsumers), `contract_corrupt` (invalid file, never inactive) or `protocol_unsupported`; an invalid request is a typed error, exit 1 (`invalid_launch_facts`), never inactive and never a directive. An old core rejects the flag with `Unknown option` (observed), which the spec classes as H3.
Wiring, only when negotiated: readTeamRoute (and runTeamRouteCli, printing the directive alone), `team exec` (deny before spawn; redirect launches the target; contract_inactive keeps the legacy gate; corrupt or unsupported refuses a task-marked launch; a capacity handover is a new decision with attempt kind handover and no replacement when `replacementAllowed` is false or the answer is keep), and routeProjectExecution (the directive is the decision; the service candidate is used only if it equals the allowed provider, else wait).
Handover: attempt kind changes inputs, never rules (16 cases: P12, P10, P14, P15 x initial, handover, fallback, retry reach the same row). Reviewers (admission-bound or independentReview role) on a handover attempt get `replacementAllowed: false`. A capacity-class handover adds the failed provider as a request-local restriction (source attempt); it can only restrict.
Activation: the core reads the activation record (`activation: {protocolVersions, consumers}`) from the same contract file in the same single read, additively; the v1 reader and `team admission status` never surface it (pinned). Effective means the file is enabled and the record lists V1 and the hook. Writing the record after the coordinated gate is T4; T1 only reads it, so tests write the record with the file. 2A: normal flow carries activation in the directive; no second status query.


## U5 per-row coverage

Every directive below was produced by the real decideLaunch through the real `team route` function in a child process (`test/core-hook/directive-runner.mjs`, isolated HOME, HARNESS_HOME and TMPDIR), over state written by product writers. Test file: test/core-hook/launch-matrix.test.js (title shown), fault tests in test/core-hook/evidence-faults.test.js. RED note: the spec asked for RED first; the matrix tests were written after the module because T0 already pinned the absence of any directive (d2-d6.test.js asserts no directive keys on the legacy answer); the U2 RED was observed separately.

| Row | Test | Observed |
|---|---|---|
| P3 | `P3: gentle actor, original provider confirmed-exhausted` | deny WAIT_FOR_AVAILABLE_PROVIDER | sel none, ind none | denied | - |
| P4 | `P4: gentle actor without a task marker` | keep GENTLE_NAME_CLAIM | sel none, ind none | legacy | - |
| P4 | `P4: review-* actor whose task identity is UNLINKED (not found)` | keep GENTLE_NAME_CLAIM | sel none, ind none | legacy | - |
| P5 | `P5: review-* actor, task identity unreadable (corrupt record)` | deny ADMISSION_UNAVAILABLE | sel none, ind none | denied | - |
| P5 | `P5: declared review operation, task identity unreadable` | deny ADMISSION_UNAVAILABLE | sel none, ind none | denied | - |
| P6 | `P6: linked Reviewer, explicit model the core cannot map` | deny MODEL_UNREPRESENTABLE | sel none, ind none | denied | - |
| P7 | `P7: non-linked Builder, explicit model the core cannot map` | keep MODEL_UNREPRESENTABLE | sel none, ind none | continuity | - |
| P9 | `P9: linked Reviewer, scorer failed (stale routing inputs)` | deny ELIGIBILITY_FAILURE | sel none, ind none | denied | - |
| P10 | `P10: linked Reviewer, every qualified provider wrote for the task` | deny WAIT_FOR_INDEPENDENT_REVIEW | sel none, ind none | denied | - |
| P10 | `P10: mixed sets: all qualified S5-excluded and one exhausted gives P10 before P11` | deny WAIT_FOR_INDEPENDENT_REVIEW | sel none, ind none | denied | - |
| P10 | `P10: gentle review actor whose original provider wrote for the task` | deny WAIT_FOR_INDEPENDENT_REVIEW | sel none, ind none | denied | - |
| P11 | `P11: linked Reviewer, eligible empty because the only qualified provider is exhausted` | deny WAIT_FOR_AVAILABLE_PROVIDER | sel none, ind none | denied | - |
| P11 | `P11: mixed sets: S5-excluded codex plus exhausted claude` | deny WAIT_FOR_AVAILABLE_PROVIDER | sel none, ind none | denied | - |
| P12g | `P12g: gentle review actor, original eligible: keep, never redirect, no credit (S20)` | keep ROUTED_LINKED | sel none, ind none | governed-provisional | - |
| P12 | `P12: linked Reviewer redirected to the independent provider, provisional capped credit` | redirect ROUTED_LINKED | sel provisional, ind provisional | governed-provisional | claude/sonnet |
| P12 | `P12: Builder role with a review marker kind and a linked task is admission-bound` | redirect ROUTED_LINKED | sel provisional, ind provisional | governed-provisional | claude/sonnet |
| P13 | `P13: non-linked, exhaustion source unreadable: keep, no redirect` | keep EXHAUSTION_UNKNOWN | sel none, ind none | continuity | - |
| P13a | `P13a: non-linked, source unreadable, known restriction on the original: deny` | deny WAIT_FOR_AVAILABLE_PROVIDER | sel none, ind none | denied | - |
| P14 | `P14: non-linked Builder routed operationally, no credit` | redirect ROUTED_OPERATIONAL | sel none, ind none | operational | codex/sol |
| P14 | `P14: non-linked Builder whose original provider is exhausted is redirected` | redirect ROUTED_OPERATIONAL | sel none, ind none | operational | claude/sonnet |
| P15 | `P15: non-linked, scorer unavailable, original healthy: keep` | keep CONTINUITY_KEEP | sel none, ind none | continuity | - |
| P16 | `P16: non-linked, scorer unavailable, original exhausted: deny` | deny WAIT_FOR_AVAILABLE_PROVIDER | sel none, ind none | denied | - || P8 | `P8: linked Reviewer, exhaustion source unreadable...` (evidence-faults) | deny ADMISSION_UNAVAILABLE, exhaustionRead unreadable, credit none |
| P8 | `P8 per required provider (V2.1 hole 1)` | deny with a cached restriction on codex: claude is not shown available |
| P1 | `P1 and the envelopes` | contract_inactive: disabled, configured_not_effective (pendingConsumers hook, team-exec, service-route), partial consumers |
| P2 support | same test | contract_corrupt (not json, unknown_schema), protocol_unsupported, invalid request exit 1 |

Also asserted: P5 precedes P8 (unreadable identity with unreadable source gives P5); mixed sets give P10 before P11; only P12 carries credit (provisional, both fields) and no directive carries credit above provisional; operational and continuity rows carry no evidence class; target appears on redirect only.

Evidence fault injection: 48 cases (4 launch kinds x 6 readers x with and without a known restriction): exhaustion, authorship, contract, run records, manual picks, strategy. No case yields permission or credit; an unreadable contract is `contract_corrupt`, never inactive; a restricted original is never kept. A case with every reader failing denies.

## Criteria S112 (1 to 6)

| # | Criterion | Result | Evidence |
|---|---|---|---|
| 1 | Each valid input yields one directive per the matrix | PASS | 22 row cases plus 16 attempt cases, each one row, schema-validated |
| 2 | Evidence and qualification errors give no implicit permission | PASS | 48 fault cases, P5, P8, P9, P13, P13a, P16 rows |
| 3 | Directive separates operational routing from credit | PASS | `routing` {ledger, trace} apart from `credit`; test `routing class and credit are separate fields`; only P12 credits |
| 4 | Core does not depend on hook-invented fields | PASS | parseLaunchFacts whitelist; invented-fields test; task identity read by the core even when declared linked |
| 5 | Harness runs the real core and real answers, not duplicated fixtures | PASS with one stated limit | child process runs the real core function; only the argv parser of src/cli.js is mirrored by directive-runner.mjs because cli.js is outside the T1 surfaces; the patch was applied in a scratch copy and bin/kairo.js answered a real directive (observed) |
| 6 | Legacy routes keep compatibility | PASS | 270 of 270 identical vs base 62a9dd6f8 (not committed: reads git history); pins in legacy-compat.test.js; the one deliberate change is U2 |

## T2 integration contract (exact)

CLI flags, to land in src/cli.js (patch: odd/t1/cli-wiring.patch, `git apply --check` passes; T1 could not edit src/cli.js, see open item 1): `--launch-protocol VERSIONS` for `team route` and `team exec`, `--launch-facts JSON` for `team route`.
Hook call (replaces the argv built at integrations/claude-code/kairo-router/hooks/register.ts:773-777): `kairo team route --agent NAME --cwd C --json --host claude-code --launch-protocol kairo.launch-directive/v1 --launch-facts '{"originalProvider":...,"model":...,"sessionId":...,"task":{"id":...,"kind":...},"attemptKind":...,"handover":{...},"cachedRestrictions":[...]}'`. The hook declares facts only; every other key is ignored.
Envelope states, to classify per H1 to H7: stdout JSON with `schema: kairo.launch-directive/v1` (H7), or `schema: kairo.launch-envelope/v1` with `state` contract_inactive (H6, P1 legacy), contract_corrupt (H5), protocol_unsupported (H3); any other exit, timeout, parse failure or schema failure is H1 or H2 and goes to P2, X1 to X7. A non-zero exit with `{"decision":"ERROR","code":"invalid_launch_facts"}` is H1.
Hook sites the directive replaces (anchors read at the committed D base in this worktree, register.ts line numbers): route read and capability argv 771-787; `explicitModelVerdict` 53 and its use at ~892 (core P6/P7); `admissionRefusal` 861 and its call at ~914; the selected-provider excluded or exhausted rejection ~926-945; `nextCandidate` 1069 and the replacement at ~1091 (handover: use `attempt.replacementAllowed` and a new decision with attemptKind handover); the pacing downgrade 84 and ~908; `claudeModelAlias` 48 and its use at ~800 (use `target.model` from the directive); the gentle-owned bypass 8 and ~736-740 (core P3, P4, P12g). The 13 uncommitted u2-u5 files were not applied; no idea from them was reused.
Applicator (T2): `deny` denies; `keep` returns the launch unchanged; `redirect` rewrites to `target` {provider, model, agent, effort}; ledger and trace classes come from `routing.ledger` and `traceClass`; the cached restriction sent back is built from `restrictions.confirmed` entries with `source: marker` (their `expiresAt` is the core's); sessionId and projectKey in `stamps` are the cache binding for rows X4 and X5.
Not yet in the core (T3): trace and ledger vocabulary (operational, continuity, governed-provisional rows) and the authorship reader split. Exec still records its launch row as before.

## Open items

1. src/cli.js is outside the allowed surfaces (the task lists `src/cli/`, which does not exist; the parser is the file src/cli.js). Parser lines and help text were not committed; apply odd/t1/cli-wiring.patch when authorized (it has no help-text edit; add one line to the `team route` help). Until then the child-process entry mirrors the parser.
2. Coordinated activation (T4): nothing writes the activation record yet. Without it the core answers `contract_inactive` with `configured_not_effective`, so activation stays impossible by design.
3. P8 is reachable on a real filesystem only through the injected reader, because the exhaustion read and the scorer's launch-ledger read use the same file; the real-core fault test uses the `launchReaders` dependency of the same function the CLI calls.
4. The service route accepts a redirect only when its own legacy candidate equals the directive target; a mismatch waits (restricts only). A single shared scorer for the service is T2/T4 work.
5. Exec records `routingDecision.kind: caller_selected` for V1 launches; the trace vocabulary change is T3.
6. Qualification for a Reviewer in a team that also seats a Builder yields one provider (the resolver's team-wide independence rule is still in force until slice T4 of the earlier plan lands), so P12 redirect, P10 and P11 are exercised on a Reviewer-only team.
7. A declared `task.kind: review` on a Builder launch makes it admission-bound and eligible for provisional credit on P12 (as specified); computeTaskState still decides actual credit from core evidence.
8. Directive expiry is a fixed 5 minutes (DIRECTIVE_TTL_MS); the spec does not fix a value. Product decision if a different TTL is wanted.
9. U2 changes where new tasks are written when `team task open` runs in a linked worktree (canonical root).
10. Scratch directories (not deleted) match `core-hook-t0-*` under the system temp dir, plus /tmp/x/{base,applied,clip} and /tmp/x/*.mjs probes from this session.

## Verification run (foreground)
- `npm test`: tests 4810, pass 4810, fail 0, exit 0 (about 247 s). No pre-existing failure appeared, statusline.test.js included.
- `npm run test:core-hook`: 19 of 19 pass.
- `git -C .../u2-u5 status --porcelain | wc -l`: 13 (unchanged).
- Focused: test/core-hook/ all pass (separation 3, task identity 7, launch matrix 47, evidence faults 53, exec V1 6, service V1 6, legacy pins 4).
Risk: item 3 (the new negotiated surface is additive; U2 changes the default reader of task identity, shared by route, exec, task-state and authorship) and item 6 mitigated by the tests above.
