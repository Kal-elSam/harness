# Kairo router

On the first prompt of each session without a routing plan, the router calls
`kairo team onboarding --json --record-ask --cwd DIR`. Each state's text is shown
once per project: the record keeps every state already shown (the default team
with and without Git are distinct states), and a record that cannot be written
makes the command exit non-zero, so the prompt gets no text. A record from an older version that says `default_team` is ambiguous between the two variants and suppresses neither. Kairo asks whether to analyze a project
without an approved team, review a suggested team, re-analyze a stale team, or
initialize Git for a non-Git directory. The assistant asks before other work;
analysis uses the user's chosen analyst and requires separate team approval.
Declining suppresses further asks for that session. An active team adds no ask.
Failures never block prompts, and later prompts retain the standard planning
reminder. Session start resets the first-prompt flag.

The Kairo pane shows provider quota and reset times, the routing plan, running delegations, and pending verdicts. Stale quota data is marked. Use `/kairo-pane` to toggle the pane; supported fullscreen surfaces open it automatically. Unavailable sources are shown as unavailable and never block prompts or the pane. Agent launches are the exception: when `kairo team check-agent` is unavailable, times out, answers invalidly or comes from an older core, the launch is denied with an availability diagnostic (see Billing check).

A routed Agent call shows who runs the work on its task card: `Role · model (provider) — task`. Every launch except the exact gentle-ai actors (`review-*`, `jd-*`) is routed; text such as `[no-redirect]` in a prompt or field has no effect. The spinner names who is working: the running delegation, or else the orchestrator with its session model (`Orchestrator · claude-opus-5-5 (claude) — Running Bash`), and adds `<provider> CRITICAL` while a provider's quota pacing is critical. It never shows generic stage words or random verbs.

The orchestrator delegates file writes to the owning role through the Agent tool: main-thread edit tools and recognized Bash file-write patterns are denied, while delegated writes and Bash redirection to temporary scratch paths or /dev/null remain allowed. The only exception is the policy-based direct write described in the next section.

## Orchestrator writes: policy-based direct writes

`kairo team routes --json` carries an `orchestratorWrites` field, answered by the core: `{ mode, reason, projectRoot, projectKey }`. `mode` is `delegate` or `direct`. `projectRoot` is the physical Git checkout of the session, where writes are authorized; `projectKey` is the canonical project identity, shared by linked worktrees of one repository. Outside a Git repository the answer is `delegate` with a null root and key. The error answer of the command (`ok: false`) carries the field as a diagnostic only.

**Direct mode is disabled until its guarantees are proven.** The core never answers `direct`, whatever any profile says: a profile file that holds `orchestratorWrites: "direct"` (global `~/.harness/profile.json` or project `.harness/kairo.json`), with every other condition met, answers `delegate` with the reason `direct mode is disabled until its guarantees are proven`. The hook enforces the same rule itself, so a newer hook with an older core that still answers `direct` stays closed: while its `DIRECT_WRITES_ENABLED` constant is false (only the Owner changes it, in code), every main-session edit is denied before any policy read or path process. The checks below describe the path for when direct mode is enabled; they are exercised in the hook tests with fake policy answers. Policy reasons are fixed texts and never carry raw profile or loader error text.

The hook reads this policy again at every write attempt of the main session. It runs `kairo team routes --json --cwd <session cwd>` once per attempt through the same runner as every other Kairo read (the bound runtime of a managed router, never a `kairo` on PATH), with a 2 second bound, and stores nothing: no earlier answer is reused. The write passes only when all of these hold:

