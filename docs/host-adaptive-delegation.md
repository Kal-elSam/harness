# Delegate from the active CLI

Kairo keeps the same role-based routing workflow in Claude Code, Codex, and
OpenCode. The host constrains each request; switching hosts does not rewrite
the shared approved team. The orchestrator is the model selected in the current
session, not another model selected by Kairo. An unknown session model stays
unknown; configured defaults and stored assignments are not live evidence.

## Orchestrator ownership

1. **Orchestrate; delegate execution and delivery.** The main session delegates file writes to the owning role and push, PR, and release work to the **Deliverer** role through the Agent tool. The Claude Code `kairo-router` guard denies main-thread `git push`, `gh pr create|edit|merge|ready|comment`, and `gh release create`, including shell wrappers and compound commands. `git commit` remains allowed for now. Read-only GitHub commands and subagent calls are unchanged. Delivery still requires the user's remote-operation authorization; delegation does not grant it.

## Host identity

An explicit `--host claude-code|codex|opencode|gentle-shell` on `team route` or `team show`
takes precedence over the server/process binding `KAIRO_HOST`. Without a binding,
Kairo recognizes the Claude session marker `CLAUDECODE=1` and Codex session
markers `CODEX_THREAD_ID` / `CODEX_SESSION_ID`. Conflicting session markers require
an explicit host binding; installed directories never break the tie.

Host-neutral library callers retain their existing behavior. MCP accepts host
identity only from its server context/environment, not from tool arguments.
Preview and confirmed execution revalidation carry the same server-owned context.

```sh
kairo team route --role Builder --host codex --json
kairo team show --host codex
```

Gentle Shell currently supports explicit runtime identity only:
`--host gentle-shell` or `KAIRO_HOST=gentle-shell`. No installed directory,
Pi child marker, or configured default model identifies a Gentle Shell session.
An extension must supply the binding; Kairo does not install that extension yet.
This identity admits no executable providers: cached routing waits rather than
claiming model launch or automatic fallback support. An explicitly forced
provider is rejected with `host_provider_unavailable`. These reads never write
`models.json`. The managed `pi` adapter remains separate;
`team roles sync --host all` does not add or manage a Gentle Shell adapter.

### Informational Gentle Shell extension

