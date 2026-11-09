# Core-hook T0 report (S111 section 4)

Verdict: T0_PASS

Scope: experimental, isolated harness only. Base 62a9dd6f8 on branch feat/core-hook-t0. No product source changed, no model called, no Kairo command against the real HOME, no global install, no push, no merge. The core does not yet implement `decideLaunch` or `kairo.launch-directive/v1`; nothing here claims that it does. The only simulated directive is `test/core-hook-t0/fixture-launch-directive-v1.json` (FIXTURE, first key `_fixture`), used only to test schema representability. It is not proof of enforcement.

Run: `node --test test/core-hook-t0/` gave 19 tests, 19 pass, 0 fail, 0 skipped (about 7.3 s).

Setup note: the worktree had no node_modules and the core cannot start without `@clack/prompts`. I ran `pnpm install --frozen-lockfile --ignore-scripts` inside this worktree only (the repo has pnpm-lock.yaml and no package-lock.json, so `npm ci` was not applicable). `node_modules` is gitignored.

Node 22.23 treats a directory argument to `node --test` as a module path, so `test/core-hook-t0/index.js` imports every test file. Each file also runs alone.

## Per-item status

| Item | Status |
|---|---|
| 1. Isolated harness invoking the real core, no models | PASS |
| 2. Capture stdout, stderr and exit codes without touching the active checkouts | PASS |
| 3. Scenarios D2 and D6 | PASS (both observed; differences from target rows listed below) |
| 4. Canonical root, HARNESS_HOME, commondir, project identity | PASS for the core derivation; PARTIAL for hook-side computation (see item 4) |
| 5. Schema can carry protocolVersion, stamps and activation without accidental credit | PARTIAL (contract file yes, trace and ledger no) |
| P12g / S111 credit consumer check | PASS (no consumer grants credit from that state alone) |
| Hook side (register.ts under node) | PASS (loads unmodified with a resolver and stubs) |

## Item 1 and 2: harness and isolation

`test/core-hook-t0/harness.js` spawns `bin/kairo.js` of this worktree with `child_process.spawnSync` (`runCore`). The child environment is built from nothing but `PATH`, `HOME`, `HARNESS_HOME`, `TMPDIR` and two git-config guards, all pointing into a fresh `mktemp -d` scratch root. The harness throws if scratch lies inside the worktree. Each project fixture is a git repository in scratch, created with the product's own `writeProjectStrategy` and `appendLaunchRecord` using the scratch home. Nothing in scratch is deleted.

Captured per run: stdout, stderr, exit status, signal, and the last stdout line parsed as JSON. Observed (test "item 1-2"): `team route` without a role exits 1 with `{"decision":"ERROR","code":"missing_role",...}`; a non-repository cwd exits non-zero with a "Git repository" message; the derived contract path lies under the scratch HARNESS_HOME.

Active checkouts: `guard.js` snapshots, before and after every test file, `git status --porcelain`, `HEAD` and a SHA-256 over `git diff HEAD --binary` plus the bytes of every untracked file, for both checkouts. All guards passed.
- main `/Users/kal-el/Desktop/agentic-harness`: status after the run is `?? integrations/claude-code/kairo-router/tsconfig.json`, which was already there at the start.
- u2-u5: `git status --porcelain | wc -l` is 13 before and after.

## Item 3: D2 and D6 observed through `team route` (the real entry point)

All cases use the hook's literal argv (`--host claude-code`, plus `--task-id=task-1 --admission-contract 1` when linked). Team: Builder on codex, Reviewer on claude.

D2 (unlinked or absent identity, no qualified alternative, original not restricted). Pool for Reviewer is only claude.
- Observed: `{"decision":"ROUTED","role":"Reviewer","provider":"claude",... "independence":"independent","effort":"high",...}`, exit 0, empty stderr.
- Same answer with the contract file absent and with it active. With `--task-id=no-such-task --admission-contract 1` (absent identity) the decision and provider are the same.
- With no task there is no `excludedProviders` and no `admissionContract` field.
- Matches the target row: the original is kept (continuity).
- Hook consumption (stub host, real answer): `{"passedThrough":{... "description":"Reviewer · son-a (claude) — r" ...}}`. The launch continues. A toast says the routed model has no Agent-tool alias.

D6 (linked Reviewer, active contract, none qualified or all excluded). Both codex and claude wrote for task-1.
- Observed: `{"decision":"WAIT_FOR_INDEPENDENT_REVIEW","role":"Reviewer","provider":null,"model":null,...,"why":"Independent review of task task-1 has no eligible provider: claude, codex wrote for it.","excludedProviders":["claude","codex"],"taskId":"task-1","admissionContract":"active","exhaustedProviders":[],...}`, exit 0.
- Hook consumption: `{"deny":"Kairo admission denied this launch (WAIT_FOR_INDEPENDENT_REVIEW): Independent review of task task-1 has no eligible provider: claude, codex wrote for it."}`.
- Variants observed. Only the original provider qualifies and it wrote: WAIT with `excludedProviders:["codex"]`. A qualified independent provider exists: ROUTED to claude with `excludedProviders:["codex"]`. Contract inactive: ROUTED, no exclusion list.

