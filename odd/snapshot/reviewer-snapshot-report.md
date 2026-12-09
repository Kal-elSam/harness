# Known-reviewer snapshot report (S114, S115)

Branch feat/core-hook-snapshot from 8d1a95378. State: SNAPSHOT_IMPLEMENTED_INACTIVE. The launch protocol stays off by default (register(on, { launchProtocol: true })), so the hook never reads the snapshot in the shipped configuration. Nothing installed, nothing activated, no merge, no push, no model, plugin 0.7.5 and ~/.claude untouched, u2-u5 untouched (13 files before and after), no T3 file touched (routing-trace.js, task-governance.js, launch-ledger schema), real ~/.harness has no reviewer-snapshots.json. Spec subsection status (to apply in the main checkout by the orchestrator): "implemented in the worktree core-hook-snapshot, inactive, not accepted".

## Commits
1. 77f72eb1f feat(core): write the kairo.reviewer-snapshot/v1 known-reviewer snapshot under a lock
2. 05c51addb feat(router): deny a known Reviewer from the core-written snapshot while the core is unreachable
3. docs commit with this report.

## Core (src/global/team/reviewer-snapshot.js)
- File: <HARNESS_HOME || HOME>/.harness/reviewer-snapshots.json = { schema, entries: { [projectKey]: entry } }, path from resolveHomeDir (same precedence as every core path).
- Entry fields exactly: schema, projectKey, roots, approvalRef ({ approvedAt, id if present }), reviewers, admissionEffective, issuedAt, expiresAt (= issuedAt + 24 h).
- Built only from readProjectStrategy (active approved team), the role catalog (seated roles with independentReview, mapped to agent names, gentle-owned actors excluded) and the admission contract plus activation record (effective = enabled and the record lists kairo.launch-directive/v1 and the hook consumer, the same test as the negotiated status). roots = the realpath of the resolved toplevel plus every `git worktree list --porcelain` entry whose project key equals this project's.
- Triggers: writeProjectStrategy with an active team (approval), admission enable, admission disable, successful negotiated route answer (readLaunchDirective, short 300 ms lock wait, never changes the answer). All best effort; a failure returns { action: 'failed' } and never changes an approval, a route answer or the CLI result.
- Write rule: only when the live entry is absent, expired or differs in content; a read or a repeated answer never changes the bytes. Never written for a project that never enabled admission (and the harness directory is not even created). Explicit disablement or a vanished contract file rewrites an existing entry with admissionEffective false and no reviewers. A corrupt contract writes nothing.
- Concurrency: exclusive lock directory <file>.lock with an owner token, stale-lock recovery after 10 s by atomic rename (a fresh lock moved by mistake is put back), release only while the token is still ours; read-modify-write under the lock; temp file plus rename publication. Expired entries of other projects are pruned at write time; unexpired ones are always kept. A corrupt file is replaced by a valid one.

## Hook (hooks/reviewer-snapshot.ts, small integration in register.ts and launch-protocol.ts)
- Consulted only when stage 2 gives X7, a task marker is present, and the core could not answer the `admission status` query at all (statusAnswered false), and the channel is not envelope_corrupt. A core that answers (disabled, corrupt, effective) never reaches it, so explicit valid disablement keeps legacy (X1).
- Location: snapshotPath(HARNESS_HOME, HOME) with `??` precedence, trailing slashes trimmed, any base that is not a plain absolute path (empty, relative, `.`/`..`/`//` segments) is unresolvable.
- Deny (new row XS, code ADMISSION_STATE_UNKNOWN, nothing launched, denied trace) only when exactly one entry matches the launch cwd (exact root or whole directory segments), the entry is valid, window at most 24 h, issued not in the future, not expired (hook clock), admissionEffective true and the agent in reviewers. Everything else is X7 with the trace reason prefix REVIEWER_SNAPSHOT_COVERAGE_INCOMPLETE (cause), also in the toast. Valid, effective, unique entry whose reviewers do not list the agent: plain X7 (coverage complete). A broken entry that claims the directory counts as a match so it makes the case ambiguous instead of letting another entry deny alone.
- review-* with a marker keeps X3, Builder and unknown roles keep continuity without credit, no accounting, no legacy route read. The hook never writes, never renews, never grants.