- the process did not time out and exited with 0, and its output is a JSON object without an `ok` field;
- `orchestratorWrites.mode` is `direct`, with a non-empty `reason`, a non-empty `projectKey` and an absolute `projectRoot`;
- the tool is one of the validated edit tools `Edit`, `Write`, `MultiEdit` or `NotebookEdit`;
- the session cwd and the edit target (`file_path`, or `notebook_path` for `NotebookEdit`) are inside `projectRoot`, both lexically (after `.`, `..` and repeated separators are collapsed) and physically: `realpath` of the nearest existing ancestor of each path, with the missing tail appended, is taken before the containment test, so a symbolic link that leads outside the root denies (only the macOS `/private` prefix of `/tmp`, `/var` and `/etc` is folded); the walk climbs past a component only when `realpath` reports it missing (`No such file or directory`), and any other failure (permission, link loop, I/O, a timeout or an unrecognized message) denies;
- the target is not `docs/decisions/registry.json`, which the main session never writes (use `kairo decisions add`).

Every other case is denied with the unchanged text above: mode `delegate`, an unreadable policy, a failed or timed-out command, a malformed answer, a direct answer without a reason, a missing or relative `projectRoot`, a path outside the root or escaping it (lexically or through a symbolic link), any tool that is not a validated edit tool, and every Bash file write (no policy is read from Bash). The write scope is keyed per session: each main session start records its own cwd under its session id, a later main session start never replaces an earlier session's scope, and a subagent session start never sets one. A write whose session id is unknown or unrecorded has no scope and is denied. Subagent writes keep their behavior and read no policy.

When a route lands on a Claude model, the Agent call receives the matching Agent-tool alias (`sonnet`, `opus`, `haiku` or `fable`) because the tool rejects full model ids. An alias cannot pin an exact version (`claude-haiku-4-5-20251001` runs as `haiku`); the ledger and pane still show the real routed id. A routed id with no alias leaves the agent's own model and shows one toast.

## Billing check

Before every Agent launch, including gentle-ai actors and Claude Code helper agents, the hook asks `kairo team check-agent` for the billing of the model the launch would run. The core resolves the effective model with Claude Code's own precedence; an inherited model is read from the exact parent message of the Agent call in the session transcript (the hook passes the session id, the transcript path and the tool_use id), never from the settings file. A billing denial names the requested, resolved and served models. The check is fail-closed: a blocked or unknown model, an invalid or contradictory transcript, and an unavailable, slow, invalid or older core all deny the launch, and an availability block (`Kairo is unavailable, so this Agent launch was blocked (not a billing decision): ...`, with the cause and the fix) reads differently from a billing block (`Kairo billing denied this launch: ...`). Only Agent launches are decided: the session's own model and personal use of `/model` are untouched.

## Delivery ownership (0.8.0)

The main session delegates delivery to the **Deliverer** role with the Agent tool. Its Bash guard denies `git push` (including global options such as `git -C DIR push`), `gh pr create`, `edit`, `merge`, `ready`, `comment`, and `gh release create`. Shell wrappers and compound commands use the same parser as the file-write guard; heredoc bodies remain data.

`git commit`, read-only GitHub commands (`gh pr view`, `list`, `checks`, and `gh api` GET), and subagent delivery calls remain allowed. This is a command-pattern guard, not a shell sandbox or remote-operation authorization.

## Per-task admission (0.9.0)

Every route read sends `--admission-contract 1`, which only declares that this hook can honor admission, and `--task-id=ID` when the prompt carries a `Kairo-Task-Id` marker, including the provider-forced reads of an exhaustion or provider-error handover. The Kairo core decides from its own per-project activation file; with no active contract the route answer is the same as before. An explicit Claude model is never kept when the route lists `claude` in `excludedProviders`, and a handover never launches a provider that either route excludes. The handover keeps the original result when no replacement exists and launches at most once. Under an active contract the hook denies a launch only on evidence: a linked Reviewer with no route, a `WAIT_FOR_AVAILABLE_PROVIDER` answer, or an unchanged launch that would reach a provider the Router lists in `exhaustedProviders`. A failed, timed out or invalid route read denies (`ADMISSION_UNAVAILABLE`) only while the hook holds a fresh two minute memory of an active-contract answer for the same Reviewer and task; otherwise the launch runs unchanged, is traced `not_prevented` and earns no credit. A prompt statement or an old session never counts. Install this plugin only after the matching core is merged: an older core rejects the new options, and an Agent launch is then denied with an availability diagnostic that names the incompatible core and asks for `kairo upgrade`.