Observed differences from the V2.2 target rows (recorded, not T0 failures):
1. The core answers a route object, not a directive. No `protocolVersion`, `stamps`, `reasonCode` or `kairo.launch-directive/v1` key appears in either answer (asserted).
2. The deny shape is created by the hook from `decision === WAIT_FOR_INDEPENDENT_REVIEW`. The core does not issue a deny.
3. D6 uses a route-level wait for exclusion; "all S5-excluded" and "none qualified" are not distinguished by the current core in the answer (both give WAIT with the exclusion list).
4. `--agent team-reviewer-claude` is an unknown agent in the fixture catalog (`unknown_agent`); `team-reviewer-codex` resolves, as the existing seam test uses. This is an observation of the fixture catalog, not a difference of the protocol.

## Item 4: canonical root, HARNESS_HOME, commondir, identity

Derivation (all observed through `team admission status --json` and re-derived independently in `identity.test.js`):
- `resolveHomeDir`: `HARNESS_HOME ?? os.homedir()` (src/global/paths.js:6). Contract path is `<home>/.harness/sessions/<key>/admission-contract.json`; `admissionContractPath` is src/global/team/admission-contract.js:23 on top of `launchLedgerPath` (launch-ledger.js:22).
- `<key>` is `projectKeyForPath` (src/global/next/project-key.js:56): `realpath` (with walk-up when the leaf is missing, :10), then for a linked worktree the `.git` file's `gitdir:` plus `commondir`, then its parent directory (:36), then `realpath`, lower-case, SHA-256, first 16 hex digits.
- The core separately resolves the git root with `git rev-parse --show-toplevel` plus `realpath` (src/global/architect/architect-store.js:50) and feeds that root to the key.

Observed results (one scratch repo, one HARNESS_HOME):
- Main checkout, a symlink to it, and a subdirectory of it all returned the same path, key `3a70e7e8fb84aa54` in the probe run.
- A linked worktree (`.git` is a file `gitdir: .../.git/worktrees/...`) returned the same path as the main checkout. Its realpath is different from the main checkout's.
- A pure node:fs/node:crypto re-derivation (no product code) produced the identical path in every case.
- Without HARNESS_HOME the core uses the scratch HOME; with it, HARNESS_HOME wins. A different project root gives a different key.
- A cwd approximation is unsafe, as the spec said: hashing the linked worktree's realpath gives another key (asserted), so the hook would read the wrong file. For the main checkout both agree.
- Tasks are scoped differently from the ledger. A task registered under the main checkout's `.ai/tasks` is `linked` from the main checkout and `not_found` (`task_not_linked`) from a linked worktree, although the ledger and contract path are shared through commondir. Relevant to T1: a linked worktree needs its own Architect task record.

Could the plugin hook compute or read the path? Evidence from `integrations/claude-code/kairo-router/hooks/register.ts` (the file is under `hooks/`; there is no `src/` directory). The imports are `claude-code`, `./pane` and `../types`. The only host effects used are `$.fs.read` (text read, register.ts:243, :251, :740, :1024), `$.env.get`, `$.process.run`, `$.process.spawn`, `$.clock.now`, `$.session.*`, `$.ui.*`. Result:
- The hook has `fs.read`, so it can read a file once it knows the absolute path.
- It has no `realpath`, `stat` or directory API, no `node:crypto` import and no `node:path` import. `globalThis.crypto.randomUUID` is the only crypto use (register.ts:729). `crypto.subtle.digest` inside the sandbox is unverified.
- The commondir step is possible with `fs.read` on `.git` and `commondir`, but symlinks cannot be resolved without a `realpath` or a process.
- So an independent reimplementation in the hook is not provable without a host `realpath` capability. What is proven: the core reports the exact path (`team admission status --json` returns `path`), and the hook already runs `kairo` through `process.run`, so reading the path through the core (or having the core embed the activation state in its answer) is feasible. This is the fallback to put to the user before T2.

## Item 5: protocolVersion, stamps and activation record