The package declares `src/global/hosts/gentle-shell-extension.js` as a Pi
extension. Explicitly loading the Kairo package alongside the patched host
enables a fresh assignment table before each prompt in a hidden context message
(host assignment plus Kairo's decision), and a compact panel in the host's
right-hand Status column: ordered single-line statuses (`kairo-team-00` header
`─ Kairo · team (<state>) ─`, then one `› <agent> → <model id>` line per agent,
or the reason Kairo does not route it), capped at 10 lines. The host offers no
custom section and trims leading spaces, so the rule header and `› ` prefix set
the Kairo block apart inside Integrations. Kairo maps its models against the host's
authenticated models, falling back to the full catalog only when none are listed. No widget is used. This change does not install or load the package in your current host.
The extension uses the local `gentle-shell:model-routes:read/v1` event contract;
it does not call model tools, read config files, or launch a Kairo CLI process.
Replies must match the active session and root. Missing, malformed, duplicate
or late replies are unavailable, never replaced with a cached assignment.
Inherited child defaults remain unobserved; missing reviewer models remain
unconfigured. All displayed assignments are informational, not quota,
authentication, model-selection or execution guarantees. Child agents do not
enable this UI. No assignments, team state or configuration are written.

### Gentle Shell launch-model selector

Before an ordinary or Judgment Day subagent launch, the extension may answer
`gentle-shell:model-selection:select/v1` with one `provider/id`, synchronously,
from a Kairo route snapshot taken at prompt start for the same session and root.
No answer keeps the host's own model.

- A model you chose by hand (source `binding`, `profile`, `pin:*`, `frozen:*`)
  is never replaced, except that an ordinary agent whose chosen model Kairo
  marks as out of quota moves to the role's next admitted candidate. Manual
  Judgment Day agents are never touched.
- Inherited, default or definition models get the role's routed model, or the
  next admitted candidate. `jd-judge-a` and `jd-judge-b` take the Reviewer
  route and must end on different providers; with one admitted provider neither
  is answered (`judges-share-provider`) and the table says so. `jd-fix-agent`
  takes the Builder route.
- Gentle Shell agents without a project role-catalog entry use defaults:
  `gentle-ai-explore` Explorer, `gentle-ai-verify` Verifier, `gentle-ai-worker`
  and `jd-fix-agent` Builder, judges Reviewer. A generic default name
  (Builder, Reviewer, Explorer, Verifier) resolves to the exact role, else to the
  single role ending in that name (for example `Backend Builder`); zero matches
  give `unknown-agent`, several give `ambiguous-role`, and nothing is routed.
  A catalog entry always wins.
- The Kairo panel is painted on `session_start`, before any prompt, and
  refreshed on every `before_agent_start`.
- Review lenses, refuter and validator never use this event.
- A Kairo model id maps to Pi only when exactly one registry entry has that id;
  ambiguous or unknown ids are not answered. Claude and Codex hosts keep
  gentle-ai owned actors unrouted.

Route JSON includes `host.id`, `host.source`, and `host.model` (currently null).
With a known active host it also includes `transport` (the transport that would
launch the routed provider, or null when nothing is routed) and, when the host
cannot launch some provider of the request, `hostExcluded` (`provider`, `reason`).
Host, provider, model, effort and transport stay separate fields; a host-neutral
route carries none of them. A forced `--provider` the host cannot launch keeps its
`host_provider_unavailable` error and message and adds the refused `transport`.
With an active host, `team show` and the MCP team view show effective compatible
assignments or explain why a role is unavailable. Drafts remain proposals, not
executable assignments. Shared phase forecasts remain visible and are labeled
as shared-team forecasts, not host-compatible route promises. Missing/stale routing inputs never turn an incompatible
stored assignment into a runnable pick. These reads do not refresh inputs,
launch models, or change the approved strategy.

## Delegation capabilities

A host can launch a provider's workers only through a transport that respects
Kairo authority: `native_agent` (the host's own agent, only when its launch hook
and per-launch model are verified), `provider_bridge` (a `kairo-PROVIDER` wrapper
agent running `kairo team exec`) or `external_adapter` (`kairo team exec` run from
the host's shell). A native mechanism that cannot enforce the routed model is
reported in `transport.declined` and the governed external adapter is used, even
for the host's own provider. Every gate of the route and of `kairo team exec`
still applies; no safety gate is weakened.

| Host | Worker provider | Transport | Deterministic tests | Independent review | Real operation |
| --- | --- | --- | --- | --- | --- |
| Claude Code | Claude | `native_agent`: Agent tool under the kairo-router launch hook | Route per role, host and transport named | Pending | Pending (owner approval needed for real launches) |
| Claude Code | OpenAI (Codex) and other bridged providers | `provider_bridge`: `kairo-codex` wrapper running `kairo team exec` | Route per role, host and transport named | Pending | Pending (owner approval needed for real launches) |
| Codex CLI | OpenAI (Codex) | `external_adapter`: `kairo team exec`; the native Codex agent is declined because the Codex guard admits `spawn_agent` without checking the model (launch hook and per-launch model unverified) | Route per role; `kairo team exec` with the Codex host: requested, authorized and dispatched model equal; Codex reports no model, so the observed identity stays unverified | Pending | Pending (owner approval needed for real launches) |
| Codex CLI | Claude | `external_adapter`: `kairo team exec`; never a Claude model in a native Codex agent | Route per role; `kairo team exec` with the Codex host: requested, authorized, dispatched and client-reported model equal | Pending | Pending (owner approval needed for real launches) |
| Codex CLI | OpenCode, Cursor, Gemini | None: refused with its reason (`hostExcluded`, or `host_provider_unavailable` with the refused `transport`) | Refusal pinned | Not applicable | Not applicable |
| OpenCode | OpenCode Go/Zen catalogs | `native_agent` with `authority: unverified` (eligibility unchanged, subject to existing access, billing, entitlement, quota, and role qualification gates) | Unchanged | Not part of this change | Not accredited |
| Gentle Shell | None | None yet; runtime identity only, pending an admitted launch integration | Refusal pinned | Not applicable | Not applicable |

Deterministic tests use isolated homes and fake provider processes; they prove the
routing and launch decisions, not that a direction works in real operation. The
Codex guard is exercised only in an isolated configuration and is never registered
in a real one by these tests. The launch ledger, the exec trace row
(`effectiveLaunch`) and the effective-launch reader persist the host, transport
and authorized, dispatched and reported model that `kairo team exec` hands to
them (stage 02 Unit 5).

OpenCode's generic `provider/model` syntax does not transfer a Claude or Codex
CLI login into OpenCode. Kairo does not infer native account access from that
syntax. No compatible qualified candidate means waiting with an explanation,
not falling back across the host capability boundary. No safety gate is weakened.

## Host role files

`kairo team roles sync` prefers the active host when identified; otherwise it
retains installed-host discovery. Explicit `--host all` still previews every
host. Picks are resolved separately for each host. Generated instructions retain
the role, concrete model, and current-session orchestrator, and use only the
host's available delegation tools. Unverified per-launch hooks remain unverified:
configuration generation is not proof of runtime interception.

For OpenCode, role sync also plans a managed
`.opencode/plugins/kairo-host.js`. After an authorized `--yes` apply and host
reload, its `shell.env` hook binds child shell tools to `KAIRO_HOST=opencode`.
This uses OpenCode's [plugin hook contract](https://github.com/anomalyco/opencode/blob/dev/packages/plugin/src/index.ts).
Foreign files are preserved; retirement removes only the owned plugin.
The plugin does not identify the current model or bind unrelated processes.

Existing MCP registrations that do not convey a session marker need an explicit
server environment binding, for example `KAIRO_HOST=codex`; no account credentials
are required in that binding. This change does not install or reconfigure a live
MCP client automatically. Native Codex/OpenCode delegation and UI integration
still depend on the tools exposed by the running CLI; the Claude status plugin
does not become a Codex or OpenCode UI.

## Manual gentle-ai model picks (Claude, Codex, OpenCode)

A model you pick by hand in gentle-ai on an agent Kairo routes pins that role on every host:

- Claude: `~/.gentle-ai/state.json` `claude_phase_assignments` (`odd-explorer`, `odd-worker`, `odd-verify`).
- Codex: `~/.codex/agents/*.toml` `model` (`explorer`, `worker`, `verifier`).
- OpenCode: `~/.config/opencode/opencode.json` `agent.NAME.model` (`explore`, `worker`, `verify`).

The pick maps to Explorer, Builder or Verifier. Kairo keeps it, counts it in quota and distribution, and moves the role to the next admitted candidate only when admission rejects it for quota. Route reason: `manual` (`assignmentSource: manual`).

Starting point: the first time Kairo reads a host with no ledger record, it takes (and on refresh, execution routing, the ODD writer and `fleet set` stores; plain route reads never write) that host's current values as the baseline and none is manual. From then on a value is manual only when it differs from the baseline and from Kairo's last recorded write (`~/.harness/manual-picks-ledger.json`; `kairo fleet set` writes are recorded too). Model and effort are compared field by field. The ODD writer skips manual keys and reports them as `keptManual`; Kairo never overwrites a manual pick. An unresolved or ambiguous pick, or a Reviewer pick on the Builder's provider, does not pin and is named in the route `why`. Codex `model` counts only above the first `[section]`. `review-*` and `jd-*` actors stay owned by gentle-ai.


## Core write-guard integration

The orchestrator and Execution Coordinator are read-only. Host integrations send
host-owned role identity and tool arguments to `kairo team guard --json`; the
shared core `checkToolCall` decides permission. These are hook denials, not a
read-only sandbox, and do not claim OS-level containment of arbitrary effects.
Unknown tools fail closed and require escalation; host adapters do not invent
permissions for delegation tools absent from the core guard's recognized surface.

- **Codex:** `kairo sync` never adds the Codex `PreToolUse` guard to
  `~/.codex/hooks.json`; it registers prompt pacing and only repoints a
  marker-owned guard entry that is already registered (dropping duplicates).
  Only an explicit activation (`planCodexGuard(context, false, { activate: true })`,
  which no command calls today) registers it, and the tests exercise it only in
  an isolated configuration. Repeated sync is idempotent;
  uninstall removes only owned entries, preserving user hooks. Codex 0.166.0's
  embedded `pre-tool-use.command.input` and `.output` JSON schemas confirm
  `tool_name`, `tool_input`, optional `agent_type`, and the denial form
  `hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
  permissionDecisionReason: "..." }`. Allowed calls emit `{}` so ordinary host
  permission checks still apply. Native hooks must be enabled and trusted in
  Codex; Kairo does not bypass hook trust or change the sandbox.
- **OpenCode v2:** `kairo team roles sync --host opencode --yes` extends the
  existing project `.opencode/plugins/kairo-host.js`, keeping its shell host
  identity hook. The plugin uses `ctx.tool.hook("execute.before", ...)` (the v2
  `tool.execute.before` event) and throws on denial. Primary sessions are always
  orchestrators, even if their selected agent is named Builder. Child sessions
  use host-supplied agent identity; missing session identity fails closed. Role
  retirement removes the owned plugin; foreign files remain untouched.

Both callers deny malformed/unavailable core responses. Canonical role slugs
(such as `execution-coordinator`) map back to core role names; arguments inside
the tool call cannot claim a different role. Policy remains in Kairo core.