The main-session Bash guard also denies `kairo team admission enable` and `disable` (matched on the tokens, wherever the binary lives, through `node` or `sh -c`); `status` stays allowed and subagents are unaffected. Enabling needs `--yes` and the user's own interactive terminal, which prevents accidents and is not a barrier against processes under the same user.

A gentle-ai actor name (`review-*`, `jd-*`) keeps its unchanged pass-through: the input is byte-identical, nothing is routed and no ledger row is written. The hook parses the task marker and writes one fire-and-forget trace row labelled `nameClaim: unauthenticated` (governance `observable`, provider from the name's vendor). The name is not an authenticated Reviewer: a linked launch under it counts only as a writer, which can only deny, and earns no credit. A trace failure never changes the launch.

## Task correlation

An exact prompt line `Kairo-Task-Id: <id>` carries an existing Architect task identity into launch, outcome, and routing trace rows without changing the prompt or routing decision. Repeated identical markers are accepted; distinct markers are recorded as invalid. The core, not the hook or trace payload, validates the task using the Architect store.

New launch and outcome rows contain `taskId`, `taskIdStatus`, and `executionId`. Task status is `linked`, `absent`, `invalid`, `not_found`, or `unreadable`; only `linked` carries a non-null task id. Each hook launch reuses its trace id as the execution id, including background outcomes; a handover gets a new execution id. Identity failures never block work.

`kairo team record-launch` and `record-outcome` accept `--task-id ID` and `--execution-id ID`. External execution ids use 8–64 letters, digits, or hyphens. Missing or malformed launch execution ids get a UUID; outcomes store null instead of inventing a correlation. `kairo team exec --task-id ID` overrides the stdin task marker. Its first attempt reuses a valid stdin `Kairo-Execution-Id: ID` marker, or generates a UUID when the marker is missing, malformed, or ambiguous. Each retry gets a new UUID, even with `--no-record`, and its trace links to the first attempt through `parentExecutionId`.

Plan executions append one best-effort `architect` routing trace, using the existing run id verbatim (the internal `run_*` format), and never add launch ledger rows. Reused executions add no trace. The trace schema remains `kairo.routing-trace/v2`. Legacy rows remain readable; verdict rows, attribution keys, ranking inputs, and distribution counts ignore the new columns.

## Execution evidence

The trace observes, the Launch Ledger accounts, and the Router decides. Transport
wrappers receive `Kairo-Execution-Id: ID` directly after their `kairo-model` line;
other launches receive no execution marker. Hook, executor, and outcome traces
share that execution id. A handover gets its own id and links to the first launch
through `parentExecutionId`. These are additive fields on `kairo.routing-trace/v2`,
not new ledger columns or routing inputs.

Every started launch has a best-effort `outcome` trace when a result or host stop
is observed, including launches without a usable route or catalog role. Foreground
outcomes are `completed`, `failed`, `exhausted`, or `unknown`. Background stop events
write `stopped`, never `completed`: they prove only that the host agent stopped;
a wrapper's child process may still run. The existing ledger `completed` value on
that path is a known advisory. A dead session synthesizes no outcome.

The core computes `governance` from the project role catalog and decision, ignoring
payload governance: `denied`, `governed` for exec/architect, or, for hook,
observation, and outcome rows, `observable` outside the catalog, then `override`,
`degraded` for invalid/absent decisions, or `governed`. An unreadable catalog gives
null. `team-verifier` remains trace-only; SendMessage correlation remains out of
scope. Trace failures never alter accounting, quota, Pacing, or route selection.

## Core launch protocol (kairo.launch-directive/v1, off by default)

The hook can ask the core for one decision per launch instead of interpreting a route answer itself. The hook always negotiates (S122): every Agent launch first asks the core, and a valid, attempt-bound `contract_inactive` envelope is the only answer that continues on the legacy route read described above. `register(on, { launchProtocol })` is only a controlled injection for tests and cannot take an activated project back to legacy. A transport failure, invalid JSON, an incompatible version or an unknown option is never read as an inactive contract: it follows rows X1 to X7 and the known-reviewer snapshot. For a project without an effective activation this costs one extra core read per launch (the negotiated read, then the legacy route). The core side is activated with `kairo team admission activate --hook-protocol kairo.launch-directive/v1` on an enabled contract (it writes the activation record only when every consumer reports the protocol, and `team admission disable` removes it and restores the legacy behavior); the tests drive the unmodified hook against a core they activated that way, in a scratch HOME. Nothing in this plugin activates it.

When on, each Agent launch runs `kairo team route --agent NAME --json --host claude-code --launch-protocol kairo.launch-directive/v1 --launch-facts JSON`. The facts are declarations only: agent, original provider, explicit model, the session id, a fresh attempt id, the task marker, the attempt kind (`initial` or `handover`, with the handover facts) and the cached restrictions. The hook never recalculates scores, independence, exhaustion or provider selection.

The reply is classified once: a valid directive, a `contract_inactive` envelope (legacy launch), or no directive (transport error, malformed, protocol unsupported, negotiation incomplete, corrupt contract). A directive counts only when it passes the closed schema and is bound to this project, this session and this attempt, is not expired or longer than five minutes, and has not been applied before. Anything else is no directive and never permission.

One function, `applyDirective`, changes a launch: `deny` denies, `keep` launches the input unchanged, `redirect` realizes exactly the target provider and model or waits with the reason (no other model runs for convenience). A Gentle AI actor is never redirected and no directive grants credit by itself. A handover is a new decision with attempt kind `handover`; a Reviewer under an active contract gets no automatic replacement.

With no valid directive the hook reads the contract state through `kairo team admission status --json --launch-protocol` and applies the transport rows: a disabled contract keeps the legacy launch; a task-marked reviewer (a `review-*` name with a task marker) is denied when the contract is effective, corrupt, or only remembered; a confirmed restriction cached from a valid core marker (same project and session, the core's own expiry, never renewed) denies and never redirects; everything else is row X7. Since L1, X7 fails closed for a native Claude subagent (see "Contained launches and X7" below) and still launches unchanged, without credit, for the `kairo-*` transport wrappers and gentle-ai actors. An older core that rejects the flags, and a contract that is inactive, keep the legacy launch.

The legacy decision code (explicit model verdict, admission refusal, excluded or exhausted rejection, replacement ordering, the pacing downgrade, the alias fallback and the gentle-owned bypass) remains in `register.ts` unchanged and runs only on the legacy path: protocol off, an inactive or disabled contract, or an older core. With a valid directive none of it runs.

## Agents with no authorized route (0.9.1)

With an effective contract, a launch whose task requires governance (its `Kairo-Task-Id` marker is linked to a task in the project, the identity every linked Reviewer denial needs) and whose agent has no authorized route is denied by the core with row `P17` and reason `NO_AUTHORIZED_ROUTE`. The agent has no route when it is unknown to the project role catalog (`unknown_agent`) or its role has no entry with a model in the approved team (`unknown_role`). The hook applies it through `applyDirective` like any other denial: nothing is launched, no route is read, no ledger row is written and no credit is given, and the trace gets one `denied` row carrying the reason code. The text names the agent, says it has no authorized route in the approved team (unknown agent, or a role without a route) and names `kairo team show`, which lists the team and each role's route. A launch without a task marker, or with an unlinked or unreadable one, keeps its existing row and still launches unchanged without credit.

With the contract inactive or absent nothing changes: the launch goes on unchanged and earns no governance credit. The notice that the route could not be read (`...; launching unchanged`) now shows once per distinct agent name per session instead of once per session, so a second unrouted agent is not hidden behind the first. An older hook that does not know row `P17` rejects the directive as malformed and applies row X7: the launch goes on unchanged without credit, with the usual notice.

## Role of a redirected launch (0.9.1)

A directive redirect to a provider that needs a transport wrapper starts the wrapper, whose `kairo team exec` decides the launch again. For a launch with a task marker the hook adds a `kairo-role: ROLE` line (the role the core resolved) after the `kairo-model` line. The generated wrapper passes it as `--role`; `team exec` also reads a single `kairo-role` line when `--role` is absent, so wrappers generated earlier keep working. The role is only a declared fact: the core decides on it as before, a role the team does not have is still denied, and a line that disagrees with `--role` or with another such line refuses the launch. Run `kairo team roles sync --host claude-code --yes` to refresh generated wrapper agents.

## Reviews through a manually assigned, unevaluated seat (0.9.1)

A seat given with `kairo team assign` to a model that has no capability evaluation carries an acknowledgement for exactly that role, provider and model. With an effective contract, a linked review through such a seat runs under row `P12u` instead of `P12`: the launch is redirected to the seat's own model and a ledger row is written, but the row is in the operational class and gives no credit for selection or independence. The trace rows of the launch carry `override: true`, `capabilityUsed: "unverified"`, the row name and reason code `ROUTED_UNVERIFIED_OVERRIDE`. Because no review is recorded as evidence, the task's verification stays pending; nothing here turns the result into an accepted or verified task. Access, eligibility, quota and provider independence are decided before this row exactly as for `P12`. A seat with a capability evaluation, or one whose acknowledgement does not match, never reaches `P12u`.

The hook declares the rows it can apply in the launch facts (`rows: ["P12u"]`). A core that receives no declaration cannot get `P12u`: it answers the existing `P9` denial (`ELIGIBILITY_FAILURE`), with the qualification reason `capability_unverified` in the directive and the trace, and the standard `P9` text. With a plugin older than 0.9.1 a linked review on a manually assigned, unevaluated seat is therefore denied (`P9`) rather than run without credit.

## Contained launches and X7 (L1)

Containment is a property of the launch path, never of the absence of Bash: a role without the Bash tool can still write through other tools or a transport, so the lack of Bash is not accepted as a guarantee.

**Redirect of a contained role.** When the core resolves a native Claude launch to a role whose registry permission is `read-only` or `scratch-only` (`team-explorer`, `team-test-runner` and every other alias or `kairo-<role>` agent of such a role), it answers the existing `P12u` redirect, with the target carrying `containment: "read-only" | "scratch-only"`. The decision is a function of the role's permission and the original provider alone: no inference chooses the transport. It needs a caller that declares `rows: ["P12u"]` (this hook does), a route that resolved Claude for the role, and gives no credit (operational class). The hook launches `kairo-claude` with the usual metadata lines (`kairo-model`, `kairo-provider: claude`, `kairo-effort`, `kairo-role`, `Kairo-Execution-Id`) and no model alias; the wrapper runs `kairo team exec --provider claude`, which decides the launch again and runs the role under `srt` with deny-by-default writes:

- read-only role: the only writable paths are an execution-private auxiliary directory (`TMPDIR`) and `/dev/null`;
- scratch-only role: its assigned per-execution scratch root and the same auxiliaries;
- never the home directory, the project, `~/.claude`, `~/.codex` or another host's configuration.

`team exec` refuses the launch (nothing is spawned, no replacement provider runs) when containment cannot be verified: a platform other than macOS, a missing or unpinned `srt`, or a canary that finds a denied write allowed. A timeout is final and keeps the same profile. The write guard of read-only roles still denies tool writes in the auxiliary directory. The admission-bound `P12u` of an acknowledged seat, the Builder (`scoped-write`), the `kairo-*` wrappers and gentle-ai actors (`review-*`, `jd-*`, which keep their own launch contract) are unchanged. `kairo-claude` is rendered by `renderWrapperAgent("claude")` but is not part of the installed wrapper set: installing it, like activating this behavior globally, is a separate explicit step.

**Direct runs.** The allow-default `sandbox-exec` profile that used to wrap a read-only Claude on the direct `kairo run` path (it denied writes under the project root only, leaving the home writable) is retired. A read-only Claude launch with no contained profile is refused, with a pointer to `kairo team exec`; no read-only path keeps general write access to the home.

**X7 fails closed.** With no valid directive and nothing else deciding, the launch of a native Claude subagent (any `subagent_type` that is not a `kairo-*` wrapper and not a gentle-ai actor) is denied (`CONTAINMENT_UNVERIFIED`, row `X7`, nothing is launched, no credit, one `denied` trace row) with the remedy: launch it through its `kairo-*` wrapper (`kairo-claude` runs `kairo team exec` under `srt`), or restore the Kairo core (`kairo doctor`). Offline the hook cannot prove that such a subagent keeps the restrictions of its role. Preserved: `kairo-*` wrapper launches keep the unchanged X7 launch (team exec decides again), gentle-ai actors keep their pass-through, X1 (an explicit disablement) keeps the legacy launch, rows X2 to X6 and `XS` are unchanged. A missing, malformed, wrong-schema, unreadable or expired snapshot never authorizes anything: it is incomplete coverage (a launch of a wrapper stays X7) or, for a native subagent, the same denial; a current snapshot only ever adds a denial.

**Residual limits (not a complete protection).** The sandbox contains writes only: reads are not isolated, so a contained role can still read any file the user can. Processes of the same user outside the sandbox (other agents, the user's shell, hooks) can still write the same paths, so isolation between executions holds for the contained process, not against them. Live containment exists on macOS only; elsewhere the launch is refused. The behavior of a live Claude run under this profile (OAuth/keychain access, writes to `~/.claude.json`) is verified by canaries on disposable files, not by a model run.

## Known-reviewer snapshot (inactive until the launch protocol is activated)

With the launch protocol on, the hook reads one core-written file only when there is no valid directive and the core cannot even answer the admission status query (stage 2 row X7): `<HARNESS_HOME or HOME>/.harness/reviewer-snapshots.json`, schema `kairo.reviewer-snapshot/v1`, one entry per project with its roots, the approved team's Reviewer agent names, whether the admission contract was effective, and a validity of at most 24 hours that starts when the core wrote it. The hook resolves the location with the core's precedence (HARNESS_HOME first, else HOME) and never guesses: a base that is not a plain absolute path is a doubt.

The hook denies `ADMISSION_STATE_UNKNOWN` (row `XS`, nothing is launched) only when all hold: the launch has a task marker, the launch cwd equals a root or lies under it at a directory boundary for exactly one entry, the entry is valid and not expired, `admissionEffective` is true and the agent is in `reviewers`. Every other case is X7: for a `kairo-*` wrapper or a gentle-ai actor the launch continues unchanged without credit and the trace reason starts with `REVIEWER_SNAPSHOT_COVERAGE_INCOMPLETE (cause)`, which is never a successful denial and never claims the snapshot protected the launch. `review-*` with a task marker keeps its existing X3 deny, an explicit valid disablement keeps the legacy launch (X1), and the snapshot never grants selection, independence, credit or acceptance. The hook only reads the file; it never writes it and never renews the validity.

Enabling or disabling admission (`kairo team admission enable|disable`) updates or invalidates the entry inside that same operation, not through a later query. If the update cannot be written (lock held, unreadable file) the command still applies the contract change, prints a structured failure, exits 1 and never extends the previous entry's validity; run it again to retry.

## Launch trace facts (T3)

The hook reports, and the core persists as explicit fields of the routing trace, the directive identity (`directive.id`, `protocolVersion`, `row`, `action`, `reasonCode`, `traceClass`), the activation context, and what became of it (`application.result`: `applied`, `denied_by_host`, `refused_invalid` or `transport`, with its row). The trace records facts and grants nothing: `directive.credit` is the core's own matrix cell for the named row (a payload cannot raise it), a persisted `prevented` carries `enforcementEvidence: "declared"` and proves nothing about the host, and `REVIEWER_SNAPSHOT_COVERAGE_INCOMPLETE` is the structured `coverage` field with a fixed reason, never a denial.

Operational and continuity launches (P7, P13, P14, P15) write rows of their own kind and ledger class. They feed distribution and telemetry only: authorship, review and independence read evidence rows, mixed old and new rows for one attempt cannot satisfy credit, and the task state never goes beyond `REVIEWED_PENDING_PROVENANCE`. A trace write that fails is reported on the next row (`persistence.priorFailures`); a lost row is never read as "nothing ran".

## Context hydration and launch guard

The plugin is a thin adapter: Kairo core owns the Host Context Brief, the decision registry and the matching rules.

- **Context hydration.** `session.start` and a non-`precompute` main-conversation `session.compact` mark hydration pending. On the next main-conversation prompt the hook runs `kairo context hydrate --host claude-code` (bounded, 2 seconds). Non-empty output is appended to the prompt context once and clears the mark; empty output clears it; a failure or timeout keeps it so the next prompt retries. No call is made while nothing is pending.
- **Launch guard.** An Agent launch whose prompt has an `Allowed edit surfaces` heading runs `kairo decisions check --text=PROMPT --surface PATH` for each listed surface (the `--text=` form keeps a prompt that starts with dashes, such as a markdown `---` line, from being read as an option). Exit 2 denies the launch with the decision ids, their source paths and the `Decisions-Consulted:` remedy line to add. Exit 1, exit 3, a failure or a timeout allows the launch, except when a surface (after collapsing `.`, `..` and backslashes) points into `docs/decisions/`: then the launch is denied because the decision sources cannot be verified. Launches without the heading and `review-*` and `jd-*` actors pass untouched.
- **Registry writes.** A subagent `Write`, `Edit` or `MultiEdit` of `docs/decisions/registry.json` is denied with the instruction to register through `kairo decisions add`. The target is resolved against the working directory, `.`, `..`, repeated separators and backslashes are collapsed, and the comparison ignores case; any path equal to or ending in `/docs/decisions/registry.json` is denied, so symlinked-cwd spellings and subdirectory working directories are covered. Other `registry.json` files stay writable. The main session never writes the registry file directly, in any mode (see the orchestrator writes section).

Limits. A proposal made only in chat is not controlled, because the guard sees delegated prompts only. Hosts without this plugin are not covered by the launch guard. The plugin typings (`types/index.d.ts`) expose no supported post-compaction session start event, so Claude Code recovers on the first prompt after a compaction. Codex registers only `UserPromptSubmit` and exposes no compaction signal, so it receives the brief at session start and again at most every 20 minutes (`kairo context hydrate --once --refresh-after 1200`); that suppression needs the session id from the hook input (without one, Codex does not hydrate).

## Version and core compatibility (0.10.0)

This plugin ships with `@kal-elsam/kairo-runtime 0.37.0-beta.1` as built from the stage 02 branch and needs a core with the launch authority commands (stage 02 Unit 6, 49a24f11c, or later); the 0.37.0-beta.1 cores that shipped plugins 0.9.1 and 0.9.2 lack them. It carries the context hydration and launch guard of 0.9.2 (released from feat/host-continuity at 421788715) together with the launch authority contract of this release: the hook passes the launch's execution id to `kairo team check-agent --execution-id`, takes the launch grant with `kairo team grant-agent` at the launch boundary and settles it with `kairo team settle-agent`. An older core answers `Unknown option "--execution-id"`, which the hook treats as an incompatible core and denies the launch; it never fails open. Plugin and core are packed together in one managed distribution (`kairo runtime install`), so their versions stay paired.
