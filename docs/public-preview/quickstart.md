# Quickstart: Kairo Runtime Public Preview

Status: Public Preview, not yet published. Install, onboard a project, delegate one task to a Builder, get an independent Reviewer, verify, then roll back or uninstall.

Scope: Claude Code and Codex only. See [supported providers](supported-providers.md) and [known limitations](known-limitations.md).

## Where to run each command

Run every command in this guide in your own terminal. Privileged commands (for example `kairo runtime install|detect|migrate|deactivate|rollback`, `kairo team admission enable|disable|activate`, `kairo team approve|apply|assign|verdict`, `kairo team roles init`, `kairo team exec`, `kairo team task-stash`, `kairo team delivery authorize|revoke`, `kairo setup`, `kairo uninstall`, `kairo rollback`) are denied when an agent tool call (including the top-level Orchestrator session) tries to run them. Run read-only commands (`kairo team route`, `kairo team routes`, `kairo runtime status`) from anywhere.

## Prerequisites

| Need | Detail |
| --- | --- |
| Node.js | 22.19.0 or newer (`engines.node` is `>=22.19.0`) |
| Claude Code | `claude` CLI installed and signed in with your existing subscription |
| Codex CLI | `codex` CLI installed and signed in with your existing subscription. Tested with codex-cli 0.175.0 |
| Git | The project is a Git repository |

Kairo configures these tools. It does not install them and does not add accounts.

## Quick path

1. Install the package (after publication; the package is not published yet):

   ```bash
   npm install -g @kal-elsam/kairo-runtime
   kairo --version
   ```

2. Preview, then install, the managed runtime for one project. The archive and its detached receipt come from a packed distribution (`node scripts/pack-managed-distribution.mjs --out DIR`, run in a source checkout):

   ```bash
   cd /path/to/project
   kairo runtime status
   kairo runtime install --archive PATH --receipt PATH
   kairo runtime install --archive PATH --receipt PATH --yes
   ```

   Without `--yes` the command verifies the archive against its receipt and writes nothing. With `--yes` one journaled transaction writes the managed state, the Codex hooks and the owned Claude wrappers, and registers the router plugin through the `claude` CLI. A failed step is rolled back.

3. Register the baseline kit bound to the managed runtime, then check health:

   ```bash
   kairo setup --yes
   kairo doctor
   ```

4. Form and approve the project team. Analysis runs the analyst model and spends provider usage. Each command without `--yes` is a preview:

   ```bash
   kairo team onboarding
   kairo team analysts
   kairo team analyze --analyst MODEL --yes
   kairo team show
   kairo team approve --yes
   kairo team roles init --yes
   kairo team apply --yes
   ```

5. Open Claude Code in the project and ask the Orchestrator for a task. The router routes each delegation by role (see below).
6. Check what ran: `kairo team launches`, then `kairo team consumption collect` and `kairo team consumption`.

## Onboard a project

| Case | Steps |
| --- | --- |
| New project | `git init`, then steps 2 to 4 above in the project directory. |
| Existing project, no previous Kairo | Steps 2 to 4 in the project directory. Existing files that Kairo changes are backed up first. See [Kairo with an existing setup](../existing-setups.md). |
| Existing project with an older Kairo install | `kairo runtime detect`, then `kairo runtime migrate --archive PATH --receipt PATH` to preview and add `--yes` to apply. Migration removes only Kairo-marked legacy kit agents. A same-named file without the Kairo marker is kept and reported. A legacy wrapper is retired only when you name it with `--retire-wrapper NAME`. |
| Several projects | Run `kairo runtime install --project PATH` once per project. |

`kairo team approve` refuses a seat whose model lacks capability evidence until you resolve it. `kairo team analyze` prints an `Evidence gap:` line for such a seat. Resolve it, or acknowledge it, by assigning a model yourself with `kairo team assign --role ROLE --model MODEL --yes`.

## Assign a task from the Orchestrator

You talk to the Orchestrator, which is your Claude Code session. It delegates; it does not write the code itself. Delegation is centralized: only the Orchestrator launches agents, and a delegated agent that tries to launch another is denied (`delegation_denied`).

1. Ask for the task in plain language, for example "Add input validation to the signup form and have it reviewed."
2. The router asks the Kairo core for the route of each role (`kairo team route --role Builder`). The core picks provider, model and effort from the approved team, current quota and model access.
3. Read the current routes at any time:

   ```bash
   kairo team routes
   kairo team route --role Builder --json
   ```

A project with no approved team answers `WAIT_FOR_PROJECT_TEAM`.

## Builder run on an eligible provider

The Builder runs on whichever of Claude or Codex the route picks. When the route is Codex, the router hands the task to the `kairo-codex` bridge, which runs it through `kairo team exec` with a one-time task digest. When the route is Claude, the router hook decides the launch; the `kairo-claude` transport is authorized only for the contained path.

