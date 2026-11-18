# Kairo Runtime

[![npm version](https://img.shields.io/npm/v/@kal-elsam/kairo-runtime.svg)](https://www.npmjs.com/package/@kal-elsam/kairo-runtime)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Kairo is the cost and quota layer on top of gentle-ai: choose who handles each task, with which model and provider, while keeping available quota in view.

Kairo complements [gentle-ai](https://github.com/Gentleman-Programming/gentle-ai); it does not replace it. Agent configuration, ODD workflow, review, skills, and memory belong to gentle-ai, which defines **how your team works**. Kairo adds evidence for **who should do the work and at what cost**, using model capability, provider access, and quota signals.

## Start

Requires Node.js 22.19 or newer.

```bash
npx @kal-elsam/kairo-runtime
```

The standalone terminal UI and Pi host were retired. Bare `kairo` prints a notice; use `kairo status` or `kairo setup`.

New here? Follow [Getting started](docs/getting-started.md): install, run `kairo setup`
(Detect, Configure, Review and apply, Verify), then start working with the next command it prints.
Already use other hosts, plugins or tools? `kairo setup` previews every file it would create, modify,
replace or keep before it writes anything, and never overwrites configuration it does not own
silently: see [Kairo with an existing setup](docs/existing-setups.md).

## Team setup

From your Git project, preview first (`kairo setup` is read-only off a terminal and a guided,
confirm-before-apply flow on a terminal), then pick an available analyst and apply:

```bash
kairo setup
kairo setup --analyst MODEL --yes
```

The preview lists detected providers and hosts (executable, configuration and authentication
shown separately), available analysts, the approved-team
state, ordered steps and the next command. Execution reuses the existing operations:
harness setup + Claude kit, analysis, approval, roles init, role sync for every detected
host, then kairo-router installation. Each step reports its result; the first failure
stops setup with exit code 1 and the step name. Without an approved team or an explicit
analyst, `kairo setup --yes` installs the harness, Claude kit and router, skips team
steps with a reminder to run `kairo setup --analyst MODEL --yes`, and exits successfully.
With an approved team, `kairo setup --yes`
skips analysis and approval. An explicit analyst requests a new analysis.

Outside Git, team steps are skipped; harness and router setup still run with `--yes`.
The kit and router run only when Claude is selected and its `.claude` directory exists
in the setup home. The router step runs the two Claude plugin commands below, skips
when `claude` is not on PATH, and leaves an already-installed router alone. Explicit `--adapters` or
`--components` keeps the legacy harness-only setup behavior.

Step-by-step alternative (preview each team operation by omitting `--yes`):

```bash
kairo team analysts
kairo team analyze --analyst MODEL --yes
kairo team approve --yes
kairo team roles init --yes
kairo team roles sync --host claude-code --yes
kairo team apply --yes
```

`kairo team apply` applies the approved team to your agents: it writes the `odd-explorer`,
`odd-worker` and `odd-verify` picks into `~/.gentle-ai/state.json` (`claude_phase_assignments`,
backup first, manual picks kept) and creates marked `~/.claude/agents/odd-*.md` bridge files
(never overwriting unmarked files). Omit `--yes` to preview; roles without an ODD
counterpart or on a non-Claude model are listed, never dropped. Add `--json` for machines.
It refuses, writing nothing, when there is no approved team or `state.json` is missing or
has an unexpected schema.

Connect Claude Code once (routing, quota pacing and the status display):

```bash
claude plugin marketplace add Kal-elSam/harness
claude plugin install kairo-router@kairo
```

`kairo setup` also installs the Claude Code kit when `~/.claude` exists and Claude is
a selected agent: `kairo-builder`, `kairo-explorer`, `kairo-tester`, `kairo-reviewer`,
`kairo-architect`, `kairo-deliverer`, and one `kairo-<role>` agent for every other
role in Kairo's catalog (for example `kairo-debugger`) in `~/.claude/agents/`
(Kairo picks the model per launch; a role's fallback stays in that role; `kairo sync` does not add new kit agents to an existing install, rerun `kairo setup`), the
`kairo-<provider>` wrappers for installed providers, and a short Kairo section in
`~/.claude/CLAUDE.md` between `<!-- kairo:claude-md:start -->` and
`<!-- kairo:claude-md:end -->`. Everything outside the markers and any file not
marked as Kairo's is left alone; rerunning is safe. `--dry-run` previews it.

Show the status line in Claude Code by setting `"statusLine": {"type": "command", "command": "kairo statusline"}` in its settings.

### Codex prompt pacing

`kairo install --agents codex` also registers a managed `UserPromptSubmit` command
in `~/.codex/hooks.json`. It uses the shared `kairo team pacing --json --no-wait`
snapshot to add quota, resets, expected idle time and a suggested writer to prompts.
This is advisory: it does not change the session model, manual choices or permissions.
Missing data stays unknown; stale data is labeled; errors/timeouts do not block prompts.

Use `--dry-run` to preview; rerunning is idempotent and `kairo sync` repairs a missing
registration. Existing hooks and `config.toml` are preserved, changed hook files are
backed up, and uninstall removes only Kairo's entry. Codex can merge JSON hooks with
inline TOML hooks and may warn about mixed representations. Review/trust the new hook
through Codex's native `/hooks` flow; Kairo never approves it for you.
See [official Codex hooks documentation](https://learn.chatgpt.com/docs/hooks).

### OpenCode prompt pacing

`kairo install --agents opencode` also writes a managed plugin to
`~/.config/opencode/plugins/kairo-pacing.js`. It needs OpenCode v2 plugins. On each prompt it
reads the same `kairo team pacing --json --no-wait` snapshot as Codex and adds the advisory
quota text to the model context for that session (never to your prompt). It is fail-open:
errors, timeouts or bad data inject nothing, and manual model choices stay yours.

`--dry-run` previews; rerunning is idempotent and `kairo sync` repairs a missing or outdated
plugin (changed files are backed up). Uninstall removes the file only when it carries
Kairo's managed marker; an unmarked file at that path is never overwritten or removed.

Choose a model ID or row number from `analysts`; Kairo never picks it for you.
Omit `--yes` to preview. Analysis names your analyst and spends provider usage
only when confirmed. Review the draft with `kairo team show`; approval validates
assignments before activation. Add `--json` for machine-readable output.
Use `kairo team plan` to see quota phases with local dates, changed roles and
reset waits. It recomputes from stored analysis and today's quota without model
calls or writes; `--json` prints the forecast. `kairo team show` adds the current
phase and next team change when a stored plan exists. Routing prefers a changed
phase model only while it remains qualified, eligible and affordable.
See the [CLI reference](docs/cli-reference.md) for details.

## What Kairo does today

- **No model hoards project roles.** Analysis and `kairo team rebuild` enforce a strict maximum of two roles per model on every path and configuration, and a scaled cap of `ceil(assignable roles / qualified models)` below that, excluding the host orchestrator. Qualified models pass eligibility and at least one role’s quality floor. A cap-driven move stays above the role floor and is explained; the model cap is never exceeded: Kairo first looks for a valid composition (a qualified model with room, or moving an earlier seat), and when none exists the role is reported incomplete with the violated restriction and the discarded candidates. For 12 roles and 7 qualified models, the cap is 2. The provider cap of 3 technical roles is a soft target, not a limit: when a provider ends above it, the seat carries the reason, the alternatives evaluated and why each was discarded (`selection.providerCapExcess`), and no seat is moved to a costlier or weaker model only to respect it.

- **Learns role quality from task outcomes.** `kairo team verdict --agent NAME --result pass|fail [--retry]` records the orchestrator’s checks/review verdict on the latest unresolved outcome. `kairo team verdict --pending` lists agent, model, finished time, state, reason, and execution id; add `--json` for structured output. Claude Code’s kairo-router reminds on each prompt when verdicts are pending, silently skipping failed lookups. Inline `record-outcome --result` remains supported. After five attributed results per model and role, measured success rate replaces public role fit; below-floor models are excluded. Completion without an explicit result does not imply quality.
- **Absorbs the hand-built Claude Code hooks.** The `kairo-router` plugin denies subagent launches that are neither Kairo role agents nor agents you defined in `~/.claude/agents` or `.claude/agents` (`kairo team check-agent`, option `enforceAgents`), injects dispatch instructions built from your role catalog when a plan is approved (`kairo team dispatch`), and adds a short, current-only CodeGraph context to structural prompts (`kairo team prompt-context`, option `showCodeGraph`). All of them fail open.
- **Compares models for team roles.** Team selection weighs capability evidence, model cost, provider eligibility, and quota capacity. Role-specific aptitude probes have a dry-run plan and an authorization-gated run path. Public benchmarks only nominate candidates: a model that passes its role probe wins that role over public scores, and a model that fails it is dropped from that role until a later pass.
- **Routes approved project assignments.** The project router checks strategy, model entitlement, and provider eligibility; quota pressure can select an eligible fallback. Tasks for a role are spread across every qualified, executable model of every available provider (new keys, subscriptions and models join automatically), in proportion to each provider's remaining quota headroom and never below the role's quality floor. Unsupported automatic execution produces a manual handoff, not a promise that every provider can execute every task.
- **Tracks provider capacity.** Kairo reads remaining quota and reset windows for Claude, Codex, and OpenCode Go when available. Cursor contributes access/pool evidence, not readable remaining quota; OpenCode Zen usage comes from local session history, not a provider quota balance. Missing signals stay unknown.
- **Makes cost tradeoffs explicit.** Model comparisons use Artificial Analysis per-task costs or token prices, with quota pacing based on remaining capacity and reset time. These are comparison weights and estimates—not a guaranteed bill for your task.
- **Keeps the orchestrator yours.** The orchestrator is the model you selected in the host you are working in (for example Opus 5.5 in Claude Code). Team analysis detects it from the host session and never assigns or replaces it.
- **One team per repository.** Project identity comes from the Git common directory, so the main checkout, every branch and every worktree share one team, its routes and its ledgers.
- **Exposes operational evidence to tools.** MCP tools expose status, fleet, runs, alerts, and context summaries. The control-plane report combines work, team, attention, and gentle-ai workflow status; gentle-ai remains the workflow authority.

These are repository capabilities, not an implemented gentle-ai external-router integration. Kairo does not yet implement the external router contract discussed in gentle-ai issue #4786.

## Planned (not built yet)

- **Teams per reset phase.** Kairo will plan an ideal team, split time at each provider's quota exhaustion and reset points, and pick a team per phase that fits the remaining budget without dropping below each role's quality floor.

Team analysis reads this README first to understand the project. To override the product goal for one analysis, pass `--goal "TEXT"` or add `.kairo/goal.md`.

## Artificial Analysis

Model intelligence uses data from [Artificial Analysis](https://artificialanalysis.ai).
Each user brings their own free API key; Kairo never ships a key and the key is separate from the Claude and Codex subscriptions that run your work. Setup treats it as optional, and Kairo runs its basic functions without it.

```bash
printf '%s\n' "$YOUR_OWN_KEY" | kairo aa-key set   # stored privately under ~/.harness/secrets, never an argument
kairo aa-key check                                  # explicit validation with explained errors
kairo aa-key status                                 # source and whether a key is set; never the key
kairo aa-key remove
```

The `ARTIFICIAL_ANALYSIS_API_KEY` environment variable still works and takes priority when it holds a well-formed key. Without any key, Kairo uses its last cached snapshot (shown with its age) or reports `unknown` if no valid snapshot exists. It never invents Artificial Analysis scores. Details: [docs/artificial-analysis.md](docs/artificial-analysis.md).

Kairo reads the free Artificial Analysis endpoint. Its documented limit is 100 requests per 24 hours (see the [Artificial Analysis API documentation](https://artificialanalysis.ai/api-reference)). To stay inside it, Kairo reuses its local snapshot for 6 hours and makes no new request for 1 hour after a failed one. The free endpoint carries no per-benchmark scores. Create your own key and check the access terms in the documentation.

## Day-to-day commands

| Command | What it does |
|---|---|
| `kairo` | Show the terminal UI retirement notice |
| `kairo status` | Inspect local agent and integration health |
| `kairo fleet` | Inspect the declared fleet and working activity |
| `kairo fleet models` | Inspect available versus enabled models per tool |
| `kairo control-plane --json` | Read the combined work, team, attention, and Gentle workflow report |
| `kairo sync` | Repair drift in Kairo-managed content |
| `kairo update` | Preview updating the Kairo CLI from npm; `--yes` applies |
| `kairo doctor` | Run detailed managed-state and configuration health checks, plus a static [context diagnosis](docs/context-diagnosis.md) |

Run `kairo help --all` for everything else, or read the [CLI reference](docs/cli-reference.md).
Setup and repair commands support Kairo's adapter integration; they are not a replacement for gentle-ai's agent configuration and methodology.

## Docs

| Guide | Contents |
|---|---|
| [CLI reference](docs/cli-reference.md) | Commands, flags, and JSON output |
| [Existing setups](docs/existing-setups.md) | What Kairo touches and never touches, the setup preview, cancel, backups and rollback |
| [Intelligence](docs/intelligence.md) | Routing, context budgets, and cloud consent |
| [Gentle companion boundary](docs/gentle-companion.md) | Ownership between Kairo and gentle-ai |
| [MCP servers per project](docs/mcp-per-project.md) | Configure MCP selectively per project for Claude Code and Codex |
| [Kairo pane](docs/kairo-pane.md) | What each row of the Claude Code Kairo pane means and where its data comes from |
| [Installation](docs/install.md) | Installation options |
| [Contributing](https://github.com/Kal-elSam/harness/blob/main/docs/contributing.md) | Contribution and release guidance |

## Links

- npm: https://www.npmjs.com/package/@kal-elsam/kairo-runtime
- Repo: https://github.com/Kal-elSam/harness
- Changelog: [CHANGELOG.md](CHANGELOG.md)
- License: [MIT](LICENSE)


### Running delegated work

Use `kairo team running` to see each active role, model, provider, agent name,
and elapsed time. Add `--watch` for two-second updates (Ctrl+C stops), or
`--json` for machine-readable snapshots; both flags can be combined.
Launches without outcomes after two hours appear as **possibly abandoned**,
not running, and are reported once per watch session.

Add `--summary` (with optional `--json`) to see launches per model and provider
for today and the last 7 days from the launch ledger, for example
`gpt-6.1-sol (codex) 11, gpt-6-astra (codex) 1, claude-sonnet-5-5 (claude) 1`.
This shows whether work is really spread across models, not just providers.

`kairo team exec` (used by the Kairo provider wrappers) returns the provider's
final assistant message. On a usage or rate limit it prints `status: blocked`,
the reason and `fallback: kairo-ROLE` (the Claude-native Kairo agent of `--role`,
`kairo-builder` when no role is given) so the orchestrator can re-delegate. Each run has a one-hour timeout (`--timeout SECONDS`, `KAIRO_EXEC_TIMEOUT_MS`; `0` disables), is terminated as a whole process group on timeout or cancellation (exit `124` timeout, `130`/`143` cancelled, `74` outcome not persisted), and is marked completed only when it exited 0 and its ledger row is durable. See [docs/cli-reference.md](docs/cli-reference.md).

Claude Code's Kairo status entry shows up to three active delegations and
counts any others. Each entry shows `Role — model · provider`, for example
`Builder — gpt-6.1-terra · codex`, and clears when work ends. Transport names
such as `kairo-codex` are not roles, and `agent-own` is not a model. For bypassed
launches, an explicit `Role: Builder` prompt line supplies the role; provider
bridges use their standalone `kairo-model: MODEL` line. Fixed agents show their
own configured model instead. Missing fields read `Unknown role` or
`Model unconfirmed`. These labels describe the assigned work, not proof that
the provider has started executing it or the Claude model hosting its bridge.
Running work, quota, the plan table and pending verdicts show in the Kairo
pane; there is no pacing band or Kairo status entry. Quota values from `kairo team pacing` expire after two
minutes; other routing inputs retain their thirty-minute freshness limit.

Claude Code keeps running the kairo-router version it loaded at start, and an
update only takes effect after a restart. When the loaded version differs from
the installed one, the status entry and each prompt's context say
`kairo-router <loaded> loaded, <installed> installed: restart Claude Code`
until Claude Code restarts. Restarting ends running background agents, so wait
for them first.
