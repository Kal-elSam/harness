# Known limitations

Public Preview, not yet published. These are known and accepted for the Preview. Each item comes from the independent review of the Preview candidate; the ID in parentheses is the review finding (unit and finding number). The owner accepted them as not blocking the Preview.

## Environment

- Tested with codex-cli 0.175.0 only. A governed Codex launch passes `-c agents.enabled=false` and `--disable multi_agent_v2` with no version check. A Codex release that rejects either setting would fail every governed Builder and Reviewer launch at startup. Workaround: stay on 0.175.0 and report the failing version. (unit 3 R4-003)
- Windows is not covered by the test isolation guard. The guard that refuses an empty `node --test` selection reads the parent command line from `/proc` or `ps`; with neither, it stays silent. Contributors on Windows must pass explicit test files. (unit 1 R4-001, R4-002)
- The managed runtime commands (`kairo runtime ...`) were validated in isolated temporary homes. The route that delivers the packed archive and receipt to users after publication is not decided yet.
- `kairo uninstall` acts on the agent-global setup only (managed sections, `~/.harness/state.json`, `~/.harness/components/`, `~/.harness/core/`). It does not undo the managed runtime (`~/.harness/managed/`, the Claude plugin registration, the owned wrappers); `kairo runtime rollback` does. The code enforces no order between them. Rollback first is the safer order: see the [quickstart](quickstart.md#roll-back-and-uninstall). Confirm with `kairo runtime status`.

## Recovery

- Rollback and recovery act only from the project directory the transaction was made for. From another directory they are refused. Run them from the install project.
- A journal written before the project binding existed is refused and needs a manual reconcile (see below).
- `kairo runtime detect` can list a Claude agent wrapper as a fixed-model launcher when its text only mentions a host name (for example `claude-code`) next to a word like `if`. It stays a `candidate`. Nothing is retired unless you name it with `--retire-wrapper NAME`. (unit 2 R2-002)
- Comment placement in `managed-runtime.js` and an import placed inside a test file header comment. No user effect. (unit 2 R2-006, R2-007)

### Recovery: needs-reconcile journals

When recovery cannot safely finish an undo, the journal is marked `needs-reconcile`. Kairo never repeats the undo automatically and plans nothing new until you reconcile it. `kairo runtime rollback` (and `install`, `migrate`, `deactivate`) then print:

> The journal JOURNAL_PATH needs-reconcile. No undo is repeated automatically. Before retrying, inspect the journal and check the listed files and Claude plugin registrations against their recorded pre-images and undo steps. Manually resolve any remaining effects without overwriting later edits, and verify that any registration still points to an existing runtime. Then back up and archive the journal outside the journal directory so it is no longer active.

Procedure:

1. Open the journal file at the printed path. Read the listed files and the Claude plugin registrations it recorded.
2. Compare each file with its recorded pre-image. Restore it by hand only when it still holds Kairo's own change. Never overwrite a later edit of yours.
3. Check, with the Claude CLI, that each Claude plugin registration the journal lists points to an existing runtime. Remove or fix one that does not.
4. Copy the journal to a backup outside the journal directory, then remove it from that directory so it is no longer active.
5. Run `kairo runtime status`, then retry the command.

Paths that could not be restored are listed in the command output as `kept PATH (reason)`. Exit code 1 means kept paths or undo errors remain. A journal reported as `undo-incomplete` (files restored, only a native undo missing) is retried by running the same command again.

## Guard and classifier

- Bridge launches (`kairo-codex`, `kairo-claude`) are denied with `handover_unavailable` while the project's admission contract is inactive (`src/global/team/claude-hooks.js:314-316`). Activate with `kairo team admission activate --hook-protocol kairo.launch-directive/v1`, after `kairo team admission enable --yes`. Activation is a user decision: the Preview does not do it.
- A native Codex spawn reads the route with `kairo team route` and a 5 second timeout. A timeout, a non-zero exit or a spawn error denies the spawn, also in a project that never had a Kairo team. Workaround: run `kairo team route --role Builder --json` in the project and retry. (unit 3 R4-001)
- The denial for a failed route read does not say why: timeout, exit status and unreadable output show as one message. (unit 3 R4-002)
- A native Codex spawn that names an agent type the route command does not know (a host built-in or a user-defined agent) may be treated as indeterminate and denied, in a project with no team. Workaround: spawn with a role name Kairo knows. (unit 3 R3-002)
- Native-spawn enforcement in the Codex guard has limited automated coverage, and the shape of the route command output is assumed. (unit 3 R3-001)
- When the configured author provider of a task differs from the launch adapter, that provider counts as an extra writer for Reviewer independence. The case is not covered by tests. Expect the Reviewer to move to the other provider. (unit 4 R3-005)

## Bash command recognizer is preventive, not a sandbox

- The guard that reads a delegated agent's Bash command text (`src/global/team/write-guard.js`, `src/global/team/delivery-commands.js`) is a preventive recognizer. It denies the command forms it recognizes (writes to the Kairo home, reads of its secrets, privileged Kairo commands, delivery operations). It is not a sandbox and not a security boundary, and it does not claim to cover every Bash construct. A command built at run time, a script file, an interpreter running code written elsewhere or a form the recognizer does not model can get past it. Treat these as documented limitations.
- These controls are deterministic and are not part of that limitation: the requester authority (who is asking comes from trusted host context), the admission contract, the hand-over digest check for `team exec`, and the file tools (Read, Write, Edit and the like), which are decided by exact path.
- A Codex role that the role registry marks read-only runs inside Codex's own read-only sandbox (`--sandbox read-only`, `src/global/runtime/execution-adapters/codex.js:39-43`), and `kairo team exec` verifies that containment before the launch (`src/global/team/team-exec.js:513-516`, `src/global/runtime/readonly-containment.js:116`). Other Codex roles are not in a read-only sandbox.

## Security model of the Public Preview

- Read-only and scratch-only roles run under the existing `srt` containment when they are launched through `kairo team exec`: the whole Claude process runs with deny-by-default writes (`src/global/team/team-exec.js:459-472`, `:1150-1168`, `src/global/runtime/claude-write-containment.js`). A read-only Codex role runs in Codex's own read-only sandbox (see the section above).
- A Builder with Bash and write permission runs under a same-user trust model. Kairo provides no isolation against hostile code that runs with those permissions. Everything such a process can do as your user, it can do.
- The launch ledger HMAC (`authority.key`, `src/global/team/launch-authority.js:47-50`, `:144`) detects edited, forged or copied rows. It does not protect against a process that can read the key file. Do not read it as protection from a Builder's Bash.
- The Bash command recognizer is preventive, see "Bash command recognizer is preventive, not a sandbox" above. It is not a security boundary.
- Automated delivery stays disabled for agents. A delegated agent's delivery operation (`git push`, `gh pr create`, release) is denied unless the caller is the Deliverer role and a record that a human created with `kairo team delivery authorize` matches (`src/global/team/write-guard.js:446-456`, `src/global/team/delivery-authorization.js:115`). The authorization store is refused to every role's write tool and recognized Bash writes (`src/global/team/write-guard.js:300`, `:313`). The Deliverer is not launchable through the contained Claude transport (`src/global/hosts/transport-agents.js:59-65`). This is a tool-call control, so it carries the same-user limit above.
- The claims here match what the tests and the code accredit: no new containment was built for the Preview, and the HMAC, grants, launch authority and the deterministic controls are unchanged.

## Ledger and accounting

- A later corrective attribution row in the launch ledger does not override an earlier row whose configured identity already differs. Appending a correction by hand has no effect. (unit 5a R2-002)
- If resolving a static agent redirect fails, Kairo keeps the original route without a redirect or refusal record, and without a visible reason. (unit 5a R3-005, R2-005)
- Where a worker provider is chosen for work counters (`kairo team pacing`, routing inputs cache), two copies of the expression exist and can drift. The `kairo team pacing` next-writer suggestion follows the eligible Builder route and is withdrawn (null) with no approved team, no eligible route or no writer agent for the provider. The route-to-writer mapping has limited test coverage. (unit 5a R2-003, R3-004)
- `unknown` model attribution in the distribution and routing ledgers, and configured identity recorded at launch, are not covered by dedicated tests. Treat `kairo team consumption` and `kairo team launches` model fields as declared, not attested. (unit 5a R3-003)
- A dispatch comment says an unreadable Claude-routed definition is suspect by agent name. The name check does not exist there. The launch is denied later, by the launch conformance check, and only when no trusted identity is given. (unit 5a R2-001)
- Comments describe a shared three-state launch classifier for the Claude hook and the Codex guard. The two are wired separately. (unit 5a R2-004)
- A constant sits between a doc comment and its function in `launch-ledger.js`. No user effect. (unit 5a R2-006)

## Hand-over and exec

- A handed-over Codex Reviewer that hits a capacity limit may not be able to fall back to Claude, because a frozen read-only attempt carries an explicit sandbox option. Workaround: rerun the task after the limit resets. (unit 5b R4-003)
- The task id given to `kairo team task-stash` is stored but not restored or compared at `kairo team exec`. Pass the same `--task-id` to both. A different one is accepted. (unit 5b R3-003)
- Outside a Git repository, reached through a symlink, the project key at `task-stash` and at `exec` can differ and the launch is refused as `attempt_mismatch`. Workaround: launch from the real path. (unit 5b R3-004)
- Negative paths of the hand-over (digest mismatch, role disagreement, sandbox widening, expiry, replay after claim) have limited dedicated tests. (unit 5b R3-001)
- `consumeTask` is exported but not called. Exec has its own consumption rule. (unit 5b R2-001)
- A hand-over block sits between a doc comment and `runTeamExecCli` in `team-exec.js`. No user effect. (unit 5b R2-004)

### Corrupt attempt record

An attempt record is a private file `DIGEST.attempt` in the hand-over directory. A truncated or foreign one is reported by path on stderr, for example `the attempt record is unreadable: PATH`. Delete that file and run `kairo team task-stash` again to hand the task over. Run both in your own terminal.

## Hook

These are readability findings in the Claude router hook. No behavior change.

- `deliveryGate` takes a positional boolean `force` and a `claim` callback that changes session state. (unit 6a R2-001)
- The Edit, Write, MultiEdit and NotebookEdit branches pass a bare `true` as `force`. (unit 6a R2-002)
- The second parameter of `handOverTask` is named `redirected` but also decides the hand-over `contained` flag. (unit 6a R2-003)
- The `trustedIdentity` expression is four nested ternaries. (unit 6a R2-004)
- `stage2` takes two overlapping boolean flags, `native` and `nativeClosedLater`. (unit 6a R2-005)

One behavior limit remains. A plugin or built-in agent that is not in the readable agent directories, when the route names neither a target agent nor a role, is denied with `AGENT_DISPATCH_UNVERIFIABLE`. Workaround: launch through a role agent that Kairo routes. (unit 6a R3-003)

## Tests

- Some tests start the real CLI as a child process against the checkout root. Their result can depend on the checkout location. (unit 6b R3-002)
- The `ps` fallback of the empty-selection guard splits the command line on whitespace, so an argument with a space is misread. (unit 1 R3-001)
- With `/proc` unavailable and `ps` missing, failing or slower than 10 seconds, the empty-selection guard is skipped. (unit 1 R4-001, R4-002)

## Scope limits

- The guard governs tool calls inside the supported host boundary only. A shell you run yourself, an editor or an OS job runs outside it.
- Code that builds a command or a path at run time (a script file or an interpreter program) is a residual path the classifier cannot read.
- No operating-system sandbox is claimed for Codex writable roots.

## Next step

[Quickstart](quickstart.md) or [supported providers](supported-providers.md).