- Bridge launches (`kairo-codex`, `kairo-claude`) are denied (`handover_unavailable`) while the project's admission contract is inactive. A bridge runs only a task hand-over, and a hand-over exists only under an effective activation. Activate it as shown in the next section. The Preview never activates it for you: it is your decision.
- Watch progress: `kairo team running` (add `--watch` to refresh every 2 seconds).
- See requested versus reported model per launch: `kairo team launches --role Builder`.
- Provider limit reached: the outcome is recorded as `exhausted` (`kairo team detect-exhaustion` classifies a limit message) and a later route can switch provider (reassignment code `provider_handover_exhausted`).

## Independent Reviewer

Two layers keep the Reviewer independent from the Builder.

1. Team approval. Every independent-review role (for example the Reviewer) is seated on a provider other than every Builder's provider. Run `kairo team show` to confirm the seats.
2. Per-task admission (off by default). When enabled, a provider that wrote for a task is excluded from reviewing it. Applying `enable` needs `--yes` and an interactive terminal. `activate` needs admission already enabled. Run in your own terminal:

   ```bash
   kairo team admission enable
   kairo team admission enable --yes
   kairo team admission activate --hook-protocol kairo.launch-directive/v1
   kairo team admission status --json
   kairo team task open --title "Fix the login flow" --json
   kairo team route --role Reviewer --task-id TASK_ID --admission-contract 1 --json
   ```

   With no eligible reviewer the answer is `WAIT_FOR_INDEPENDENT_REVIEW`. Roll admission back with `kairo team admission disable`.

## Verify

```bash
kairo team task-state --task-id TASK_ID
kairo team verdict --pending
kairo team verdict --agent NAME --result pass
```

`task-state` is a read-only provisional state (`WAIT_FOR_INDEPENDENT_REVIEW` or `REVIEWED_PENDING_PROVENANCE`). It is never acceptance. Record `pass` only after your own checks (tests, review of the diff) are green. Kairo does not certify that code is correct.

Delivery (`git push`, `gh pr create`, release) is denied to delegated agents. Only the Deliverer role can deliver, and only while a human authorization record you created matches the repository (`kairo team delivery authorize`). Without that record, automated delivery is denied. Deliver by hand in the Preview.

## Roll back and uninstall

Run each from the same project directory used for the install. Rollback and recovery are bound to that project.

| Goal | Command |
| --- | --- |
| Turn Kairo off in one project only | `kairo runtime deactivate [--project PATH]` (preview), add `--yes` to apply. `kairo runtime rollback --yes` re-enables it while the deactivation is the last managed transaction. `kairo runtime install --project PATH` activates it again. |
| Undo the last managed runtime transaction (a migration included) | `kairo runtime rollback` (preview), add `--yes` to apply. Removed legacy agents return byte for byte. A file you created at one of those paths since is kept and reported. |
| Check the result | `kairo runtime status` |
| Remove the global setup | `kairo uninstall --dry-run`, then `kairo uninstall`. It removes managed sections from agent configs (backup first), `~/.harness/state.json`, `~/.harness/components/` and `~/.harness/core/`. It does not undo the managed runtime. Backups under `~/.harness/backups` are kept. |
| Restore backed-up instruction files | `kairo backups`, then `kairo rollback --to SNAPSHOT --apply` |

`kairo uninstall` does not read or undo the managed runtime: it leaves `~/.harness/managed/` (state and journals), the Claude plugin registration and the owned wrappers (`src/global/global-installer.js:771-808`). To undo the runtime, run `kairo runtime rollback`. The code enforces no order between the two commands: rollback reads only `~/.harness/managed/` (`src/global/runtime/managed-runtime.js:937-964`). Rollback first is the safer order. Rollback restores a file only while it still holds what the install wrote, and it keeps and reports a file changed since, such as a Codex hook file that the Codex adapter's uninstall also edits (`src/global/runtime/managed-runtime.js:452-481`, `src/global/adapters/codex.js:32-39`).

If `kairo runtime rollback` reports a journal as `needs-reconcile`, follow [the manual procedure](known-limitations.md#recovery-needs-reconcile-journals). Nothing is retried automatically. A journal reported as `undo-incomplete` is retried by running the same command again.

## Checklist

- [ ] `kairo runtime status` reports `valid` and installation `managed`.
- [ ] `kairo doctor` exits 0.
- [ ] `kairo team show` shows an approved team with Builder and Reviewer on different providers.
- [ ] `kairo team routes` lists a route for each role.
- [ ] `kairo team launches` shows the Builder launch with the model it requested and the model it reported.
- [ ] `kairo runtime rollback` preview runs cleanly and `kairo runtime status` is as expected after `--yes`.

## Next step

Read [known limitations](known-limitations.md) before relying on the Preview for real work.