## Test plan item to observed effective launch (test/core-hook/reviewer-snapshot-hook.test.js, real bin/kairo.js, unmodified register.ts, recorder host, core "down" = the core process is not run)
| Case | Observed |
|---|---|
| first launch, core down, known Reviewer, current effective snapshot | denied ADMISSION_STATE_UNKNOWN XS, 0 host launches, 0 ledger rows, denied trace, no legacy route read |
| same, no snapshot file | 1 host launch unchanged, X7, REVIEWER_SNAPSHOT_COVERAGE_INCOMPLETE (unreadable), no accounting |
| review-* with marker, snapshot or not | denied X3, 0 launches |
| Builder, snapshot present / absent | 1 launch unchanged, no accounting; complete coverage / incomplete (unreadable) |
| unknown role (team-explorer) | 1 launch unchanged, X7, no denial |
| known Reviewer without task marker | 1 launch unchanged, nothing recorded as incomplete |
| other project's snapshot | 1 launch unchanged, incomplete (no_match) |
| path-prefix sibling (root is a name prefix of cwd; cwd is a name prefix of root; root with trailing slash) | 1 launch unchanged each, incomplete (no_match) |
| subdirectory of a root | denied XS |
| expired | denied at +23 h, 1 launch unchanged at +24 h 1 min (incomplete expired); file bytes untouched by the hook |
| window over 24 h, issued in the future, key mismatch, wrong entry schema, reviewers not a list | 1 launch unchanged each, incomplete (invalid_entry / issued_in_the_future) |
| corrupt file: not JSON, wrong schema, entries list, array, empty; directory where the file belongs | 1 launch unchanged each, incomplete (malformed / unreadable) |
| ambiguous roots: same root in two entries, nested root, broken entry claiming the directory | 1 launch unchanged each, incomplete (ambiguous_roots) |
| admissionEffective false (after core disable) | 1 launch unchanged, incomplete (admission_not_effective) |
| contract disabled, stale snapshot still effective, route down but status answers | 1 launch unchanged, snapshot not consulted (X1 legacy) |
| core reachable | no XS denial, one negotiated query |
| unknown worktree (linked worktree created after the write) | 1 launch unchanged, incomplete (no_match), no accounting; after the next core answer lists the root: denied XS |
| HARNESS_HOME precedence | file only under HOME while HARNESS_HOME set: launched, incomplete (unreadable); HARNESS_HOME unset: reads HOME, denied; empty HARNESS_HOME and relative HOME: launched, incomplete; hook path equals the core path for every plain absolute base |

Core tests (test/core-hook/reviewer-snapshot-core.test.js, 17): exact fields, roots with a linked worktree, Builder-only team and no activation record, never written without enablement, disable invalidation and re-enable, approval change and unchanged bytes on a repeat, expiry renewal only by a core write, other projects kept, corrupt contract, eight concurrent writer processes lose no entry (RED proof: with the lock disabled the test fails), stale and live lock, write failure never throws, approval/enable/disable/route triggers. Hook TS unit tests: hooks/reviewer-snapshot.test.ts (6).

RED evidence: core tests failed with the module absent (import error); hook integrated tests failed 16 of 20 against the previous hook (git stash of integrations/); the concurrency test failed with the lock bypassed and passes with it. Note: the core module was written before its tests were run, so RED for the core is "module absent" plus the lock-bypass mutation, not a failing behavior test on a prior implementation.

## Verification (foreground)
- npm test: 4940 tests, 4938 pass, 2 fail (test/readonly-codex-sandbox.test.js:36 known load flakes); rerun of readonly-codex and readonly-claude files alone: 10 pass, 0 fail.
- npm run test:core-hook: 19 of 19.
- node --test 'test/core-hook/*.test.js': 254 of 254, 0 skipped.
- claude plugin test integrations/claude-code/kairo-router: 494 of 494 (488 at T2 plus 6 new tests in hooks/reviewer-snapshot.test.ts).
- u2-u5 porcelain lines: 13. core-hook-t0-* scratch directories left: 0. Real ~/.harness/reviewer-snapshots.json: absent before and after.

## Open items
1. Real plugin sandbox is not exercised: the tests use a stub where env.get returns HARNESS_HOME and HOME and fs.read can read the scratch snapshot. Whether the real host lets the hook read HARNESS_HOME when it is outside HOME is unproven (T0-style feasibility item before activation).
2. The incomplete-coverage marker is the prefix of routingDecision.reason (free text) because the trace schema is T3 and untouched; a coded trace value needs T3.
3. No activation-record writer exists yet (T4), so admissionEffective is false in real projects until it does; a negotiated route answer picks the change up afterwards.
4. Decision for Sam: an expired entry is renewed by the next successful core route answer (fresh core evidence, never by a read). Without that an unchanged project would lose coverage 24 h after its last content change. Say if you want strict "content change only".
5. `kairo team route --launch-protocol` is no longer strictly read-only (it may write the snapshot). Help text updated; docs/cli-reference.md and the plugin version are outside the allowed surfaces and untouched.
6. The hook matches the session cwd (register's `cwd`), without realpath: a cwd reached through a symlink does not match the realpath roots and falls to X7 incomplete. Windows paths are not supported by the hook's path rules.
7. Route-answer refresh waits at most 300 ms for the lock (the hook gives the route 2 s); under contention it reports busy and a later answer writes. Stale-lock recovery has a tiny residual race window, mitigated by the move-back check and owner token.
8. The snapshot is consulted only when the status query also fails; a route that fails while the status answers follows the existing S1 to S7 rows unchanged.