Observed with the fixture's protocolVersion, stamps (projectKey, sessionId, issuedAt, expiresAt) and activation record:
- Admission contract file (`kairo.admission-contract/v1`): extra keys persist beside the v1 record without a schema change; the reader (admission-contract.js:30 onwards) returns the same `state:"active"` JSON as without them and surfaces none of them. `schema` and `contract` are strict (admission-contract.js:34-35): `contract: 2`, another `schema`, or `enabled: "yes"` make the file `invalid` (status exit 1). So the protocol version cannot ride in `schema` or `contract` without invalidating the file. An activation record cannot activate anything by itself: `enabled:false` plus an active activation record stays `inactive`. Verdict: representable additively, but no reader exposes the extra fields, so T1 must add a reader.
- Routing trace (`kairo.routing-trace/v2`, routing-trace.js:98): rows are rebuilt from explicit fields only. A payload carrying protocolVersion, stamps, activation, projectKey and sessionId was recorded and all of them were dropped. Verdict: not representable without a trace-schema change (consistent with T3 in the spec).
- Launch ledger (launch-ledger.js:98): the row is also built from explicit fields; the same fields were dropped. Not representable without a ledger change.
- Credit: with the contract file carrying the stamps and an active activation, a writer by codex, a linked, valid, governed Reviewer trace row on claude and a linked Reviewer ledger row, `team task-state` returned `WAIT_FOR_INDEPENDENT_REVIEW` with reasons including `review_not_completed` and `no_bound_verdict`, not `REVIEWED_PENDING_PROVENANCE`. The route for the same task still excluded only codex. A declaration or a stamp earned no credit.

## P12g credit consumer check (S111 section 3)

Terms. The vocabulary `ROUTED_LINKED` and `governed-provisional` does not exist in the product code at 62a9dd6f8 (static scan of src, bin and the hook: no matches). The current equivalents are the trace field `governance:"governed"` (set at routing-trace.js:62), linked rows (`taskIdStatus:"linked"`), `routingDecision.kind:"valid"`, and the state `REVIEWED_PENDING_PROVENANCE`.

Findings:
- No file reads a trace row's `.governance` as data. The only occurrence is the producer, routing-trace.js:62. Scanned all non-test files in src, bin and the plugin hooks (test asserts it).
- `task-authorship.js` only denies ("It can only deny", line 2), reads no `governance`.
- `task-governance.js` has a single success return (line 139). It needs a completed outcome, a bound pass verdict with an active, admitted admission, an enforced valid launch, a non-excluded single review provider and an `active` stamp. A stamp is explicitly never credit (line 134).
- Dynamic test above: a governed, linked Reviewer row with every protocol field gets no credit.
- Verdict PASS: no consumer grants credit from that state alone. No implementation blocker found.

## Hook side

The spec said register.ts does not load under plain node. With a minimal resolver (`hook-loader/resolve.mjs`: maps `claude-code` to a stub and adds `.ts` to extensionless relative imports) and a three-function stub (`claude-code-stub.mjs`: atom, read, update), the UNMODIFIED register.ts loads under `node --experimental-strip-types --no-warnings --import register-loader.mjs`. `hook-runner.mjs` registers it against a fake `on`, runs `session.start` and one `tool.call` Agent launch through the matching handlers, and serves a captured real core answer to `process.run`. Results: D6 answer gives the deny above; D2 answer lets the launch continue. This proves loadability and answer consumption only: the host object is a stub, and the V2.2 protocol is not implemented. The fallback in the spec (core answers generated to a file that plugin tests read) was not needed, though the same captured-answer idea is what the runner uses.

## Scratch paths (not deleted)

Each test run creates new directories named `core-hook-t0-<label>-XXXXXX` under `/private/var/folders/31/6ktd_ddd0_76x3x8mdyhsmw40000gn/T/`. Examples from the final probes: `.../core-hook-t0-p4d2-FP9rTH`, `.../core-hook-t0-p4d6-h3kvdA`, `.../core-hook-t0-id-xFarBP`, `.../core-hook-t0-probe-xGLbWT`. A hook probe left `/var/folders/31/6ktd_ddd0_76x3x8mdyhsmw40000gn/T/tmp.Aot9tMJ4XV`. After review they can be removed with `rm -rf /private/var/folders/31/6ktd_ddd0_76x3x8mdyhsmw40000gn/T/core-hook-t0-*` (not done by the harness). The scratchpad probe scripts live in `/private/tmp/claude-501/-Users-kal-el-Desktop-agentic-harness/26751f8a-b619-4c65-bf81-b10fb66fc9a8/scratchpad/`.

## Open items for the user

1. `npm test` globs `test/**/*.js`, so these harness tests (and `index.js`, which re-imports them) would run inside the product suite and spawn the core. Decide whether to move them under a name outside the glob or keep them as an explicit experiment before any merge. T0 is not merged.
2. The hook cannot reproduce the project key alone (no `realpath`, no crypto import). Decide before T2 how the hook learns the activation state: from the core's answer or through a core command.
3. The trace and ledger schemas drop protocolVersion and stamps. T3 must add fields and readers; the contract file already tolerates them.
4. A linked worktree does not see tasks registered in the main checkout (identity is per git toplevel, ledger per commondir). Decide whether T1 should handle that.
5. The spec places register.ts at `integrations/claude-code/kairo-router/src/register.ts`; the real path is `.../hooks/register.ts`.
