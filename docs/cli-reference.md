# CLI reference

Moved from the npm README. Day-to-day commands: `kairo status`, `kairo setup`, `kairo sync`, `kairo doctor`. `kairo help` shows common commands; `kairo help --all` lists everything.

## Team setup

`kairo team onboarding [--json] [--cwd DIR]` reads the project's team status
without running analysis or changing files. JSON contains `ok: true`, `state`
(`not_git`, `no_team`, `default_team`, `suggested`, `stale`, or `active`) and a
one-paragraph `ask` for the assistant to inject; `ask` is `null` for an active
team. A non-Git directory returns `not_git` successfully, not an error.

With no project strategy, onboarding reads the official default team once, the
same read-only path as `kairo team default` (account scope, persisted evidence
only: no provider process, no network, nothing written, no Git required). When
that read succeeds and the team has at least one recommended or provisional
seat, the state is `default_team` (also for a project without Git). JSON then
carries an optional `defaultTeam` object (`ok`, `recommendedSeats`,
`provisionalSeats`, `launchableSeats`, `provisionalOnly`, `authorized: false`,
`git`). The default team is a recommendation, not an operational permission: it
is never stored as a project strategy, the ask says it is not yet approved for
governed delegation, work continues inline, and project analysis is optional and
is not requested again after the user declines. A readable preset with no
recommended or provisional seat keeps `no_team` or `not_git` with its previous
text; `defaultTeam` then shows the zero seats. When the read fails the state
also stays `no_team` or `not_git`, and `defaultTeam` carries `ok: false` and an
`error`. A project with a `suggested`, `active` or `stale` strategy never reads
the default team.

The Claude Code router injects this advice on the first prompt when no routing
plan is available: ask before analyzing, reviewing a draft, refreshing a stale
team, or initializing Git. Analysis requires a user-chosen analyst and team
approval remains a separate decision. Declining continues without another ask
in that session; later prompts keep the standard planning reminder. Other hosts
can call this read-only command to obtain the same advice.

Run these commands from your Git project (or add `--cwd /path/to/project`):

```bash
kairo team analysts
kairo team analyze --analyst MODEL [--goal "TEXT"] [--timeout SECONDS] --yes
kairo team approve --yes [--proposal ID]
kairo team reject --proposal ID
kairo team roles init --yes
```

First list every currently executable analyst with `kairo team analysts`. Each row
shows its number, model ID, provider, access (subscription or API key), estimated
cost of one analysis, and provider quota tier. Missing cost or quota evidence is
`unknown`; per-token benchmark prices are not an estimate of an entire analysis.
Only routes supported by both the existing bootstrap analyzer adapters and
current project-team policy appear; adding an API key does not make an
unsupported provider executable. Current project-team policy permits Claude
and Codex; Cursor and OpenCode Go drafts cannot currently be read back.

Choose a model ID (or its row number from the current list):
`kairo team analyze --analyst MODEL --yes`.
The analyst time limit defaults to 600 seconds. Use `--timeout SECONDS` with an
integer from 60 to 1800 to change it. Invalid limits fail before any analyst runs.
A time limit failure returns `analyst_timeout` and numeric `timeoutMs` in JSON,
with a retry command in the human message. Other failures without a specific
next step show a redacted first-line `detail` (at most 300 characters) in text
and JSON, never the later analyst transcript. If an ID appears on multiple providers,
use the row number or `PROVIDER::MODEL`. Rows are ordered by provider/model identity,
not quality or price; row numbers refer to the current inventory and may change.
Without `--analyst`, a preview prints the list; `--yes` refuses and runs nothing.
An unknown or unavailable analyst gives a one-line error naming `kairo team analysts`.
When no analyst is available, the table is empty and `kairo team analysts` prints the cause. `--json` adds
`emptyReason`: `access_unverified` when Kairo can run a model but nobody has verified its paid access yet, or
`no_usable_provider` when no provider is usable. For `access_unverified` it also adds `unverified`, a list of
`{modelId, provider}`, and the text output names `kairo team verify-access --refresh` with what that step
consumes (one model call per Claude model, which counts against your plan or credits). The command itself
verifies nothing. `kairo team analyze --analyst MODEL` refuses a model whose access is not verified with the code
`analyst_access_unverified`, and its message names the same verification step.
Use `--goal "TEXT"` to give the analyst the project purpose. Without it, Kairo reads
`.kairo/goal.md` when present; otherwise it keeps today's analysis behavior unchanged.

Omit `--yes` to preview analysis or approval without running the analyst or
changing the team. With `--yes`, analysis runs only your chosen analyst once
against a sanitized project snapshot, spends provider usage, and saves a draft.
No retries or model fallbacks. Discovery reads provider metadata; it does not
verify model access, run analysis, or persist changes.

Use `kairo team show` to review the host-session orchestrator above the role, model, provider, and draft/approved status
in a read-only table before approval. Approval reuses the server-side integrity
and availability checks; a rejected approval leaves the draft unchanged.
When `kairo team approve --yes` is blocked, the failure lists each reason on its own line, and `--json` adds
`reasons` (a list of strings) next to `code: "approval_blocked"`. `kairo team show` prints the reason of a blocked
seat as a `ROLE: reason` line below the table, and `--json` carries it as `blockedReason` on that seat.

**Seat composition.** The table, the cells, the dropped list and the forecast of `kairo team show` come from one
composition: every catalog role is in exactly one of four states. `assigned`: needed, and the selector qualified a
model. `provisional`: needed, a model is shown but no capability evidence qualifies it (a standard-list seat, an unscored model, or a seat
with an evidence gap); the table marks it `(provisional, not launchable)` and a line
below gives model, provider, source, confidence and reasons. A provisional seat is never launched automatically and
this change promotes nothing. `unavailable`: needed, and no model is available; the table marks it `(unavailable)` and
the selector's own reason is printed. `dropped`: not needed, with its reason. `--json` keeps every existing field of
each `team` row and adds `state` (and `launchable: false` for a provisional or unavailable seat), and adds a top-level
`composition` with `seats`, `transitory`, `modelLoad` and `violations`. A role never appears as a seat and as dropped.

A role is needed when the profile floor, the analyst, the repository signals or the task goal asks for it. The goal
(`--goal` or `.kairo/goal.md`) is read with fixed English and Spanish keywords, no model call: a goal that asks to
implement, add, build, create, fix, write or develop code (implementar, agregar, corregir, crear, escribir, ...) needs
a Builder, a Technical Lead, a Quality Lead and a Reviewer (review applies once code exists), and a Test Repro Runner
when no test command exists yet; a goal that mentions tests (test, node:test, pytest, jest, spec, pruebas, ...) needs a
Test Repro Runner, even when no tests exist yet. Without a goal, the repository signals decide, as before. At most two
persistent seats per real model; the Project Analyst is transitory and reported apart (`composition.transitory`).
A needed role the selector could not seat stays visible with its real reason. If it can recover after a quota reset,
`kairo team show` includes that assignment in the `conditional forecast`, not as a seat available now. Dropped roles
are omitted from the forecast. A draft saved before this change renders with the same rules.

The show output also includes `suggestedMasterOrchestrator: {advisory, model, reason}` in JSON
and an explicitly advisory suggestion in text. It uses the existing non-frontier coordination
scoring and current eligibility; missing evidence yields a null model with a reason. The
suggestion is never stored as an assignment and never replaces the user's host session model.
JSON show is read-only. Text show retains the existing reform-notice acknowledgement; neither mode stores advisory assignments.

The Master suggestion considers only models the active host runs natively (Claude models inside Claude Code, Codex
models inside Codex), filtered before selection; a provider reached only through a bridge agent never hosts the Master.
It is ordinary selection, so the generation gate applies (see Official default team): a model superseded by its stored
published lifecycle (Anthropic deprecation, Codex `upgrade`) or by its catalog lineage is never suggested
(`justified_legacy` is only a recommendation). The host comes from the session (`CLAUDECODE`, the Codex session variables), `KAIRO_HOST` or `--host`. With no bound
host the suggestion is `model: null` with `reasonCode: "host_unknown"` and a reason starting with `host_unknown:`; no
provider is assumed. JSON adds `host` (the active host id or null), `reasonCode` (`host_unknown`,
`evidence_unavailable`, `no_qualified_candidate`, or null when a model is suggested), `sessionModel` (the host session
model only when the host accredits it, otherwise the string `"not accredited"`) and `criterion`
(`{capabilitiesOf: "Execution Coordinator", status: "starting_criterion", limitation}`): Master aptitude is not
measured, so the Execution Coordinator capabilities are only the starting criterion. Text adds the lines
`Session model: not accredited.` and `Starting criterion: Execution Coordinator capabilities; Master aptitude is not
measured; ...`. The command never changes the session model.

The Master section is one shared computation (G3): `kairo team show` and `kairo team default` render the same fields and
the same text lines, each over its own evidence (`team show` the snapshot or routing cache of the project, `team default`
the account evidence). It uses the final result of the shared selector with the generation policy, not only the host
filter. Besides the active slot above, JSON adds `recommendation` (for the active host: `provider`, `modelId`,
`displayName`, `configurationKey` `adapter::model::effort`, `effort` with `effortSource` `model` or `provider_fallback`
and `effortReason` (the same effort rule as `team route`, over the stored declared list or the provider fallback list),
`contextWindow` `{value, source, label}` (`unmeasured` without a stored declaration), `rankPosition` in the selector's
Execution Coordinator ranking and `aptitude: {status: "not_measured", reason}`), `recommendedVsSession`
(`{recommended: configurationKey|null, recommendedBy: "kairo", session, sessionAccredited, sessionChanged: false}`:
what Kairo recommends is kept apart from the session model, which is never changed) and `byHost`, one entry per
supported host session (`claude-code`, then `codex`), each `{host, model, reasonCode, reason, recommendation}` over that
host's native providers only. With an unknown active host the active slot stays `host_unknown`, and `byHost` still shows
both recommendations. Text adds `Recommended by Kairo: <configurationKey>; session model: <session> (never changed by
Kairo).` and one `Master for <host>: <provider>/<model> effort <effort> (...), context window <n|unmeasured>, rank <n>
for Execution Coordinator; Master aptitude not measured` line per host (`Master for <host>: none: <reason>` without a
candidate).

The read-only, escalation-only **Frontier Authority** seat requires a frontier model;
that authority may request evidence but never explores or implements. All cell leads and labor seats use non-frontier models.
Reviewer and Security Reviewer currently retain frontier access. **Delivery Coordinator** leads the Delivery
cell. Formation reports a null assignment and reason when a seat has no qualified tier,
rather than hiding it or assigning frontier to routine work.

### On-demand frontier escalation

Request a decision through the core escalation admission function, exposed as:

```sh
kairo team escalate --goal "Resolve contract conflict" \
  --authorized-file src/example.js --preserved-contract "Existing CLI output" \
  --acceptance-check "node --test" --work-budget "One decision" \
  --escalation-condition "Conflicting contracts" --to "Frontier Authority" \
  --reason uncertainty --evidence "Two incompatible contracts need a decision." --json
```

`--goal`, `--authorized-file`, `--preserved-contract`, `--acceptance-check`,
`--work-budget`, `--escalation-condition`, `--to`, `--reason` and `--evidence` are
required. Repeat the file, preserved-contract and acceptance-check flags for lists.
Optional `--decision-taken TEXT` may repeat; omission means no prior decisions.
All fields use the existing delegation handoff validator. Reasons are `risk`,
`uncertainty`, or `repeated_failure`; the target is exactly `Frontier Authority`.
Use `--cwd PATH` to select the project and `--json` for machine-readable output.

Success exits zero and returns `{ok:true, authority, budget}`. `authority` is the
existing cached route for the approved Frontier Authority seat, including `provider`
and `model`; `budget` contains `used`, `cap`, `remaining` and `windowDays`.
For example (authority route metadata omitted):

```json
{"ok":true,"authority":{"role":"Frontier Authority","decision":"ROUTED","provider":"codex","model":{"modelId":"astra","displayName":"Astra"}},"budget":{"used":1,"cap":10,"remaining":9,"windowDays":7}}
```

Only a successful admission spends one unit of the shared rolling seven-day,
ten-decision budget. Refusals exit non-zero and include `{ok:false, code, reason}`:
`invalid_handoff`, `frontier_authority_unavailable`, `escalation_budget_exhausted`,
or `escalation_budget_busy` (retry after the concurrent admission finishes).
Invalid handoffs, unavailable/stale/waiting authority routes and budget refusals do
not consume budget. Routing is resolved before admission; this command does not
refresh providers, launch a model, explore, implement, or replace the host session.
Router integration is deferred; hosts request decisions explicitly through this command.

An already-approved frontier analysis, coordination or verification assignment keeps its
current routing identity until re-approval. The existing `reapproval` notice names its seat,
saved model and new non-frontier recommendation (or explains that none qualifies). Routing
also exposes `reapprovalRequired` and `migration` for that seat. Entitlement, provider,
capability and quota checks still apply. Rebuild to review a compliant draft; new approval
must satisfy the current compatibility gate. Reading the notice never rewrites the strategy.

Use `kairo team rebuild` to recompute the team from the analysis already stored,
with today's model selection, capacity and catalog. It never calls a model or
the analyst and spends no usage. The preview table shows each role's old model,
new model and status (including `degraded`); nothing is written. With `--yes`
it saves the result as a draft you still approve with `kairo team approve --yes`.
Over an approved team, `--yes` files a pending proposal and the approved team
stays until you approve it with `kairo team approve --yes --proposal ID`. Without a stored analysis it refuses: run
`kairo team analysts` and `kairo team analyze` first.
Rebuild keeps your manual assignments (see `kairo team assign` below) that are still valid today. A
manual assignment whose model lost access, is no longer offered, is not eligible now or no longer fits
the role is not kept: the output names the role, the model and the reason (`Manual assignment not kept:
ROLE, MODEL: REASON`), and that seat goes back to what formation produces (no model, or the model
formation picks). Rebuild never writes a capability acknowledgement for a seat you did not assign, and
`--json` carries the same data in `manualAssignments: {kept, dropped}`. With no manual assignment the
output is unchanged.
`kairo team analyze --analyst MODEL --yes` over an approved team re-analyzes the
project and stores the result as a pending proposal; the approved team keeps
routing. The output lists the proposed roles and models, the proposal ID and the
exact approve and reject commands. `kairo team show` also prints a pending
proposal and its approve command.

While a proposal is pending, `kairo team approve` previews it (roles, old vs new
model, ID, source). `kairo team approve --yes --proposal ID` activates it and
`kairo team reject --proposal ID` discards it. The ID is never defaulted: a
missing or different ID refuses and names the current one. With no pending
proposal, `kairo team approve` approves the draft as before.

### Assigning a model by hand

Without Artificial Analysis data (no key, no cache) and without local role probe evidence, Kairo has no
capability evaluation for any model, so it never gives a seat to one on its own. Lead seats stay empty
with a reason, and roles the project needs that no model qualified for are listed without a seat. You can
fill them yourself:

```
kairo team assign --role ROLE --model MODEL [--yes] [--json] [--cwd DIR]
```

`MODEL` is a model id or a candidate key such as `codex::MODEL`. Without `--yes` the command is a preview
that changes nothing: it prints the old and the new assignment and every warning. With `--yes` it applies
that one role and that one model through the same preview and confirmation as the MCP tools
(`kairo_setup_plan` with `set_assignment`, then `kairo_setup_set_assignment`). `--yes` confirms that one
assignment and nothing else. It works only while the team is a draft. It refuses, and names the next step,
for an unknown role, an unknown or ambiguous model (pass the candidate key), a model whose access is not
verified (the model is never offered), a team that is not a draft, and an unscored model for an authority
seat (authority seats need a frontier model).

Kairo keeps four things apart:

- Verified access: the provider lets you use the model. Only models with verified access are offered.
- Approved assignment: you authorized that model for that role.
- Verified capability: there is valid evidence that the model meets the role's requirements, from
  Artificial Analysis data or from a local role probe.
- Verified result: a specific run produced evidence and passed the required checks.

An approved assignment is not verified capability, and neither is a verified result. When the chosen
model has no capability evaluation for that role, the preview and the result say so:

```
Capability is unverified for MODEL in ROLE: no capability evaluation is available for this role. The assignment is your decision and gives no capability credit.
```

and the seat records `capabilityAcknowledged: true` inside `overrideEvidence`, with the role, provider and
model it was given for; it counts only while the seat still has exactly that role, provider and model. A
record written without a role by an earlier build is not accepted: approval refuses the seat and prints the
command that repairs it, `kairo team assign --role ROLE --model MODEL --yes`, which writes a valid record. Only this explicit assignment writes that record, for that role and that model: setup, rebuild,
recovery, reform and approval never do, choosing another model replaces it and resetting the seat removes
it. Rebuild, recovery and automatic structural reform restore a manual seat only after the same check:
current access, provider eligibility, role class, the acknowledgement for that role and model, one provider for
all Builders and Reviewer independence against the formed team. A seat that fails is not restored; the
output (and the reform record, shown by `kairo team show`) names the role, the model and the reason, and the
seat is what formation produces. `kairo team approve --yes` accepts such a seat for its own model only. Every other approval rule still
applies: role class, one provider for all Builders, a Reviewer on a provider that no Builder uses,
availability, access, a non-empty team and no missing or blocked seat.

`kairo team show` (text and `--json`) marks such a seat `capability unverified, manual` in the Status
column, in a draft and in an approved team (`capability: "unverified"` and `assignmentSource: "override"` in
the JSON row). For each seat with no model, and for each role the project needs that has no seat, it lists
the models with verified access that can be assigned, `No capability evaluation is available for this
role.` and the command to run (`unassigned` in the JSON, with `assignable` and `command`). When no model
with verified access exists it says so and names `kairo team verify-access --refresh` with its
consumption. A role with no seat is not part of the team and does not block approval; after you assign
it, it is. Output for a team with none of these seats is unchanged.

A host-file pick (gentle-ai) for the role that names another model is ignored for such a seat; the route
answer says `host pick PROVIDER/MODEL ignored` and the trace row carries `hostPickIgnored`. A routed launch for such a seat goes to exactly that model: no pool, phase, tier band, fallback or quota
substitute replaces it. If the model cannot run (provider unavailable, quota exhausted, access lost, a
Reviewer on a Builder provider) the route waits or is refused with the reason. The route answer carries
`capability: "unverified"` and `manualAssignment: true` (read from the routing input cache, which also lists the unscored model identities, so the label does not depend on an evidence status the saved team does not hold) and says the assignment is manual. It goes away once real evidence exists for that model in the role. Every routing trace row recorded for such a
launch has `override: true` and `capabilityUsed: "unverified"`; other launches keep their values.

An approved team stored with pre-v2 role ids is migrated at read time (Architect, Planner and
Debugger (diagnosis) become Technical Lead, and so on). When several old seats with different models
collapse into one v2 seat, the highest-demand pick keeps routing and `kairo team show` prints a
re-approval notice that names each migrated seat, its old role ids and the model it now runs on,
and tells you to run `kairo team approve --yes`. `kairo team show --json` carries the same data in
`reapproval: {required, seats}`. Reading never rewrites the stored team and routing never waits on
the notice. `kairo team approve` previews the re-approval; with `--yes` it saves the v2 role ids,
clears the migration markers and keeps the original approval time (it records `reapprovedAt`).
`kairo plans approve` approves a task plan, not a project team.

### Team pacing

```bash
kairo team pacing
kairo team pacing --json
```

Reads cached account usage, observed usage samples and the project's launch
ledger. Missing or older-than-two-minute quota triggers the same routing-input
refresh as `kairo team route --refresh` (may probe providers and update caches).
If refresh fails, missing quota remains unknown, never a fabricated refill.
With `--no-wait`, pacing never refreshes inline: stale quota is reported as
unknown and one detached `kairo team route --refresh` starts (at most one per
project per minute), so the next read is fresh. Host hooks with a short budget
use it; the Claude Code `kairo-router` plugin calls
`kairo team pacing --json --no-wait` on every prompt.
Add `--cwd PATH` to select the project. Text uses local reset times, hours and
minutes, and one short line per measured provider. Providers without quota
share one trailing `No quota data:` line. JSON includes `providers`, each window's
`remainingPercent`, ISO `resetsAt`, `projectedRemaining` (fraction, possibly
negative), `tier`, `exhaustionInMs` and `expectedDeadTimeMs`, plus `writerCounts`,
`preferredProvider` and `nextWriter`. Projected values are estimates, not guarantees.

Next writer favors the smaller expected dead time (the maximum pause before
reset across the provider's windows), then less severe tier, later exhaustion,
larger projected remainder, and fewer Builder launches in the last seven days.
An exact tie selects Claude; no quota evidence yields no recommendation.

The `nextWriter` suggestion is not decided by quota alone (L2 U1): it is the writer of the
provider that the already computed eligible Builder route names (`team-builder` for Claude,
`team-builder-codex` for Codex), read from the cached routing with local reads only. With no
approved team, no eligible Builder route, a route that cannot be read, or a provider that has no
writer agent, `nextWriter` is `null` and the Pacing context line says no writer was selected.
`preferredProvider` keeps the quota preference as information. `writerCounts` counts a Builder
launch under the provider that really did the work: a launch whose agent definition dispatched
another provider than the requested one (see the configured identity under `team record-launch`)
counts under the configured provider, never as a writer of the requested one.

The Claude Code `kairo-router` plugin injects one short pacing context line per
prompt and refreshes pacing before subsequent work launches. Delegated launches
follow Kairo's per-launch route and equal provider split, not pacing
`nextWriter`, `preferredProvider`, or writer counts. Redirects retain
launch/outcome accounting and one exhaustion handover. No text in a user prompt
or an Agent field, including a bracketed `no-redirect`, skips launch rewrites;
it is ordinary text. Claude Opus subagents drop to Sonnet
at CONSERVE or CRITICAL; the orchestrator model never changes. Gentle-ai review
and judge actors are excluded only by their exact agent names (`review-risk`,
`review-resilience`, `review-readability`, `review-reliability`,
`review-refuter`, `jd-judge-a`, `jd-judge-b`, `jd-fix-agent`).

Main-session Edit, Write and MultiEdit calls over 20 changed lines are blocked,
regardless of quota tier. Lines are counted from replacement/content text,
summing MultiEdit replacements. The denial names Builder's real model and
provider from `kairo team route --role Builder --json`; if routing fails, it
still blocks with `Delegate it to the Builder role (route unavailable).`
Calls of 20 lines or fewer and subagents' own writes are allowed.
Routing failures continue to fail open.

Plugin `userConfig` fields `showContext`, `enforceAgents` and `showCodeGraph`
default to `true`. Set them through Claude Code's plugin configuration (`/config`), or in
`settings.json` under `pluginConfigs["kairo-router"].options`. The Kairo pane
shows quota per provider with its reset, the routed team, running work and
pending verdicts. The spinner names what is happening instead of a decorative word: the running delegation (`Builder · gpt-6.1-sol (codex)`, `+N` when several run) or the stage (`Thinking`, `Waiting for the model`, `Writing the answer`, `Preparing a tool call`, `Running a tool`). The model context owns quota, expected unused time, local reset and
next-writer line. Hiding a display surface does not disable routing. Pending
verdict reminders remain separate because they describe unverified results,
not quota. The hand-built team-pacing mod is a reference, not a second surface
to enable alongside Kairo; this command does not modify or retire it.

### Quota phases

```bash
kairo team plan
kairo team plan --all
kairo team plan --json
```

`plan` recomputes the forecast from stored analysis with today's quota using the
same path as the rebuild preview. No model calls, usage spending or writes.
Without stored analysis it exits with code 1 and tells you to run
`kairo team analysts` and `kairo team analyze` first. Add `--cwd PATH` to select
another project.

The first line identifies the current phase. By default, the table covers the
next 24 hours; `--all` shows the full forecast. Consecutive phases with identical
role changes share one row, with local date/time ranges. Each row lists only
roles differing from the ideal team, plus waiting roles and their reset time.

Each phase caps roles per model at `ceil(assignable roles / qualified models
with budget)`, never above 2. The cap has no overflow exception: when every
qualified model is full the role is incomplete with its restriction; provider-share
preferences cannot hide models with room.
Transfers must not increase the receiving provider's expected dead time: the
maximum, across its quota windows, of time until reset minus projected time
until exhaustion (never below zero), including the transferred workload's burn.
Otherwise, roles wait for their ideal provider's reset and show its time.

When every role waits, one line summarizes the wait until the next known reset.
Missing reset evidence is labeled `no reset data`. A wait's reset time may fall
beyond the displayed 24-hour range.
`--json` always prints the full, unmerged `phasePlan` itself, with or without
`--all`; rebuild JSON also includes `phasePlan`.
`kairo team show` adds one current-phase/next-change line only when a stored plan
exists. `kairo team route` prefers a changed current-phase assignment from its
qualified pool, subject to live eligibility, entitlement and task admission;
otherwise existing routing remains unchanged. Show and route use the stored
forecast; `plan` previews a fresh forecast without changing the approved team.

New analyses and rebuilt strategies include `phasePlan`: `idealTeam` preserves
`projectTeam`, while `phases` carry ISO `startsAt`/`endsAt`, exhaustion/reset
`events`, per-provider `budgets`, and the qualified `team` for that interval.
The pure forecast uses blended observed burn through the latest known reset;
both 5h and weekly windows constrain availability. Refill projections assume
that burn continues, not guaranteed throughput. Unknown burn stays unknown;
measured weekly conversion supplies burst units only when enough samples exist.
Phases preserve role quality floors, owned evidence and the strict role cap.
A role without a qualified budgeted assignment has `model: null`,
`assignmentState: "waiting"` and `waitUntil` (ISO reset time, or `null` when
unknown).


Analysis and rebuild apply a strict per-model cap of
`min(2, ceil(assignable roles / qualified models))`: no path, option or
configuration lets a model hold more than 2 roles. The host-session orchestrator is
excluded. A qualified model passes eligibility and the quality floor for at
least one assignable role. For example, 12 roles and 7 qualified models means
at most 2 roles per model. If the best model is full, Kairo selects the next
qualified model with room and explains the cap-driven move in the role reason.
The cap is never exceeded. When no qualified model has room, Kairo first looks
for a valid composition: it moves an earlier seat to another floor-qualified
model with room so the freed model can take the role, and explains the move in
the role reason. If none exists, the role stays unassigned: the team is
incomplete, the entry has `failureCode: "model_cap"`, the violated `restriction`
and `discardedCandidates` (each candidate with its reason), and an incomplete
independent-review seat makes analysis fail with the same restriction and
candidates in the message. Floors and Builder/Reviewer provider independence are
never relaxed to fill a seat.

The provider cap of 3 technical roles is a soft target. A provider may end with
more when the qualified alternatives would cost more, lower quality or hurt
availability; no seat is moved to a costlier model only to respect it. Each seat
past the target carries `selection.providerCapExcess` with `target`,
`providerRolesAfter`, the `reason`, and every evaluated alternative with
`candidateKey` and `discardedBecause`. The model cap of 2 is never relaxed for it.

When the lineage inventory is passed (the global `aiTeam` and `efficientTeam` of the models snapshot, and the project strategy built from that snapshot, whose
`qualityTeam`, `efficientTeam` and phase teams carry the same `selection`), the `selection` of a seat also carries the additive generation evidence: a
`generation` object on each `evaluated` row (`status`, `successor`, `successorResults[]`, `pendingReasons[]`, `basis`), the diagnostic rows of models outside
the candidate list in `generationDiagnostics`, and `generationTrace` on a seat held by a dominated predecessor. They are explanation only and never exclude or
promote a model (see `docs/intelligence.md`, "Generation competitiveness"). Without the inventory none of these fields exists. `aptitude-plan` roles gain
`upgrades`, and the access plan and the implicit verify sweep order a pending successor of a verified lineage first, within the same probe cap and at most
half of it.

All team setup commands accept `--json`. Preview responses have `ok`, `action`,
`applied: false`, `strategyStatus`, and either `analyst`/`spend` or `team`/`warnings`.
`analysts` returns `analysts` rows (`number`, `modelId`, `provider`, `candidateKey`,
`access`, `estimatedCost`, `quotaTier`). An analysis preview without a selection
returns those rows and `message` instead of `analyst`/`spend`.
Applied responses have `applied: true` and the shared setup result. `show` returns
`ok`, `action`, `strategyStatus`, and `team` rows (`role`, `model`, `provider`,
`status`). Errors exit non-zero with `ok: false`, `action`, `code`, and a one-line
`error` naming the next command. Confirmation targets stay inside the process;
there are no tokens to copy.

MCP alternative: `kairo_setup_plan`, `kairo_setup_run_analysis`, and
`kairo_setup_approve_team` use the same setup operations.

## Generate the project role catalog

After that approval:

```bash
kairo team roles init --cwd /path/to/project --json        # preview, no writes
kairo team roles init --cwd /path/to/project --yes         # write .kairo/roles.json
```

`init` reads the same active approved strategy as `team route`. Without it,
init exits non-zero and writes nothing. It never analyzes the project, launches
a model, probes a provider, or changes installed agents.

Discovery reads Markdown agents in Claude Code, OpenCode, Cursor and Gemini
role directories and TOML agents in Codex role directories, at both project and
user scope. OpenCode also reads `$XDG_CONFIG_HOME/opencode/agents` (default
`~/.config/opencode/agents`). Kairo role and bridge files are ignored.
Name, description and model metadata are read; execution wrappers identify
`codex exec`, `opencode run`, `cursor-agent` or `gemini`. Otherwise Claude
aliases/IDs map to `claude`, GPT/OpenAI IDs to `codex`, Gemini IDs to `gemini`,
and `provider/model` keeps that provider prefix. Unknown providers are reported,
never inferred from the host.

Exact role IDs and existing agent aliases win. Otherwise provider suffixes are
stripped and role-name tokens match catalog IDs. `researcher` matches the
`Researcher` catalog role, an available responsibility that no team seats by
default: it is registered only when the approved team seats a Researcher, and is
otherwise unmapped with the reason `Role Researcher is not in the analysis-approved
team`. Capabilities are never invented. Roles must belong to the approved team
(workflow roles may use their approved source role).
Ambiguous or unmatched agents appear under `unmapped` with a reason.

The preview includes `roles`, `unmapped`, `conflicts` and `warnings`. New agents
use `{ "name": "team-builder-codex", "adapterId": "codex" }`. Existing entries,
fields, aliases and first provider-specific launch targets are preserved;
conflicts are reported. `--yes` atomically adds missing agents, with an exclusive
collision-safe `.kairo-backup.<timestamp>[-n]` backup when replacing an existing
file. An unchanged second run writes nothing and creates no backup. Invalid
existing catalogs and symlink targets are refused rather than overwritten.

## Host-independent tool guard

```bash
printf '%s' '{"host":"codex","role":"Execution Coordinator","tool":"Bash","command":"git status"}' | kairo team guard --json
```

Reads one JSON object from stdin: `host`, `role`, `tool`, optional `command`
(shell calls), `paths` (actual write targets) and `agent` (the agent a native
launch requests). A missing role denotes the session orchestrator. Prints
`{ "allow": true|false, "reason": "..." }`; exit 0 allows, exit 1 denies, including
malformed input. No policy, provider, or service initialization is needed. A native
agent launch it admits (Codex `spawn_agent`, OpenCode `task`) also passes the launch
gate of the project in the working directory, the same rule as the Codex guard hook:
while that project's launch authority is active the launch is denied with the reason
(see "Launch authority on the launch path"). Only such a launch reads the project's
admission activation; every other call reads no state.

Delegated callers (Claude Code, L2 U5). `"delegated": true` marks a call made by a subagent, and
`"callerAgent"` carries the agent type the host reports for it (the router plugin takes it only from the
host's own agent list, `$.agent.list()`: exactly one row for the event's `agentId` with a non-empty
`type`; the event's own fields, the prompt and the environment are never read, and no usable row
sends no `callerAgent`). The role is resolved from that name with the
same rule the Codex and OpenCode hooks use; a role field in the call is ignored for a delegated
caller, and a delegated call with no usable agent type has no role, so it can never deliver.
`"scope": "delivery"` asks only the delivery question: a call that names no delivery operation and
does not touch the authorization store is allowed (the host decides everything else); anything
else is decided as below. The router plugin asks the core for a Bash call that can deliver
(`git`/`gh` with `push`, `api`, `pr`, `release`, `send-pack`, `eval`, `xargs`, `base64`), for a
Bash call whose text no regex can read as a command (a `$` expansion or substitution, a backtick,
a backslash, a glob or brace in a path word: the core classifier decides, never the prefilter),
for a write tool whose path names the authorization store, and for every call of a Deliverer-named
agent (complete guard, no scope). A core that cannot answer denies: a delivery call has no
fail-open path. `--cwd PATH` selects the working directory of the call (default: the process
directory).

### Control plane (L2 U2)

L2 U2 (T15, S13, L48) and its simplification (T16, S14, L49) add one class to the same `kairo team guard --json` decision, decided by caller surface. The surface comes from
trusted context only, never from the prompt, a `role` field, `callerAgent` spelling, the payload's `env` or a file the caller can write:

- **Identified descendant**: a delegated Claude Code agent (`"delegated": true`, the type from the host's agent list), a child session of OpenCode or a named subagent of Codex
  (the host gives the role), or an execution of a scratch-only role whose identity the runtime set in the guard's own environment.
- **Ambiguous surface**: Claude Code calls that are not delegated, and every Codex call that names no subagent. The top-level session and the own hook of a `team exec` child look the
  same there, so no ambiguous surface holds main-session authority.
- Anything else (the OpenCode primary session, a caller with no host) is unchanged.

Every denial carries a stable code (a `code` field in the decision and the code in parentheses at the end of the reason):

| Code | Meaning |
| --- | --- |
| `privileged_operation_denied` | The launch class, denied on an ambiguous surface for every caller, and every privileged operation, denied for an identified descendant. Launch class: `team exec`, `team task-stash`, `team grant-agent|settle-agent`, `team admission enable|disable|activate|activate-isolated`, `team delivery authorize|revoke`, `runtime` other than `status`, the global commands (`install`, `setup`, `sync`, `update`, `upgrade`, `uninstall`, `rollback`, `init`, `components`, `run`, `start`, `resume`, `shell`, `orchestrator`, `continue`), a host agent CLI launch (`claude`, `codex`, `opencode`, `gemini`, `cursor-agent`, except version, help, plugin, mcp, config, doctor, auth, completion, update and model queries) and any command word built at run time. Equivalent surfaces are read too: absolute or managed `node .../cli.js`, `bin/kairo.js`, `npx|pnpx|bunx|pnpm dlx` packages, `sh|bash|zsh -c`, `eval`, `env`, `xargs`, `timeout`, `nohup`, and inline interpreter code (`node -e`, `python -c`, heredoc or piped scripts) that names the vocabulary. An identified descendant is also denied the operational records `team verdict`, `team record-*`, `team approve|reject|apply|assign|rebuild|use|default`, `team roles init`, `decisions add`, `intelligence aptitude-run` and the MCP tools `kairo_execute_plan` and `kairo_cancel_execution`; on an ambiguous surface those records stay available (they grant no launch authority). |
| `delegation_denied` | An identified descendant launched a child (`Agent`, `Task`, Codex `spawn_agent`, OpenCode `task`). Delegation is centralized in the orchestrator; descendants never launch, whatever the agents involved. |
| `control_plane_write_denied` | A descendant's write (tool path, redirect, `cp`, `mv`, `rm`, `tee`, `sed -i`, `install`, `ln`, `dd`, `tar -C`, `curl -o`, ...) reaches the Kairo home `<home>/.harness` (except `scratch/` and `worktrees/`), an ancestor of it, the plugin install `~/.claude/plugins`, `~/.claude/settings.json` or `~/.codex/hooks.json`. Paths are resolved physically (links, `..`, `.`, `cd`) and `$HOME`, `${HOME}`, `~`, `$HARNESS_HOME` expand; a path built from an unknown variable that still names a control-plane marker is denied. |
| `control_plane_read_denied` | A descendant's read reaches `authority.key` or the delivery store `delivery-authorization.json`: a read tool, `cat`, a redirect from it, a glob that can match them, a copy, a directory walk that reaches the Kairo home. |

What stays available to an identified descendant: its project files, its worktree under `<home>/.harness/worktrees/`, its scratch root under `<home>/.harness/scratch/`, read-only Kairo
commands (`team route`, `team admission status`, `team guard`, `team check-agent`, `runtime status`, `decisions list`), `claude plugin test`, `codex --version`, ordinary development commands and
reading anything else. The delivery class and its denial text for the delivery store are unchanged.

**Administration, recovery and rollback** (`runtime install|sync|rollback|recover`, `team admission`, `team task-stash`, `team exec` ...) run only from an external terminal, the CLI run
directly. No tool call of an agent surface runs them, the top-level session included: the router hook asks this guard for every command that can name one, and a guard that cannot answer denies.

**The only launch path** is the Agent tool with the router hook's host-side hand-over (`kairo team task-stash` run by the hook). The hook records every hand-over in its in-memory session
state with the agent type it was handed to. A delegated bridge agent's `team exec --task-sha256 D` is allowed only when the hook sends the fact `handoverBound` (the digest is in this
session's record, handed to this agent type, unused, and is marked used before the core is asked: single use); the core denies a bridge exec without it, so possessing a digest never
authorizes. A hook reload or a new session starts with an empty record, so an unknown digest, a lost context or an unlisted agent is denied. The bridge agents: `kairo-codex`; `kairo-claude`
only for the contained P12 transport (`handoverContained`, which the hook sends only for a hand-over of a contained route). The other bridges (`kairo-opencode`, `kairo-opencode-go`,
`kairo-opencode-zen`, `kairo-cursor`, `kairo-gemini`) are disabled at the authorization points: the guard (`team exec` from them is denied), `kairo team check-agent` and `kairo team grant-agent` (both refuse them with `<name> is disabled: only kairo-codex (and kairo-claude for the contained transport) are authorized bridges. Nothing was launched.`). Their adapters and registry entries are unchanged. `check-agent` knows names only: `kairo-claude` passes it, and its containment (P12 only) is decided by the guard (`handoverContained`) and the hook. The uncontained `kairo-claude` transport (a routed Claude model
with no Agent-tool alias) is disabled: the launch is denied with a reason (the T6b rule that no path keeps the agent file's model stays).

Residual paths and limits (not guarantees; L23 stays open):

- Code that builds a command or a path at run time (a script file or an interpreter program that assembles `kairo`, a host CLI or a control-plane path) is a residual path; only inline code that names the vocabulary and command words built at run time are recognized.
- A same-user process outside the host tool boundary (a shell the user or another program runs, an editor, an OS job) can write `authority.key`, the contract, the hand-over directory and the delivery store. The guard governs tool calls inside the supported host boundary only.
- The hand-over binding is session + agent type + single use: it is not bound to the agent id of the invocation (a foreground launch gives no id before the child runs), so two bridge agents of the same type in one session are told apart only by which one presents the digest. The attempt record itself (project key, expiry, digest) is enforced by `team exec`, not by the hook.
- The runtime sets the execution identity (`KAIRO_EXECUTION_ID`) only for scratch-only roles, so a Codex or OpenCode execution child of any other role has no trusted identity channel (it is an ambiguous surface on Codex, where the launch class is denied for every caller, and the primary session on OpenCode); control-plane writes on an ambiguous surface are as before.
- Codex workers: a governed `team exec` child (a launch with a role: worker or reviewer) is started with `-c agents.enabled=false` (top level, before `exec`), the native Codex setting that removes the collaboration tools (`spawn_agent`, `followup_task`, `interrupt_agent`, `send_message`, `list_agents`, `wait_agent`) from the tool list the model is given (L2 L52). That is tool exposure, observed on codex-cli 0.175.0 with `codex debug prompt-input` (it renders the model-visible tool list without a model run): with the setting the `collaboration` namespace is absent, under the default config and under the user's. The earlier pairs `--disable multi_agent --disable multi_agent_v2` are still passed (the CLI accepts them) but were observed NOT to remove the namespace, so they are credited with nothing. The effect on a real launch is credited only by that run's rollout (`additional_tools` without `collaboration`); no model run verifies it here. `checkCodexArgv` accepts exactly `-c agents.enabled=false`, once, and no other `agents.*` setting. A launch with no role (and a strict write launch with no role) does not get them. The guard's denial of a named subagent's `spawn_agent` is the backstop, but a Codex call that names no subagent (the exec root child with no agent_type, and the interactive session's own) is an ambiguous surface: its `spawn_agent` is allowed by the guard (so the orchestrator keeps delegating), and only the launch authority (while active) and the setting above restrict it. Claude contained workers (`--tools Read,Grep,Glob[,Edit,Write[,Bash]]`, `claude-write-containment.js`) have no Agent tool.
- No operating-system sandbox is claimed: the writable roots of the Codex sandbox are not verified here.

### Delivery authorization (L2 U5, MA55)

```bash
kairo team delivery authorize --operations push,pr-create,pr-comment [--expires-in 30m] [--remote NAME] [--branch NAME] [--yes] [--cwd PATH] [--json]
kairo team delivery revoke [--branch NAME] [--cwd PATH] [--json]
kairo team delivery status [--cwd PATH] [--json]
```

Delivery (`git push`, `gh pr create|edit|merge|ready|comment|close|reopen|review|lock|unlock|update-branch|revert`,
`gh release create|edit|delete|delete-asset|upload`) is allowed only for the Deliverer role (the
`authorized-delivery` permission) and only while a human-created record matches the repository
at the moment of the call. The role registry permission alone never delivers. Records live in
`<home>/.harness/sessions/<projectKey>/delivery-authorization.json`, beside the admission
contract, outside the repository, mode 0600.

- Creation: `authorize` previews without `--yes`; `--yes` needs an interactive terminal on
  stdin and stdout (the `admission enable` pattern), so run it in your own terminal. That check
  prevents accidents; like the admission one it is not a barrier against processes under the
  same user. The record binds the project (key and physical root), the remote (name, URL and push
  URL as git reports them), the checked-out branch, the HEAD commit, an explicit list of
  operations (required; `push`, `push-force`, `push-delete`, `pr-<verb>`, `release-<verb>`) and an
  expiry (default 30 minutes, at most 24 hours). One record covers every listed operation until
  it expires: no per-command confirmation. Authorize the commit you want delivered, after it
  exists: a later commit changes the SHA and needs a new authorization. `revoke` is the rollback
  and needs no terminal.
- Matching: a call is allowed only when the project, remote, branch, HEAD commit, every operation
  and the time all match. `git push` must name the remote and exactly one branch
  (`git push origin BRANCH`, `HEAD`, `BRANCH:BRANCH`; flags other than `-u`, `-n`, `-q`, `-v`,
  `--force*` and `--delete` are refused). `gh` acts on the repository it resolves from the
  remotes, so it is allowed only when the repository has exactly one remote, and `gh pr edit|merge|ready|comment`
  accept no selector (they act on the pull request of the current branch). `-C`, `-c`,
  `--git-dir`, `--work-tree`, `--repo`, `--hostname` and a `cd` in the same command are refused
  (they point at another repository), and `gh api` writes and `git send-pack` can never be
  authorized.
- Integrity: the store is validated on every read (regular file, not a link, owned by the current
  user, not group- or world-writable, known schema, every record well formed, keyed to this
  project, at most 24h long, operations from the vocabulary). Anything else authorizes nothing.
  The guard denies, for every role including the orchestrator, any write tool target, redirect
  or command text that names the store (or `delivery-auth*`) and any `team delivery authorize`
  run by an agent.
- Every host reaches the same decision through `kairo team guard`: the router plugin for the main
  session and for subagents, the Codex guard hook (now forwarding the hook `cwd`) and the OpenCode
  guard plugin. `kairo-claude` and `kairo-codex` are transports, not roles: they hold no delivery
  permission and `kairo-claude` stays excluded from launching the Deliverer (its child session is a
  main session, which never delivers). The Deliverer launches only through its role agent
  (`kairo-deliverer`), whose model and effort come from Kairo routing (Claude or Codex only).

Fail closed (R5). A command whose delivery status cannot be established is opaque delivery: denied
for every role, never authorized by a record. Opaque are a command word the shell resolves at run
time (a `$VAR` or `${..}` or `$(..)` or backtick in the program name, a glob or brace expansion in a
path word, for example `$(echo git) push`, `$X push`, `/usr/bin/g?t push`), a git verb or gh noun
built at run time (`git $V origin x`), `eval` and `sh -c` of a text built by the outer shell
(`eval "$X"`, `sh -c "$CMD"`, `bash -c "cd $DIR && npm test"`: use single quotes or write the text
literally), and a remote or command-text runner (`ssh`, `su -c`, `tmux`, `screen`, `watch`, `script`,
`at`, `parallel`, `env -S`) whose text names git or gh with a delivery verb. A runner that reads its
command text from stdin (`at`, `batch`, `ssh` with no remote command) fed by a pipe or a here-document
is read like `echo ... | sh`: `echo 'git push origin main' | at now` and `printf 'git push\n' | batch`
are opaque, while `echo hello | at now` and `git log | less` are not. A backslash inside a
word is removed like the shell does, so `g\it push` and `\git push` are the plain push. Ordinary
commands (`git status`, `git log`, `gh pr view`, `npm test`, `make build`, a `$HOME/bin/tool` path)
are not opaque. The router plugin text guard reads backslashes the same way.

Residual risk (the guard is a pre-check on a tool call, not a sandbox, R5): the recognizer reads
the command text, so a program that builds or runs a push itself (code assembled at run time, a
git alias, a hook, a script that calls git) is not seen unless its command text names git or gh
and a delivery verb (an interpreter command that does is denied as unreadable); `make publish`,
`npm run release` and a git alias are not seen. A role with the
`scoped-write` permission and ambient git credentials can therefore still push through such a
path; the same holds for a process of the same user that writes the record file directly, and for
the Claude Code tool paths no hook sees (an MCP server that pushes, a tool that does not pass
through a PreToolUse hook). The check also trusts the working directory the host reports for the
call. These are named, not closed: removing the ambient credential from non-delivery roles is
the only complete control.

Codex registration: the prompt pacing hook (`UserPromptSubmit`) and this guard
(`PreToolUse`) are planned separately in `~/.codex/hooks.json`. `kairo setup`,
`kairo sync` and `kairo update` keep pacing current but never add the guard; a
guard that is already registered stays in place and is only repointed to the
current runtime, without duplicates. Registering the guard is a separate,
explicit activation. Uninstall removes only Kairo-owned entries; other
`PreToolUse` and third-party hooks are preserved.

Registry permissions govern writes: Builder `scoped-write`, Documenter
`docs-only` (`docs/` and root README/CHANGELOG/CONTRIBUTING/LICENSE files),
Test Repro Runner `scratch-only` (writes only inside the private per-execution
scratch root `<home>/.harness/scratch/<executionId>` that `kairo team exec`
creates for that run with mode 0700, plus `/dev/null`; outside `team exec`
there is no root and every scratch-only write except `/dev/null` is denied,
fail closed). This is a pre-check, defense in depth, not a containment
boundary: processes of the same user, including child hooks and other Kairo
agents, can bypass it, and the root is removed best effort without recursive
deletion (an entry that is not the one created is left in place and reported).
Real containment of Claude read-only and scratch-only roles is `kairo team exec` under
`srt` (see "Contained Claude launches"); the pre-check above stays defense in depth.
Deliverer's `authorized-delivery` permits `git push`, `gh pr
create|edit|merge|ready|comment`, and `gh release create`, not source edits.
Read-only roles, including the orchestrator and Execution Coordinator, may
inspect, run tests and Kairo commands, and create local git commits. Unknown
tools or unrecognized command effects fail closed for restricted roles.
Restricted roles also cannot set environment assignments (for example
`GIT_PAGER=x`, `GIT_CONFIG_*`) other than `CI`, `NODE_ENV`, `FORCE_COLOR`,
`NO_COLOR`, `TZ`, `LANG`, `LC_ALL` and `TERM`; `find` write/exec actions,
`uniq` with an output file, `rg --pre`, `git grep -O` and `node` other than
`node --test` are denied. File descriptor duplication such as `2>&1` is not a
write; `>file` and `&>file` are.

This is a conservative lexical preflight, **not a shell sandbox**: allowed
programs, tests and commit hooks can have side effects. Hosts must bind the
role and target paths from trusted execution context, enforce the handoff's
edit surfaces, and apply their sandbox. This slice does not install host hooks.

Delegation validation is pure: `validateDelegationHandoff` requires `goal`,
`authorizedFiles`, `preservedContracts`, `decisionsTaken`, `acceptanceChecks`,
`workBudget`, and `escalationCondition`. Text fields are nonempty strings;
files/contracts/checks are nonempty string arrays; decisions may be empty.
File surfaces must be bounded repository-relative paths or narrow globs:
leading wildcards, trailing-slash directories, `**` globs, `*` segments, `~`
and drive-letter paths are rejected.
`validateWorkerResult` requires a string `diff`, nonempty string-array
`evidence`, and string-array `blockers` (empty allowed); a result carrying an `approved` field is rejected. Validators return the
original value or throw `DelegationContractError` with `code` and `field`.

## Cached project routing

### Verify model access

```sh
kairo team verify-access --cwd /path/to/project
kairo team verify-access --refresh --cwd /path/to/project
```

Without `--refresh`, reads cached Claude/Codex evidence and prints its age without
provider processes or writes. Cached display does not recheck account identity.
Missing or expired evidence is reported as unverified with a refresh instruction;
Claude evidence expires after seven days, Codex's last-good catalog after 24 hours.

`--refresh` checks configured Claude and Codex providers only. Claude wraps the
existing per-model entitlement verifier (up to 12 sequential probes, with a cost
statement before probing). Codex requests the live account `model/list`; its
allowed models are catalog evidence, **not completed execution probes**. Both use
the existing stores consumed by routing; no new cache format is introduced.
Each provider lists allowed, rejected and unverified counts, model reasons and
age. `--json` returns the same evidence. An explicit denial is a successful check
with a rejected model; missing evidence or a failed auth/catalog/entitlement probe
exits nonzero and identifies the failure. A refresh failure is never masked by an
older successful cache entry in the command's output. Other providers are not checked.

Owner-consent credit families (currently Fable, matched as a whole segment of the
normalized ID) are excluded from access-plan checks and implicit sweep/refresh
probe candidates, even with verified allowed evidence already stored. `--refresh`
does not authorize credit-family probes; `team verify-access` has no model-specific
consent flag. Confirming the access-plan runner executes only its pending planned
checks and does not bypass this exclusion.

Billing policy (charge prevention). Every governed inference path passes one
billing decision before anything is spawned: entitlement probes (including the
human-confirmed single-model analyst verification), the analyst default and the
analysis launch, the Master Orchestrator suggestion of `team show`, the default
team and its formation, standard-list candidates, the automatic execution pool,
routing alternatives and fallbacks of `team route`, `team exec` launches and
capacity switches, run-supervisor Claude launches, quick ask questions to Claude,
the aptitude planner intake (a blocked model is reported under `billingBlocked`
and never planned), and operational aptitude runs. A model has one of four billing
states: `subscription_included` (Claude haiku, sonnet and opus lines; a Codex
model the account catalog lists as visible) is the only executable state;
`conditional_subscription` (the credit family, Fable) stays blocked while no
verifiable evidence of inclusion exists; `additional_credits` is never run
automatically; `unknown` (an unrecognized Claude line, a hidden or unlisted Codex
model, or a launch without an explicit model) is blocked until verified. An
entitlement of `allowed` proves access only and never changes the state. A
blocked model is never probed or spawned; outputs report `billing_blocked` with
the state and reason, for example `team exec` exits `1` with
`Launch refused: claude-fable-5-1 is blocked by billing (conditional_subscription): ... Nothing was launched.`
Fable stays listed in the catalog and in `team show` evidence.

The decision is taken on the effective model and configuration the launch would
really run, not only on the requested name. A Claude alias (`sonnet`, `opus`,
`haiku`) remapped by `ANTHROPIC_DEFAULT_SONNET_MODEL`,
`ANTHROPIC_DEFAULT_OPUS_MODEL` or `ANTHROPIC_DEFAULT_HAIKU_MODEL`, in the launch
environment or in the `env` block of the Claude settings files (user, project,
project local, Claude Code managed settings), is evaluated as the model it resolves to; the background and
subagent models a child would also run (`ANTHROPIC_SMALL_FAST_MODEL`,
`CLAUDE_CODE_SUBAGENT_MODEL`, the haiku remap) are evaluated too, and every
candidate value must be included. Claude Code managed settings are read with the
highest precedence (macOS `/Library/Application Support/ClaudeCode/managed-settings.json`,
Linux `/etc/claude-code/managed-settings.json`), under the same rule as every settings
file: only a regular file of at most 1 MiB is read, and one that exists but cannot be
read blocks. A `--settings` value is read only for an argv Kairo builds itself (it builds
none for `claude` today); a host session the user started with `--settings` cannot be
seen. A remap to an unrecognized identity, or an
unreadable settings file, is `unknown`. Case never matters (`FABLE`, `Claude`).
A configuration variant (`-fast`, `-1m`, `[1m]`, `-thinking-*`, `-no-zdr`) is
`unknown`: no verified evidence shows its billing is included. A Codex launch
without an explicit model resolves its model from the Codex config `model`
(project `.codex/config.toml`, then the user config; skipped when the launch
passes `--ignore-user-config`, as architect and review runs do), else the
account catalog default, validates it against the last good account catalog
(`model/list`) and passes it explicitly; an unresolvable, hidden or unlisted
model, or a missing catalog, refuses the launch. This applies to quick ask,
run-supervisor Codex launches, architect and review runs and `kairo continue`.
A refused model is never replaced by another one.

The STALE fallback of `team route` (routing inputs missing or stale) revalidates
billing: an approved model the policy does not admit is not offered; the route
answers `STALE` with `provider` and `model` null, the assignment under
`blockedAssignment` (with its `billing` state and reason) and the reason in
`why`. `kairo team roles sync` never writes a billing-blocked model into an
agent file and never writes the file without a model (an absent model inherits
the host model): the role gets no file and a note
`ROLE: billing-blocked, no role file written: ...`. A file written by an earlier
sync is left as it is; remove it or run sync after the team changes.


A Claude probe that times out on every attempt (two attempts) is stored as a distinct
technical result, `probe_timeout`, in the same entitlement file (with `probedAt`,
`attempts`, `timeoutMs` and `cause: "timeout"`; no prompt or output text). It is
not a denial and it grants no access: the model stays `unverified` and is not
routable, exactly like an untested model. Each `--json` model row carries an
additive `evidence` field: `allowed`, `denied`, `probe_timeout`, `temporary_limit`,
`expired` or `never_tested`; a timeout row also carries `probe` (`outcome`,
`probedAt`, `attempts`, `timeoutMs`). Text output marks it `unverified (probe_timeout)`
and adds `(N probe_timeout)` to the provider's counts. A timeout never replaces
`allowed` or `denied` evidence that is still within its seven days: it is recorded beside it
as `lastProbe`, and the access status stays. A later allowed or denied probe overwrites
a timeout. A timeout expires after 30 minutes (until then an implicit sweep does not
re-probe the model); afterwards the model reads as `never_tested`, with the timeout
kept as `lastProbe`, and a re-probe is permitted. Files written before this status
load unchanged.

### Provider preflight

```sh
kairo team preflight [--refresh] [--cwd PATH] [--json]
```

Account-level quota, model access and Claude catalog evidence for Claude Code and
Codex CLI, collected without a strategy, an approved team, a project or a git
repository (the first team needs this evidence, so the command cannot depend on
one; `team route --refresh` still requires an approved team). `--cwd` is accepted
for uniformity with the other team commands and is not used: the evidence is
account-level and no project root is resolved. Only the `claude` and `codex`
readers are used. The command never starts or reads OpenCode Go, OpenCode or
Cursor, never calls a benchmark source (Artificial Analysis, OpenRouter, Hugging
Face), approves nothing, runs no aptitude or entitlement probe and makes no model
call.

**Local read (default).** Reads only persisted evidence: the usage samples, the
Claude entitlement cache, the Codex model last-good file and the catalog snapshot.
It starts no process, makes no network call and writes nothing (not even the
harness home). Missing evidence is reported as `unknown`, never as available.
The quota section applies the trusted-observation rule: only `observed` rows from a
registered source count, so legacy and unregistered rows leave the window `unknown`
(listed in `unknownWindows` with its reason), never available and never exhausted.

**`--refresh`.** Invalidates the claude and codex readers and probes them: Claude
usage (`claude -p "/usage"`, zero cost) and subscription auth (`claude auth
status`), Codex usage (`account/rateLimits/read`) and `model/list`, then records the
offline Claude catalog snapshot (the same step as `team route --refresh`, which
reads the local Artificial Analysis and OpenRouter cache files and never fetches).
It may write only the evidence stores those readers already write: usage samples
(`sessions/usage-samples/`), `codex-models-last-good.json` and the `catalog/claude/`
directory. The Codex `model/list` read follows `nextCursor` to the last page (a repeated
cursor or a failed page leaves the catalog `unknown`, never partial), and each model row
in `codex-models-last-good.json` additionally keeps `upgrade`, `supportedReasoningEfforts`,
`defaultReasoningEffort` and `contextWindow` when Codex returns them; readers of the file
ignore fields they do not know. Usage sample rows also carry a source from a closed list (`codex-app-server` and `claude-usage` for the Codex and Claude usage probes, `claude-statusline`; rows without one are `legacy`, rows of other providers `unregistered`), a kind (`observed`; `attributed` and `estimated` never count as availability), the original observation time, a validity limit and an account identity (`verified` with a fingerprint, else `unknown`). Only `observed` rows from a registered source prove availability: `latestObservedWindows` reports each window as `observed` (the lowest percent across accounts, with its shared-budget scope), `exhausted`, `stale` or `unknown`. Statusline samples are observation only: task cost estimates ignore them, so a session-wide quota change is never attributed to an agent. It never writes a strategy or the routing-input cache, never re-forms a
team and does not require a git repository or an approved team. It does not run the
paid per-model Claude entitlement probe: that stays behind `team verify-access
--refresh`, so Claude access shows the cached entitlement evidence (checked against
the live subscription and account identity).

Every quota window, access entry and the catalog snapshot carries `source`,
`observedAt`, `ageSeconds` and `validity`, with the validity rules the product
already uses: a quota window whose reset time has passed is `expired`, a reset that
cannot be read is `unknown`, a persisted usage sample older than 30 minutes is
`expired`; Claude entitlement evidence is valid for seven days, the Codex last-good
model list for 24 hours, and the catalog snapshot for seven days (after that its
access evidence is stale). Only `fresh` evidence can be `available: true`; unknown
and expired quota or access is never available.

`--json` prints `{schema: "kairo.team-preflight/v1", ok, mode: "local"|"refresh",
observedAt, providers: [{providerId, quota: {available, validity, windows},
access: {identityChecked, models}}], catalog: {claude: {...}}, errors}`. A provider
that does not respond, is not installed or is not logged in becomes an entry in
`errors` (`{provider, code, message}`, codes `provider_unresponsive`,
`provider_not_installed`, `provider_not_authenticated`, `evidence_unreadable`,
`catalog_refresh_failed`); the other provider is still reported.

Exit code, as `team verify-access`: `0` when the report was produced with no error
entry (unknown or expired evidence is data, read from `validity`); `1` when any
provider or reader reported an error, or the command itself failed.

```bash
kairo team route --refresh --cwd /path/to/project --json
kairo team route --role Builder --cwd /path/to/project --json
```

`team route --role ROLE_ID` returns the approved project's current distribution
choice: `decision`, `provider`, `model`, `agentName`, and `why`, plus the router's
explanation fields. A routed role also carries `effort` and `effortReason`: the
role class sets the base, high-risk demand raises it, and a routed provider with 25%
quota or less lowers it one level. The levels come from the routed model's own
declared effort list when a stored source lists one (the Codex `model/list` row,
the Claude catalog snapshot or the stored Anthropic published pages; files only,
no fetch or spawn): the route never names a level the model does not list, and a
base level the model does not list moves to the nearest listed level at or above
it. A model with no declared list keeps the static fallback `low`, `medium`,
`high`. Providers without effort support (and unrouted decisions) carry no effort.
With a known active host (`--host`, `KAIRO_HOST` or a session marker) the route
also names `host` and `transport`: `kind` (`native_agent`, `provider_bridge` or
`external_adapter`), `mechanism`, `authority`, `reason` and `declined` (native
mechanisms skipped because they cannot enforce the routed model); `transport` is
null when nothing is routed. `hostExcluded` lists the request's providers the host
cannot launch, each with its reason. A routed answer also names the kind of evidence
the routed model qualifies for the role on, in `qualificationEvidence`
(`evidenceKind`, `basis`, `reasonCode`, `detail`): `confirmed` (`basis: role_probe`)
for a validated pass of the role's own probe with a confirmed served-model identity;
`indirect` (`basis: public_intelligence_index`) for a qualification on public
benchmark scores against the role's demand floor, which is never confirmed aptitude;
`insufficient` (`basis: null`) for anything else, with the scorer's reason code (for
example a member of the approved pool the scorer does not qualify, or a probe pass
whose served identity is unconfirmed). It is explanatory only: it never changes who
routes. From Codex CLI, Claude and Codex workers run
through `kairo team exec`; see docs/host-adaptive-delegation.md. Generated Claude
agents hardcode no model or effort; they follow this route, and the host default
model applies only when no route exists. Role IDs are case-sensitive. `--cwd PATH` defaults to the
current directory; `--json` emits machine-readable output. No model is launched.

Without any project strategy the shared router (`resolveProjectRoute`, `strategy: null`) keeps `decision: WAIT_FOR_PROJECT_TEAM`
and its text, and adds a `bootstrap` object: a provisional Default Team (the nine official seats of the role registry: Technical Lead,
Explorer, Builder, Documenter, Quality Lead, Test Repro Runner, Reviewer, Security Reviewer and Deliverer, listed in
`bootstrap.responsibilities`; a seat the two-roles-per-model limit cannot fit is left unseated) formed in
memory from the models and access evidence the caller supplies. It is never persisted, never approved and never permission to launch
(`persisted`, `approved` and `launchPermitted` are `false`; `humanConfirmationRequired` is `true`), so approving a strategy still needs the
analyst confirmation. Only inside it does the router run with the per-task admission contract: the team-wide Builder provider veto does not
apply and independence follows the task's effective authors. `bootstrap.reviewer.certified` is `true` only when those authors are known and the
Reviewer provider is outside them; otherwise `humanApprovalRequired` is `true`. With no eligible Builder the route carries
`blockedReason: bootstrap_no_eligible_builder` and a `remedy`. Credit-billing families need explicit consent and are listed in
`bootstrap.excluded`, each with its own structured cause (`provider_quota_exhausted`, `provider_quota_reserve`, `provider_rate_limited`, `provider_evidence_expired`, `provider_not_automatic`, `provider_access_unverified`, `provider_unavailable`, `entitlement_unverified`, `entitlement_denied`, `not_automatic`). A seat the selector could only fill without demonstrated aptitude is never seated and is listed in `bootstrap.withheld`, decided from structured state and never from reason text (`below_role_floor`, `capability_unscored`, `standard_list_without_aptitude`; the shipped standard list is off for the bootstrap, so a catalog name is not an aptitude). `bootstrap.unlisted` names a team provider that has no candidate row at all: its model access is not verified, which is neither granted nor an exhausted quota. Limitation: Claude models denied or unverified upstream are filtered out of the candidate arrays before the bootstrap, so their individual exclusion is not reported. An unknown `--role` (own registry keys only; `constructor` or `toString` are unknown) is `unknown_role` with exit 1.

`kairo team route --role ROLE_ID` takes this path only when no strategy is readable for the project: a strategy that `readProjectStrategy` returns (suggested, stale, active or legacy) keeps its existing result, but a missing, malformed, wrong-schema or inactive-provider suggested file reads as none and takes this path (exit 0, not `no_approved_team`). It exits 0 with `decision: WAIT_FOR_PROJECT_TEAM`, reads the repository's persisted routing inputs only (the baseline behavior: a plain route never refreshes providers, launches no provider CLI and writes no strategy, approval, cache or provider-owned store; Git, which resolves the repository root, is the only process) and forms the bootstrap with the shared `bootstrapRouteArgs`, so the conversation service gives the same composition, `bootstrap.excluded`, `bootstrap.withheld` and block reasons for the same evidence. A provisional bootstrap never reads or applies a manual pick, on either path. `--provider P` selects the role's provisional seat from that provider (an explicit block with `blockedReason: bootstrap_provider_unavailable` and a `remedy` when it has no eligible candidate; `requestedProvider` echoes it), and `--task-id` reads the task's effective authors (read-only) and the roles the task already holds per model (a task never holds a third role on one model), so independence is decided per task; incomplete authorship coverage or a related anomaly counts as unknown authors, so the review is never certified.

Persisted evidence counts only while the cache is fresh (schema `kairo.routing-input-cache/v2`, at most 30 minutes old, with eligibility, entitlement and capacity present), and each piece also keeps its own date and validity: a provider whose cached quota window has reset since it was observed is `provider_evidence_expired` (unknown again), and a Claude entitlement older than its own validity, without a valid probe date, or dated in the future is `entitlement_unverified` again. Quota resets accept ISO timestamps in either `resetsAtIso` or `resetsAt`. `bootstrap.evidence` carries the provenance (`mode` of `persisted-cache` or `local-only`, `source`, `state` of `fresh`, `stale`, `invalid` or `missing`, `generatedAt`, `ageMs`, `ttlMs`, `availability: observation_not_current_availability`, per-provider `observedAt`/`state`/`quotaWindows` and `entitlementExpired`). Cached quota, access and entitlement are observations dated `generatedAt`, never a guarantee of current availability, and an observation never authorizes a launch (`bootstrap.launchPermitted` stays `false`). Without fresh persisted inputs the answer is `blockedReason: bootstrap_evidence_stale` with a `remedy`, an empty `bootstrap.team` and no invented Builder; a persisted cache exists only after a team approval or an explicit refresh, so a brand-new repository answers it until a team is approved.

`kairo team route --role ROLE_ID --local-only [--task-id ID] [--cwd PATH] [--json]` reads the same persisted evidence and additionally runs no child process at all (the Git root is found by walking up to a `.git` that must be a real repository: a `.git` directory with a `HEAD`, or a linked-worktree file naming an existing gitdir with a `HEAD`; a dangling or hollow marker is `not_a_git_repository`), announces no re-form and writes nothing. For a repository that has a strategy the flag does not change the route. `--local-only` with `--refresh` or `--launch-protocol` is `local_only_unsupported` (exit 1). A directory with no Git repository is `not_a_git_repository` (exit 1) only for plain and local-only bootstrap reads without `--refresh`, `--launch-protocol` or `--agent`. Routes using `--refresh`, `--launch-protocol` or `--agent` retain their baseline `route_failed` error and `Architect requires a Git repository: PATH` message; their stdout, stderr and exit code are unchanged.

`team route --refresh` never changes the approved team because a provider catalog
read came back empty, failed or timed out. When a team provider the team was formed
with has no catalog model, the refresh keeps the approved team, marks the provider
as `unavailable` in the routing-input state (`catalogAvailability`: `state`, `reason`
`catalog_empty` or `catalog_read_failed`, `at`; present only while a catalog is
unavailable) and reports `catalogUnavailable` plus `reformHeld` (`reason:
"catalog_unavailable"`, `wouldReform`, and the `reasons` the re-form would have
recorded). Text output prints one line per provider and the plain refresh line.
While the catalog is unavailable every re-form is held, including one a role change
would cause. A team change then needs the explicit path (`kairo team rebuild` and
approval). A provider lost to installation or login, and a role change with healthy
catalogs, keep their previous behavior.

### Official default team

```sh
kairo team default [--json] [--cwd PATH] [--host claude-code|codex|opencode|gentle-shell] [--level high|medium|low]
```

The official default team of the release: a recommendation at account scope that
needs no Git repository, no `team analyze`, no approved team and no inference, and runs from any directory. It reuses the shared team formation (the bootstrap
formation behind `team route` for a repository without a strategy: the same ranking,
aptitude floor, two-roles-per-model limit and Reviewer independence) over the account
evidence that `team preflight` reads, so it is not a second selector. Only the
`claude` and `codex` providers appear; OpenCode Go, OpenCode, Cursor and every
benchmark fetch stay out. It reads persisted evidence only (usage samples, the
Claude entitlement cache, the Codex model last-good file, the catalog snapshot and
the cached model-intelligence snapshot and the cached OpenRouter benchmark snapshot,
read through its cache-only branch): it starts no process, makes no network
call and writes nothing, not even the harness home. There is no `--refresh` option
(`team default --refresh` is refused): refresh provider evidence with `team preflight
--refresh`. `--cwd` is accepted and informational (the text and JSON report
whether a Git root exists at or above it, by filesystem reads alone).

`--level high|medium|low` computes the team for that level of work complexity,
demand and depth; a level is never a consumption level or a model power class, and
the three teams come from the same selector, which picks the most efficient
qualified candidate for each seat (aptitude sets the quality floor, efficiency
chooses among the eligible candidates). `high` raises the demand floors of the
assessment-raised roles as an analyst assessment of level high does (never the
critical level) and raises the reasoning effort (risk high); `medium`, the default,
keeps the base floors and effort, and no `--level` gives the same output; `low`
keeps the base floors (the quality floor is never lowered) and lowers the effort
one level, never below `low` and never for an independent-review role. The JSON of
a `high` or `low` team carries a `level` object with the raised floors and the
effort rule. Quota pacing reads every fresh quota window (5h, weekly and the time
left to each reset), the recorded Kairo runs feed the measured role volumes
(Outcome Learning) and the owned role-aptitude evidence is read as in team
formation; all of it is read-only. `team default approve` takes no `--level`.

The output keeps seven sections strictly apart, in the text and in the JSON:
`recommended`, `provisional`, `unavailable`, `access`, `quota`, `launchability` and `authorization`.

The team is the nine official roles (Official Team Readiness G1): Technical Lead and
Explorer (design), Builder and Documenter (implementation), Quality Lead, Test Repro
Runner, Reviewer and Security Reviewer (quality), and Deliverer (delivery). It is a
catalog of responsibilities, not nine agents that run at once. Frontier Authority,
Execution Coordinator and Delivery Coordinator are not seats. The preset source names
no model: every seat comes from the shared formation over the account evidence, with
at most two roles per physical model (an effort level is not another model) and every
independent review role on a provider other than the Builder's. `seats` lists the
nine roles in registry order, one row each: `available`, `tier` (`recommended`,
`provisional` or `unavailable`: the qualification of the seated configuration, see
"Two-level evaluation" below; nine rows never mean nine qualified candidates),
`physicalTier` (the section the existing evidence rules put the role in: the physical
model ranking), `provider` and `modelId` (`null`
when unavailable), `reason` (the unavailable reason and detail when unavailable),
`nativeAgent` (`{agent, reasonCode, reason}` for the seated provider: the mapped native
agent, `no_native_agent`, or `no_seat` when the role has no seat) and
`nativeAgentCoverage` (the static mapping of both providers).

Candidates, eligibility and configurations (slices 8 and 11 minimum). `candidates` lists
every discovered model (the persisted access lists of both providers) with:
`dimensions`, the four computed dimensions `published`, `discovered`, `entitled` and
`eligible`. The first three are `{state: true|false|null, reason, ...}`: `published` is
`true` or `false` for Claude from the stored Anthropic published pages (`null` without
them) and `null` for Codex (no published source is read; its model list is the account
discovery); `entitled` is `true` only on fresh allowed access evidence. `eligible` is a
`kairo.eligibility/v1` execution view over the gates the read can evaluate (`access`,
`identity`, `quota`, `billing`, `generation`); `containment`, `providerContract` and
`band` stay unevaluated, so `eligible` is never a bare pass. A superseded model fails the
`generation` gate (code `generation_superseded`). `configurations` holds the
effort-unspecified configuration `adapter::model` plus one per listed effort
(`adapter::model::effort`, none unlisted). A signal attaches only to the configuration
it measured: an Artificial Analysis row that names no effort measures `adapter::model`;
a Terminal-Bench row measures the effort it was run at. A configuration no signal
measured is `label: "unmeasured"` with no signals (never interpolated); a signal of an
effort the model does not list stays in `signalsOutsideListedEfforts` with reason
`effort_not_listed`. `costSignal` is the configuration's own AA API list price (`kind:
"api_price"`, `use: "information_only"`): never a subscription consumption, and `null`
on an unmeasured configuration. `contextWindow` is `{value, source, label}` (`unmeasured`
without a declared window). A published undated Claude alias takes the declared efforts,
default effort and context window of the dated snapshot it points to (the published alias
map), with `efforts.aliasOf` naming that snapshot, and it reads `published` true; `labels` add `unmeasured`, `context_window_unmeasured`,
`coding_index_not_provided` and `no_artificial_analysis_row`. LMArena ratings appear as
signals with `weight: null` (D2).

Evidence, confidence and limitations (C7). Every signal of a configuration carries its
own provenance: `measures` (the source's declared measurement text for that metric, or
`not described: ...` when the source declares none; never invented), `fetchedAt`,
`dateBasis`, `asOf` when the row carries its own date, and `coverage` (the capability the
signal measures, `[]` when none). `dateBasis` says what `fetchedAt` means: `fetched`
(Kairo fetched the source at `fetchedAt`: the Artificial Analysis, OpenRouter and LMArena
caches), `retrieved` (a shipped independent snapshot records the date its curator
retrieved it) or `vendor_published` (a shipped vendor snapshot records only the vendor's
publication date, so `fetchedAt` is `null` and `asOf` names that date); `unknown`
otherwise. Each candidate adds `provenance`, one row per evidence source of the model:
`source`, `authority`, `measures` (per metric the source supplied), `fetchedAt`,
`dateBasis`, `asOf`, `configurations` (the configuration keys its rows measured, with
`variantsNotAnEffort` when a row names a variant that is not an effort), `coverage`
(`{capabilities}`, the capabilities the source measures) and `confidence`; and
`confidence`, the candidate's own confidence over all of its rows. Each seated `seats`
row adds `provenance` with the same per-source rows, read against the role:
`coverage` is `{required, covered, missing}` (the role's required capabilities, those the
source measures and those it does not) and `configurations` lists the configurations each
source measured (the seat's own configuration evidence stays in `configuration`).
Confidence comes from the existing evidence policy (the same policy as the physical tier)
read on each source's rows alone, with no new formula: `{status: "rated", byCapability,
basis}` with one level per capability it covers, or `{status: "unrated", byCapability: {},
reason}` when the policy rates nothing (a source that measures no capability a role uses,
or LMArena, which stays at `weight: null`).

Each `seats` row adds `roleEvidence` (`status: "evidence_insufficient"` with the
`unmeasuredCapabilities` when no signal of any candidate measures a required capability
of the role, else `measured`), `aptitude` (`label: "no_owned_aptitude"` for a role
without an aptitude probe; `aptitude_not_evaluated` when a probe exists, since this
command reads no aptitude evidence and runs no probe) and `contextMinimum` (`null`
unless the role declares `contextWindowMin`; no shipped role does). A seated row adds
`measuredConfigurations` (the configurations whose signals the physical ranking used),
`dimensions` and `labels` of its candidate. A role that declares a context minimum never
takes a model whose declared window is below it or unknown.

Two-level evaluation (owner decision L8). The physical model keeps the orientative
ranking: the shared selector ranks it with every signal attached to it, with the existing
weights and eligibility thresholds (`physicalTier`, `physicalRanking` with `tier`,
`basis`, `evidenceTier` and `confidence`; the `recommended` and `provisional` sections
are this level). Each seated row also names its seated configuration: `physicalKey`
(`adapter::model`), `configurationKey` (`adapter::model::effort`, with the effort the
route would use: the same effort rule as `team route`, over the model's declared list
or the provider fallback list) and `configuration` (`configurationKey`, `effort`,
`effortSource` `model` or `provider_fallback`, `effortReason`, `evidence` and `tier`
`qualified` or `provisional`). `configuration.evidence` applies the same evidence policy
as the physical tier to the rows measured at exactly that configuration (`status`
`qualified` or `insufficient`, `signals`, `measuredCapabilities`, `missingCapabilities`,
`confidence`, `reason`): a signal measured at another effort, or with the effort
unspecified, is never transferred. The seat `tier` is `recommended` only when both levels
qualify; otherwise it is `provisional`, `routable` is `false` and `provisionalReason`
says why (`level` `physical` with the existing code, or `level` `configuration` with
`code` `configuration_evidence_insufficient`). Text output prints both levels per seat
("physical ranking ...; configuration ... (effort ..., model list|provider fallback
list): evidence ...; provisional: ..."). Today the free Artificial Analysis rows measure
the effort-unspecified configuration and Terminal-Bench measures the effort it was run
at, so a seat whose route effort no signal measured stays provisional; obtaining
per-effort evidence needs inference and is deferred.

`reviewIndependence` says whether independent review is satisfied: only with a Reviewer
seated on a provider other than the Builder's (`reasonCode` `reviewer_unseated`,
`builder_unseated` or `reviewer_on_builder_provider` otherwise); a Security Reviewer or
Quality Lead never stands in for the Reviewer. Among the independent-review roles of
equal contextual criticality (Reviewer, Security Reviewer and Quality Lead today), the
shared formation seats the Reviewer first (owner decision L8, an ordering rule, not a
weight); the other two keep their existing order, and the two-roles-per-model limit,
provider independence and the F6 composition rules (`docs/intelligence.md`) still apply.
So with one model per provider the Reviewer takes the independent model; when a role
the cap leaves unseated is a required review role, that role is reported, never hidden.
The composition search (used when the greedy pass leaves a seat incomplete under the
cap) applies the same rule: among compositions of equal coverage that seat the same
number of review roles of the Reviewer's criticality, the one that seats the Reviewer
wins (it never trades coverage); its trace names the reason ("same coverage; among review
roles of equal criticality the Reviewer is seated first").

Alternatives (slice 13 minimum, T12). Each seated row adds `rankPosition` (its position
in the shared selector's ranking of the role, or in the standard team list for a
standard-list seat), `alternatives` and `blockedSubstitutions`, recomputed on every read
from the current evidence (no assignment is stored). Every other candidate of the role
ranking is substituted, alone, into the whole current composition and checked with the
composer's own gates: the eligibility gates of the composition search (role floor,
evidence guard, class restriction, quota) and its hard gate (at most two roles per
physical model, counted by the cap identity, so an effort spelling such as `gpt-x-high`
and a dated snapshot of an alias are the same physical model as `gpt-x`; Builder provider
unity; every independent-review role on a provider other than every Builder's). Billing
and generation are applied before ranking, and the standard list passes both gates at
read time. An admitted candidate is an `alternatives` row: `provider`, `modelId`,
`physicalKey`, `rankPosition`, `ranking` (`role_ranking` or `standard_list`), its own two
levels (`physicalTier` from the evidence policy on the physical model, `configurationKey`
and `configuration` for the effort the route would use, `tier` `recommended` only when
both qualify, otherwise `provisional` with `provisionalReason`), `reason`, `evidence`,
`softProviderTarget` when it would put a provider past the soft target of three
technical roles (reported, never a gate; F6), `routable: false` and `authorized: false`.
A provisional alternative is never presented as qualified. A rejected candidate is a
`blockedSubstitutions` row with `cause` (`model_cap`, `builder_provider_unity`,
`reviewer_independence`, `below_role_floor`, `evidence_gap`, `class_restriction` or
`quota_exhausted`; the cap is checked before provider independence, as in the composer)
and `detail` (for `model_cap`, the roles already holding that physical model). The
`recommended` and `provisional` rows add `rankPosition`. Text prints a `rank ...;
alternatives (compatible with the whole composition): ...` line and a `blocked
substitutions: ...` line per seat.

Master Orchestrator (G3, T13). `suggestedMasterOrchestrator` is the same section `team
show` prints (see Team management): the active host comes from `--host`, `KAIRO_HOST` or
the runtime markers (`CLAUDECODE`, the Codex session variables); unknown gives
`host_unknown`, and two runtime markers at once leave it unknown here (the command does
not fail; an unsupported explicit `--host` or `KAIRO_HOST` is refused). `byHost` always
shows the recommendation for Claude Code and for Codex. The section is advisory: it never
changes the session model and grants nothing.
`capabilityEvidence.artificialAnalysis` reports the AA per-field coverage (`notProvided`
lists a field no row carries, such as the free-tier coding index),
`capabilityEvidence.lmarena` its `weight: null` and `capabilityEvidence.aliasEquivalence`
the alias map used to attach Artificial Analysis rows (`source` `anthropic-docs` from the
stored published pages, or `documented-claude-models` with `fallback: true` when no
published pages are stored; `pairs` of `{alias, snapshot}`): an undated Claude alias and
the dated snapshot it points to are the same physical model, so the snapshot's row also
scores the alias, and that scored row names the `aliasEquivalence` it used.

Generation gate (slice 10): ordinary selection excludes superseded configurations.
The published lifecycle comes first (an Anthropic `deprecated` or `retired` state in
the stored published pages, a Codex `upgrade` in the stored `model/list` rows), the
catalog lineage second (a strictly newer generation of the same lineage on the same
provider with access proof; an unverified or denied newer id never retires an older
one). A superseded model is excluded from every role; `justified_legacy` only recommends an
exception and `upgrade_pending_qualification` is no pass either, so a superseded model stays
excluded unless the Owner chose it explicitly.
`excluded` lists every candidate kept out (billing and access exclusions as before),
and each generation exclusion carries `gate: "generation"`, `passed: false`, `reason:
"generation_superseded"`, `detail`, `supersession` (`basis` `published_lifecycle` with
`source`, `state` and `replacement`, plus `aliasOf` when an undated alias inherits the
published lifecycle of the dated snapshot it points to, or `lineage` with `lineageKey`,
`generation` and `successor`), the `roles` it is excluded from, the `justifiedFor` roles and the
generation `statuses` per role. A role left without a seat by it names the excluded
models in its `causes` (code `generation_superseded`). The same gate applies to the
Master section of `team show` and `team default`.

- `recommended`: seats backed by qualifying capability evidence (the evidence policy
  below). Each carries `confidence` (`high`, `medium` or `low`), `evidence` (`tier`,
  `confidence`, `independentGroups`, `reason`, per-capability `capabilities` and
  `sources`, each `{source, verified, relevantToRole, independentGroup, capability,
  origin, counted}`) and `routable`, which is `true` only when the model access is
  fresh and allowed, the provider is operational (Claude Code or Codex CLI), the
  provider quota is available by fresh evidence and the seat is recommended. It
  never implies launchable or authorized, and no seat carries a launch permission.
- `provisional`: seats the versioned standard list (price position, not capability
  evidence), an unmeasured capability or insufficient evidence filled. Each names its
  `source` (`standard_list`, `unmeasured_capability`, `below_role_floor` or
  `insufficient_evidence`), the reason and, for the list, `standardListVersion`; a
  seat the selector filled whose evidence does not qualify carries that `evidence`
  verdict. A provisional seat is never `routable`.
- `unavailable`: roles with no eligible candidate and a structured `reason`:
  `quota_exhausted`, `access_denied`, `access_expired`, `access_unverified`,
  `provider_not_operational` or `no_candidate`, with the `causes` per provider and
  model. When model access is usable, the reason is the shared selector's own cause
  for the role (`explainUnseatedRoles`), so three cases stay apart: no candidate is
  available (`billing_blocked`, `generation_superseded`, `access_unverified`,
  `role_class` or `context_minimum`: the gate that removed most of the role's
  candidates), evidence is missing (`unmeasured` when no available candidate measures
  any required capability, `evidence_insufficient` when some is measured but none forms
  a comparable evaluation; both add `unmeasuredCapabilities`), or independence cannot be
  satisfied (`reviewer_independence`: no provider other than the Builder's has a
  qualifying candidate; adds `builderProviders`, and the `detail` names the other
  providers' candidates below the floor or their access state). `model_cap` names a role
  the two-roles cap left empty; `no_candidate` remains only when the selector gives no
  other cause.
- `access` and `quota`: per provider (and per model for access) the status,
  `source`, `observedAt`, `ageSeconds`, `ttlMs`, `expiresAt` (`observedAt` plus the
  TTL the validity rule really uses: 7 days by default for the Claude entitlement cache,
  24 hours for the Codex model last-good list, 30 minutes for a persisted quota sample,
  which also ends at its window reset; `ttlMs` is the effective value, a service-level Claude TTL override included) and `validity`, with the preflight validity
  rules. Access carries `identityChecked`: `false` for cached entitlement and model
  list evidence, which is printed as "identity not verified" and means the evidence
  is within its TTL, never that the account identity was confirmed. Quota is
  `available` only when fresh evidence establishes it; unknown, expired and
  exhausted quota (including the account-level denial persisted by the last usage
  read) is never available.
- `launchability`: the native launch agent of each seat (`kairo-` plus the role
  slug), evaluated with the same rule as `team check-agent` and the real agent
  discovery (`~/.claude/agents`). An agent that is not registered is unlaunchable,
  with the reason. Each row also carries `launch`, the effective verdict below.
- `launch` (on every `recommended` and `provisional` seat, and on each `launchability`
  row) and `launchSummary`: whether the seat can really be launched with the agents
  installed now, without Git, analysis, `team roles sync` or `kairo setup`. Resolution:
  an installed `kairo-<role>` agent launches as before (`source: "kairo-role"`);
  otherwise the native mapping applies: Builder on Claude `team-builder` and Test Repro
  Runner on Claude `team-test-runner` (`source: "native-mapping"`), and every Codex seat
  (Builder, Reviewer) through the governed bridge `kairo-codex`
  (`source: "governed-bridge"`). When none of these launches a Claude seat because
  no agent exists for its role (`no_native_agent` or `agent_not_installed`) and the
  contained transport `kairo-claude` is installed, the seat launches through it
  (`source: "governed-transport"`, `launch.agent: "kairo-claude"`); its `launchability` row
  then reports `launchAgent: "kairo-claude"` and `transport: "kairo-claude"` (the field is
  absent otherwise) while `agent` stays the role's own name: `kairo-claude` is an
  execution transport, never a responsibility. No other provider has such a fallback, and
  an installed agent that is wrong for the seat (mismatch, unpinned, rejected) keeps its
  verdict. A delivering role (the Deliverer) is never launched through the transport
  until delivery authorization is bound to the launch (L2 T6, MA55): its seat stays
  not launchable and the reason says so. A hand-built Codex wrapper that fixes its own
  `codex exec -m <model>` and effort is never a launch path: the bridge pins no model
  or effort, runs what the route hands it and `kairo team exec` binds it again. A
  mapping is launchable only when the agent file is installed and the launch policy
  accepts the name; a Claude agent must also be model-faithful: it pins its frontmatter
  `model`, where a family alias (`sonnet`, `opus`, `haiku`) pins that family only, not
  the release the alias resolves to. Otherwise the seat is not launchable, with
  `reasonCode`: `agent_not_installed`, `agent_launch_rejected`, `agent_model_mismatch`,
  `agent_model_unpinned` (both models shown), `no_native_agent` (Reviewer on Claude and
  Test Repro Runner on Codex have none; the RDD-only `review-*` and `jd-*` agents are
  never mapped) or `no_seat`. The seat and the agent are never changed to fit each
  other. Launchability never promotes a provisional seat; `launchSummary` counts
  recommended and provisional seats apart, lists the seats that are not launchable and
  prints advice as text only (`kairo setup`, `kairo team roles sync`: not run by this
  command). Every seat carries `authorized: false`: operational authorization is a
  separate step.
- `authorization`: always `granted: false`, `source: "none"` and
  `governedLaunchPermitted: false`. The preset grants no operational permission;
  governed launches require a Git project with an approved team and admission.

Evidence policy. A seat the selector filled is `recommended` only when every required
capability of its role has qualifying evidence; the selector's own ranking is not
changed. Qualifying means an independent, role-relevant, traceable benchmark (for
example Terminal-Bench from the independent leaderboard, or an AA coding or agentic
index). When OpenRouter is the only source of a capability, that capability needs at
least two independent benchmark groups (declared confidence at most `medium`); one
relayed metric per capability never suffices, and corroboration may come from another
independent source. Kairo's own run evidence counts only with confirmed identity,
traceability, reproducibility and adequate coverage (then `high`); by source name alone
it counts for nothing, and the registry carries no such accreditation, so own evidence
read from it is never counted today. Never sufficient alone: an official vendor snapshot
(`verified: false`, vendor-reported), Design Arena as the only coding evidence, a price
position or the standard list. Sources that replicate one benchmark count once (the same
Terminal-Bench from a vendor table, the leaderboard and AA; AA's coding index and its
OpenRouter relay), by `independentGroup`, the benchmark family of the shared
`BENCHMARK_IDENTITIES` table. Confidence is the weakest capability: `low` for one
unverified benchmark, `medium` for a verified independent leaderboard or an OpenRouter-only
capability with two groups, `high` for accredited own evidence or two distinct benchmarks of
one capability from a direct source. Insufficient corroboration keeps the seat
`provisional`; nothing is promoted to improve a count.

The header counts are kept apart: `capabilityEvidence.models` (unchanged: the number of
rows of the AA snapshot) and its alias `snapshotRows` (a row count is not evidence),
`usableSnapshotRows` (rows with a number, per `intelligence`, `coding` and `agentic`),
`registry` (`evidenceRows` over `identities` after ingesting the cache-only sources) and
`roles` (per role, how many candidates meet its evidence threshold). `source`,
`fetchedAt` and `models` keep their previous meaning; every other key is additive.

`--json` prints `{schema: "kairo.default-team-preset/v1", presetVersion,
kairoVersion, standardTeamVersion, observedAt, capabilityEvidence, recommended,
provisional, unavailable, access, quota, launchability, authorization, ...}`. `presetVersion` is
built from `src/global/team/default-preset.manifest.json` (`kairoVersion` and
`standardTeamVersion`); a test fails when the manifest differs from the package
version or the standard list version, so a release updates it deliberately. Exit
code `0`, or `1` when an evidence reader reported an error or the command failed.

`team default` also reports the approval of the official team (below) against this
composition: `approval` is `{state: "none", compositionFingerprint}`, `{state:
"valid", version, approvedAt, approvalFingerprint, policyVersion, presetVersion,
compositionFingerprint, compositionFingerprintAtApproval, compositionChanged,
staleEvents: [], grants}`, the same with `state: "stale"` and the `staleEvents` that
left the approved scope, or `{state: "invalid", reason}` for a record that cannot be
trusted. The text output ends with one `approval:` line. The approval never changes
`authorization`, which stays `granted: false`.

### Official team approval

```sh
kairo team default approve [--json] [--host H]
kairo team default approve --yes --fingerprint FP [--json] [--host H]
```

A versioned, account-scope approval of the official default team (G4). It approves a
policy and an authorized adaptation scope, never a frozen snapshot of the composition,
and it grants nothing operational: no launch, write or delivery permission and no
project strategy. It needs no Git repository. It is never automatic.

Without `--yes` it previews the approved scope and writes nothing. The scope has seven
dimensions, plus the declared limits behind the authorized efforts:

- `policy`: the composition policy version (`kairo.official-composition-policy/v1`), the
  selector cap (`modelRoleCap`), the shared selector rules and, per role, its ranking tier
  and metric weights.
- `providers`: the providers of the authorized models.
- `models`: the authorized physical models (`adapter::model`).
- `roles`: the nine official roles with their responsibilities (cell, class, permission,
  independent review and builder flags, capabilities, allowed actions, responsibility and
  dependencies).
- `efforts`: per role and authorized model, the effort levels it may run at (the
  model's own declared list, else the provider fallback list).
- `declared`: per authorized model, the limits its provider sources declare: `efforts`
  (the declared list, empty when none is declared) and `contextWindow` (null when
  undeclared). A published undated alias declares what its dated snapshot declares. A
  change of a declared limit changes the Approval Fingerprint and makes an existing
  approval stale (`declared_limits_changed`, below); an effort chosen within the
  authorized levels needs no new approval. The text preview prints it as `declared limits:`.
- `alternatives`: per role, the physical models it may be seated on: its seat, every
  admitted alternative, and every substitution the composer blocks only because of the
  rest of the composition or a temporary state (`model_cap`, `builder_provider_unity`,
  `reviewer_independence`, `class_restriction`, `quota_exhausted`). A model below the
  role's quality floor or with an evidence gap is not authorized for the role.
- `constraints`: reviewer independence and Builder provider unity, billing
  (subscriptions only), permissions (none granted) and limits (the shared selector's
  `HARD_MODEL_ROLE_CAP` roles per physical model, today 2; an effort is not another
  physical model). The cap is also recorded in `policy.modelRoleCap`, so a change of
  the selector cap is a material composition-policy change and makes an approval stale.

The preview prints the Approval Fingerprint (`sha256:...`, it identifies the policy, the
roles, the constraints and the approved scope), the Composition Fingerprint (the seated
configuration of every role, now) and the exact confirmation command. The Master section
is not part of the scope: it recommends the host session and never seats a role.

The confirmation is bound to the previewed fingerprint: `--yes` requires `--fingerprint
FP`, the scope is recomputed and the record is written only when its fingerprint equals
`FP`. `--yes` without `--fingerprint` is refused (`fingerprint_required`); a different
fingerprint, including a scope that changed between the preview and the confirmation,
is refused (`approval_fingerprint_mismatch`) and the preview must be shown again. An
evidence reader error (`evidence_error`) or a team with no seated role
(`nothing_to_approve`) is refused too. Every refusal writes nothing and exits `1`.

The record is one file, `<harness home>/.harness/official-team-approval.json`
(`kairo.official-team-approval/v1`), written atomically: `version` (1, then one more on
each approval), `approvedAt`, `presetVersion`, `approvalFingerprint`,
`compositionFingerprint` (at approval), `scope`, `policy`, `compositionHistory` and `grants`
(all `false`). A record whose stored fingerprint does not identify its stored scope is
`invalid`.

The approval registers a **policy**, not a list of models. `policy`
(`kairo.eligibility-policy/v1`) names the authorized providers, the roles, the constraints,
what the policy admits (a model of an authorized provider whose own evidence qualifies it
for the responsibility, at an effort within its own levels; superseded generations stay
outside ordinary selection; the stored wording keeps its original text, and `justified_legacy`
there only names the candidate for an exception that needs an explicit Owner authorization) and
the four substitution rules.
It is derived from the approved scope by the shared approval authority
(`src/global/team/approval-authority.js`), the same module the project router uses, so both
read one definition; a `policy` that disagrees with its own scope makes the record `invalid`
(`policy_mismatch`). The Composition Fingerprint is **history**: `compositionHistory` keeps
the fingerprint of every approved version (`version`, `approvedAt`, `compositionFingerprint`,
the last 20), and a change of composition inside the policy never needs a new approval. A
record written before these fields still loads: its policy is derived from its scope on
read (`approval.policySource: "derived_from_scope"`, `"recorded"` otherwise) and its history
is its own version, with the same state and the same route as before.

On every read (`team default`, `team show`, `team use`, `team route`) the composition is
recomputed and checked against the approved scope (owner decision D-OD1). These keep
the approval `valid` and only change the Composition Fingerprint
(`compositionChanged: true`): a temporary quota change, an effort change within the
authorized list, a substitution by an authorized alternative of the role, and a
benchmark update alone. These make it `stale`, each listed in `staleEvents`
(`event`, `role`, `physicalKey`, `detail` as they apply): `composition_policy_changed`,
`safety_constraint_changed`, `role_responsibility_changed` (a role added, removed or
with other responsibilities), `new_provider` (a seat on a provider that is not
approved), `model_outside_authorized_set` (a seat on a model that is not an authorized
alternative of its role AND is outside the approved policy: a model that is, an approved
provider seated with its own qualifying evidence for the role, `tier: recommended`, at an
effort within its own levels, is a recorded **policy substitution** in
`approval.policySubstitutions` (`role`, `physicalKey`, `rule: "policy_substitution"`,
`detail`) and keeps the approval `valid`; an event outside the policy carries
`substitutionRule: "reapproval_proposal"` and `policyGap`, `evidence_insufficient` or
`effort_outside_declared_levels`), `effort_outside_authorized_limits` and
`declared_limits_changed` (an authorized model, still offered, whose provider sources
now declare another effort list or context window than at approval; the event carries
`physicalKey`, `changes` with `efforts` and/or `contextWindow` as `{approved, current}`,
and a `detail` such as `claude::claude-sonnet-8-3: declared efforts high, max changed to
high`). A record approved before the `declared` dimension existed raises no
`declared_limits_changed`. `team default` and `team show` (official team in effect) list
the stale events in `approval.staleEvents` and name them on the `approval: stale (...)`
line.

### Team selection

```sh
kairo team use default [--global] [--cwd PATH] [--json]
kairo team use project [--global] [--cwd PATH] [--json]
```

Chooses which team governs (G5, R6): the official default team or the project's own
(specialized) team. Each command writes one selection record and nothing else: one
global record (`--global`, no Git needed) and one per project
(`<harness home>/.harness/team-selection/`, `kairo.team-selection/v1`). The project
record wins over the global one; with neither, the project team governs exactly as
before. `use project` returns to the specialized team: the project strategy is never
rewritten and no analysis runs (`analysisRun: false`); `use project --global` sets the
global selection back to the project teams.

Selecting is not approving, and approval alone grants no execution. The selected official
team routes its seat (`decision: "ROUTED"`, `officialTeam.launchable: true`,
`officialTeam.execution.authorized: true`) only when its approval evaluates to `valid`,
the task resolves to a linked Architect task, and admission is active in that project.
Active means what it means for project routing: the project's admission contract is
enabled and the caller declares `--admission-contract 1` (team exec declares it
itself; a negotiated launch-directive offer counts as the declaration). For example: `kairo team route --role Builder --task-id TASK --admission-contract 1`.
The route names the official seat's provider, model, native agent and effort; it never
substitutes a projectTeam seat. Team exec applies its existing routed-seat check to
this team too: a projectTeam model is not an accepted alternative while the official
team is selected. This limited governed-first-run path does not replace release grants.

Every other approval state remains `OFFICIAL_TEAM_BLOCKED`: `none`, `invalid`, `stale`
and `unverifiable` retain `official_team_not_approved`, `official_team_approval_invalid`,
`official_team_approval_stale` and `official_team_approval_unverifiable`, respectively.
An unreadable selection fails closed with `team_selection_unreadable`. A valid approval
without a linked task or active project admission remains blocked with
`official_team_execution_not_authorized`. A seat without a native agent remains
non-launchable with `no_native_agent`; missing seats, provider constraints and reviewer
independence never fall back to another team. Blocked answers keep `provider`, `model`
and `agentName` null and `officialTeam.execution.authorized: false`.

The answer retains `teamSelection` (`team`, `scope`) and `officialTeam` (`approval`,
the official `seat` and configuration, `launchable`, `execution`). An executed
provisional seat retains its tier: its launch and outcome ledger rows carry
`provisional: true`, `launchClass: "operational"`, `capabilityUsed: "unverified"`,
whether `team exec` or `team record-launch` (the kairo-router hook's path) writes them.
`team record-launch` derives the mark itself from the selected official team's seat for
the role (same provider and model), never from a caller flag and whatever
`--launch-class` the caller passes; when the official seat cannot be read at record
time, a launch that would otherwise count as evidence is marked too. `team record-trace`
derives the same mark with the same rule for every launch row (hook, exec, architect;
never a denial) and writes `provisional: true` and `capabilityUsed: "unverified"` on the
routing trace row itself, so the mark survives when the hook's `record-launch` call is
lost (the hook writes the trace row first and does not wait for `record-launch`); fail
closed likewise marks a non-operational row when the official seat cannot be read, and a
later row of an execution an earlier row marked keeps the mark. They earn no
verified credit: `team task-state` never counts a provisional execution (marked on its
launch row or on any of its trace rows) as the task's
review, lists it under `provisionalReviews`, and without another review reports
`no_review` and `provisional_review`. The negotiated directive qualifies against the official
team's models, never the project's cached pool. An unlinked launch never routes an
official seat and keeps its existing continuity behavior without selection credit.
`team routes` and `team show --host` still show blocked seats because they do not
name a linked task. The service route of governed delegation (`routeProjectExecution`)
stays blocked for the official team even for a linked task: it reads the selection and
answers `OFFICIAL_TEAM_BLOCKED` without the linked-task and admission inputs. No command
here grants write or delivery permissions.

`team show` names the team in effect when a selection record exists: JSON
`teamSelection` and, for the official team, `officialTeam` (`approval`, `seats`, each
`launchable: false`, `execution`); the text starts with a `Team in effect:` line. With
the official team in effect it works without a project strategy too: it then also
prints the composed official team's Master section (JSON `suggestedMasterOrchestrator`,
the same section `team default` renders, for the active host). Without a selection record
its output is unchanged.

### Common model catalog

```bash
kairo team catalog [--json] [--provider claude]
kairo team catalog --refresh [--json] [--provider claude]
kairo team catalog --ack [--json] [--provider claude]
```

`team route --refresh` also records one offline snapshot of the common model catalog
(`~/.harness/catalog/claude/`: cache-only discovery from the static list, cached public
listings and the entitlement store; no network, no probe). When discovery changes (a new
model, an access change, a removal, a newer generation) it leaves a pending
re-evaluation notice. The approved team and the routing inputs are never modified, a
discovered model is never promoted, and a failed catalog refresh never fails or alters
the routing refresh (the result then carries `catalogRefresh` with `state: "failed"` and a
reason code). The documented source also takes the Anthropic published model pages
(models overview and model deprecations, located through the `llms.txt` page index by their
page identity: the link title "Models overview" / "Model deprecations", else the path shape
`.../models/overview.md` / `.../model-deprecations.md` when exactly one URL has it; only the
index's own origin, and a redirect is followed only to that origin) once
an explicit published refresh has stored them in `~/.harness/catalog/claude/published-docs.json`;
that refresh is the only step that fetches them and `team catalog --refresh` runs it, so
`team route --refresh`, `team preflight --refresh` and `team catalog` without `--refresh`
read the stored file only. Published ids become documented entries (listed, not launchable without access
evidence); the snapshot keeps their context window, max output, effort levels (only when the
overview has an effort-levels row; the live page of 2026-11-26 has only "Default effort", so
no effort list is declared), default effort, lifecycle state (`active`, `legacy`,
`deprecated`, `retired`), retirement date (a "Not sooner than ..." floor is not a date and
reads `null`) and
replacement as entry `capabilities` (figures as decimal strings). A static-list id that only
the deprecations page names gets its lifecycle, never a new entry. A page whose tables lost
the expected labels adds nothing (reason `published_layout_changed`) and the static list
still serves. While a notice is pending, text output of `team route --refresh` adds one
line (`Model catalog changed (claude): ...`) and the JSON gains `catalogReevaluation`
(`pending`, `provider`, `changeCount`, `firstDetectedAt`, `updatedAt`, `added`, `removed`,
`accessChanged`, `newerGenerationDetected`); without a notice the output is unchanged.

`team catalog` without `--ack` is read-only. It prints, as separate groups: launchable
models, models listed but not launchable (access not verified), candidates (current
hints: discovered, not routable), legacy hints (older generations than the newest
documented one: valid history, not routable) and uncertain hints (ambiguous or malformed
listing slugs: records with a `reason`, never candidates). Each model line carries
`existence`, `access`, `discoveryState` and `probePolicy` when set; a `probePolicy=owner_consent`
line (Fable) adds "owner consent required before any probe" even when access is `allowed`.
Then it prints the last recorded diff and whether a re-evaluation notice is pending.
`--json` emits `provider`, `snapshot`, `models`, `candidates`, `hints`, `lastChange` and
`pendingReevaluation`; `hints` is `{current, legacy, uncertain}` (hint entries with
`hintClass`; `uncertain` holds `{source, slug, fetchedAt, reason}` records) and `candidates`
stays the union of `current` and `legacy`. `hints` is additive: snapshots written before it
still load and display (a malformed hint-only id such as `claude-sonnet-35` reads as an
uncertain record with reason `malformed_id`). If a provider lists that exact ID, its
lineage stays unknown rather than implying generation 35 or 3.5. Its ID and entitlement
are unchanged. Only the `claude` provider exists. A hint
never grants access, aptitude or launchability, and a hint-only id appears under
`candidates`/`hints`, never in `team providers` or in routing.

A model seen in a real host run (`existence: observed`) is a client observation, not
access. It becomes `access: allowed` only with an explicit full model id, the same account
fingerprint and subscription type as the account in use, consistent client-reported
identity across init, assistant message and `modelUsage`, a run reference, a recent
`observedAt` (7 days) and no `owner_consent` policy; a `denied` or `probe_timeout` entry always
wins. Otherwise it stays `unverified` and the `--json` model entry carries an additive
`observation` field (`{source: "client", attestation: "none", grant, reasons[]}`, reason
codes such as `alias_requested`, `account_unbound`, `identity_unconfirmed`,
`provenance_missing`, `stale`, `owner_consent`). Text output is unchanged. See
`docs/catalog.md`, "Observations".

`--json` also emits `providerModels` and `externalEvidence`, read from stored evidence
only. `providerModels.claude` lists every documented or observed Claude model and
`providerModels.codex` (`status`, `source`, `savedAt`, `models`; `status: "unavailable"` with
a `reason` when no Codex model list is stored: run `team catalog --refresh` or `team preflight --refresh`) lists the
Codex models of the stored account catalog (`model/list`). Each model carries `provider`,
`id`, `displayName`, `sources` (the evidence sources that list it, for example
`anthropic-docs`, `documented`, `codex app-server model/list`), `efforts` (the model's own
list, `null` when no source declares one), `effortSource` (`model`, or `provider_fallback`
when the static list low, medium, high applies), `defaultEffort`, `contextWindow`,
`lifecycle` (`state`, `retirementDate`, `replacement`; for Codex the replacement is the
`upgrade` successor) and `configurations` (one key `adapter::model::effort` per listed
effort, or the single `adapter::model` key when none is listed). `externalEvidence` holds
`artificialAnalysis` (`status`, `fetchedAt`, `provenance`, `matched`, `unmatched`) and
`lmarena` (`status`, `fetchedAt`, `attribution`, `provenance`, `weight: null`, `matched`,
`unmatched`): each published name (the Artificial Analysis slug as published, the LMArena
model name) is resolved against the Claude and Codex catalogs by the per-source alias
table; a matched name names its `configurationKey`, an unmatched one stays listed with its
`reason` (`unmatched_name`, `ambiguous_name`, `unrecognized_variant`, `empty_name`). No
match is guessed and LMArena carries no numeric weight. Text output adds a "Model details"
group (one line per model) and an "External evidence" line with the matched and unmatched
counts and the unmatched names.

`team catalog --refresh` is the explicit refresh of the published sources and the only
network of this command: it fetches the Anthropic published pages and LMArena
(`lmarena-ai/leaderboard-dataset`, CC BY 4.0) and reads Artificial Analysis free through
its refreshing reader (its key, 6-hour freshness and 1-hour failure pause apply; each
source keeps its own cache). It also refreshes the Codex account model list: it starts
`codex app-server` and sends only the JSON-RPC `initialize` and `model/list` requests
(following `nextCursor`), and stores the list in the same last-good store `team preflight
--refresh` writes; a failed read keeps the last good list (at most a day old), reported as
`cached`. Then it records the catalog snapshot through the same catalog step `team route
--refresh` uses, and prints the report. `--json` adds `publishedRefresh` (`anthropicDocs`
with `status`, `fetchedAt`, `entries`, `reason`; `artificialAnalysis` and `lmarena` with
`status`, `fetchedAt`, a count and `error`; `codexModels` with `status` (`measured`,
`cached`, `unknown`), `source`, `models` (a count), `cachedAt` and `error`; `catalog` with the
catalog step's `state`); text output adds a `Codex model/list:` line. A source that fails is
reported with its status and the others still run. It needs no project, never spawns
`claude`, never runs `codex exec`, never reads usage, rate limits or auth (those stay in
`team preflight --refresh`, which is unchanged), never probes entitlement or aptitude, and
never edits a team, strategy or approval. `--refresh` and `--ack` cannot be combined (exit
1).

The readers keep the published fields as the sources name them in their live shape of
2026-11-26. Artificial Analysis free: the domain indices come from
`evaluations.artificial_analysis_<domain>_index` (earlier placements are still read),
`intelligence_index_version` from the payload top level (a row-level value wins), the time
to first answer token from `median_time_to_first_answer_token_seconds`, and a
`model_creator` without `slug` keeps `creator: null` and its published name in
`creatorName` (no creator is derived). LMArena: the `agent_capability` config publishes
`index_score`, `index_score_lower`, `index_score_upper` and `session_count`; `webdev` and
`text` publish `rating`, `rating_lower`, `rating_upper` and `vote_count`. Both are read into
the same row fields, each row names the columns it came from (`scoreField`, `countField`),
and `provenance.coverage` counts them per signal; LMArena still carries no numeric weight.

`team catalog --ack` acknowledges the pending re-evaluation notice by its digest: it
appends one ack line to the change log (`changes.jsonl`, append-only) and removes the
notice, so `team route --refresh` stops printing the line. It prints what was
acknowledged (number of changes, first detection, short digest; `--json` emits
`provider`, `acknowledged`, `digest`, `changeCount`, `firstDetectedAt`, `at`). It keeps
every change record and snapshot, never probes, fetches or refreshes, and never touches
approved teams, the strategy or approvals. With nothing pending it prints
`No pending re-evaluation notice to acknowledge (claude).` and exits 0 (running it twice
is safe). If a newer change replaced the notice while it ran, it refuses with exit 1 and
leaves the notice. A catalog change after the ack raises a new notice. Design notes live
in the repository's `docs/catalog.md`.

### Per-task admission (inactive by default)

```bash
kairo team route --role Reviewer --task-id TASK_ID --admission-contract 1 --cwd /path/to/project --json
kairo team task open --title "Fix the login flow" --cwd /path/to/project --json
kairo team task-state --task-id TASK_ID --cwd /path/to/project --json
kairo team admission enable --yes --cwd /path/to/project
kairo team admission status --cwd /path/to/project --json
kairo team admission activate --hook-protocol kairo.launch-directive/v1 --cwd /path/to/project --json
kairo team admission disable --cwd /path/to/project
HARNESS_HOME=/path/to/isolated-home kairo team admission activate-isolated --hook-protocol kairo.launch-directive/v1 --yes --cwd /path/to/project --json
```

`team admission activate-isolated` (03A, A1 environment) activates admission **and the launch authority** for the project, only for an
isolated Kairo home. Its scope check runs first and refuses, writing nothing, when `HARNESS_HOME` is unset or relative, is not an existing
directory, is or resolves to the real account home (from the user database, not `$HOME`), is or lies inside the real `~/.harness` or has a
`.harness` that resolves to it, lies inside the real home or contains it, is owned by another user, or is group or world writable; a caller
home that is not the scope's home is refused too. It is not a bypass and never activates the real home or another configuration. It then
reuses the existing mechanisms: the same enable record as `enable` (preview without `--yes`; `--yes` needs an interactive terminal), the
coordinated activation gate (`--hook-protocol kairo.launch-directive/v1` is required) with `kairo.launch-authority/v1` listed beside the
directive protocol (the entry the launch gate reads), the reviewer snapshot refresh, and the isolated-home marker
(`.harness/isolated-home.json`, see `docs/bootstrap-isolation.md`). It exits 1 unless the gate's own readers then see admission effective
and the launch authority active. `admission disable` is the rollback; a later plain `admission activate` records the directive protocol only.

Admission is **inactive** unless two independent conditions hold: the project's
`admission-contract.json` (beside the launch ledger under the harness home,
resolved from the project root, never from a prompt, an Agent input or an
environment variable) is enabled, and the caller passes `--admission-contract 1`.
The flag only declares that the caller can honor admission; the file alone or the
flag alone leaves routing exactly as before. The file has three states that are
never merged: absent (inactive, earlier behavior), valid with `enabled` not true
(inactive), and corrupt, unreadable or of an unknown schema or contract (inactive
with an explicit error and no acceptance credit through that route; `team route`
prints the error on stderr so stdout stays byte-identical). `team admission
enable` previews without `--yes` and records `coreCommit`, `pluginVersion` and
`activatedAt`; applying needs `--yes` and an interactive terminal on both stdin
and stdout, and otherwise refuses with a message to run it in your own terminal,
writing nothing. That check prevents accidents and is not a barrier against
processes under the same user. `team admission disable` is the rollback and needs
no terminal. The kairo-router hook denies both `enable` and `disable` from the
main session, including through `node` or `sh -c`; it can also be invoked indirectly
by a process the hook does not inspect, so the file records an operational
declaration of the project's intent and not proof of who wrote it.

`team admission activate [--hook-protocol V]` is the coordinated activation of the
core-hook launch protocol. The enabled file alone is only configuration: the core
writes an `activation` record into the same contract file (additive, the version 1
fields are untouched and the plain `status` never shows it) only when every
relevant consumer reports `kairo.launch-directive/v1`: `team exec` and the service
route report what this core supports, and the hook's report is `--hook-protocol`.
Without it, with an unsupported value, or when the contract is not enabled, nothing
becomes effective, any earlier record is removed, the pending consumers are named
and the exit code is 1. `team admission disable` writes a file without the record,
so the protocol returns to the legacy behavior and the ledger and routing trace
history stays. Until the record exists every path stays legacy; the hook's
`launchProtocol` option, off by default, only matters once it exists.

Active admission also changes which teams can be approved and routed (see
*Team independence and the contract* below): the file alone, read by approval,
retires the approval refusals of a split-provider Builder team and of a Reviewer on
a Builder provider; the router stops pinning Builders to one provider only where
the file is enabled and the caller can honor admission. Approving a team under the
file is never evidence that admission was applied to a launch.

When active, for a role with `independentReview` and a linked Architect task,
`team route` excludes every provider that wrote for the task (declared
authorship from the launch ledger and routing trace; a writing anomaly related to
the task by an execution link or a claimed task id also excludes its provider)
on top of today's filters. The response lists `excludedProviders`; with no
candidate left the decision is `WAIT_FOR_INDEPENDENT_REVIEW`. Builder launches
are never denied. `team exec` applies the same predicate before spawn when
`--role` names such a role and the task is linked; `team exec` is core, so the
project file alone decides there. Routing-trace rows record `admissionContract`
as `active`, `inactive` or `invalid` from core's own read: the stamp can only
withhold credit and is never evidence of provider or authorship, and it is not
evidence that a hook enforced or even saw the launch: on a `team exec` row it only
records core's own pre-spawn check.

With the contract active, every role (with or without a task) also gets
`admissionContract: "active"` and `exhaustedProviders`: the providers with a
current Router exhaustion marker, read by core from the launch ledger with its
expiry applied. Stale quota data, pacing, a missing answer and prompt text are
never exhaustion. When the only reason no candidate remains is those markers, or
the route would pick a marked provider, the decision is
`WAIT_FOR_AVAILABLE_PROVIDER` and no provider is named; an exhausted provider is
never launched automatically. Inactive routes carry none of these keys.

The kairo-router hook (0.9.1) denies a launch only on evidence: an active-contract
answer that names a linked Reviewer with no route, an answer that names an agent or
role with no authorized route (`P17`), a `WAIT_FOR_AVAILABLE_PROVIDER`
answer, or an unchanged launch that would reach a provider listed in
`exhaustedProviders`. When the route read fails, times out or is invalid, it
denies with `ADMISSION_UNAVAILABLE` only if it holds a fresh (two minute) memory of
an active-contract answer for the same Reviewer agent and task; otherwise the
launch proceeds unchanged and earns no credit. Routing-trace rows record
`enforcement`: `prevented` for a denial applied to the launch, `not_prevented`
when a Router decision (or its absence) did not stop a launch the host ran, so a
Router decision is never reported as a block the host did not apply. A row also
records `exhaustedProviderRisk` (provider and expiry only) when core's own read
finds a current marker for the provider of a hook or exec launch, whatever the
contract state.

Launch governance for unrouted agents: with an effective admission contract and a launch linked to a
task, a launch whose agent or role has no authorized route in the approved team is denied with row `P17` and
reason `NO_AUTHORIZED_ROUTE`. The same holds while the official default team is selected (`kairo team use
default`) but its approval is not valid or its seat is not launchable: its route answers
`OFFICIAL_TEAM_BLOCKED`, which is a no-route reason. A valid official seat for a linked task under active
project admission may route instead, without replacing release grants; a linked non-review launch that asks for a model
outside the selected official team's pool is still denied with `P17` (as `kairo team exec` refuses it), never kept as
continuity (`P7`). With the project team selected, or with no selection, such a launch keeps `P7` as before. The denial also holds while the project has no
approved team at all (`no_approved_team`). The gentle-ai review and judgment actors (`review-*`, `jd-*`) without a
linked task keep their continuity row (`P4`). The denial text names the agent and
`kairo team show`; nothing is launched and no credit is given. On the service route the same denial returns `WAIT_FOR_PROJECT_TEAM`, because waiting for a
provider does not resolve it. Without an active contract the launch goes on unchanged with no governance
credit, and the session shows one notice per agent name.

A linked review through a seat assigned with `kairo team assign` to a model with no capability evaluation (and
an acknowledgement for that exact role, provider and model) reaches row `P12u` when the caller declares it can
apply it (`rows: ["P12u"]` in the launch facts, which the 0.9.1 hook does): the launch is redirected to the seat's
model and recorded in the operational class, with no governance credit, `override: true` and
`capabilityUsed: "unverified"` in its ledger and trace rows (fixed when the launch is admitted, so a later reassignment of the seat
changes neither), and the task's verification stays pending. A caller that does not
declare the row, such as an older plugin, gets the existing `P9` denial with the qualification reason
`capability_unverified`. `kairo team exec`, the run launch gate and the service route declare it, so a review wrapped for
another provider also runs; `team exec` records it in the operational class with `override: true` and
`capabilityUsed: "unverified"`.

**Contained Claude launches (L1).** A native Claude launch of a role whose registry permission is
`read-only` or `scratch-only` (for example `team-explorer`, `team-test-runner`) is decided as a `P12u`
redirect whose target carries `containment: "read-only" | "scratch-only"`, for a caller that declares
`rows: ["P12u"]`. The transport is a function of the permission and the original provider only; the
hook launches `kairo-claude`, whose `kairo team exec --provider claude` decides the launch again and runs
the role under `srt` with deny-by-default writes: a read-only role may write only its execution-private
auxiliary directory (`TMPDIR`) and `/dev/null`, a scratch-only role also its assigned scratch root
`<home>/.harness/scratch/<executionId>`; never the home directory, the project, `~/.claude`, `~/.codex`
or another host's configuration. `team exec` refuses the launch, spawning nothing and substituting no
provider, when containment cannot be verified (non-macOS, `srt` missing or unpinned, a canary that finds a
denied write allowed); a timeout is final and keeps the profile. The absence of the Bash tool is never
accepted as containment. A linked (admission-bound) Reviewer redirected to Claude (`P12`) is contained the
same way: its credit, independence exclusion and task identity are unchanged, only the transport carries
`containment: "read-only"`. A direct `kairo run` of a read-only Claude no longer has the allow-default
`sandbox-exec` profile: it is refused with a pointer to `kairo team exec`. The admission-bound `P12u` of an
acknowledged seat keeps its labels, and scoped-write roles, `kairo-*` wrappers and gentle-ai actors keep
their previous launch. Residual limits: the sandbox contains writes,
not reads; processes of the same user outside the sandbox are not constrained; live containment is macOS
only. With no valid directive the hook (row `X7`) now denies a native Claude subagent
(`CONTAINMENT_UNVERIFIED`, with the remedy to launch it through its `kairo-*` wrapper or restore the
core) instead of launching it unchanged; `X1` and the other rows keep their behavior, and a missing,
invalid or expired reviewer snapshot never authorizes a launch. S12 (owner decision, supersedes the earlier
MA2 F5 contract) retires `X7` as a launch authorization when the scope of the launch cannot be resolved: a
corrupt or unreadable admission contract, an effective contract with no decision of the Router, or conflicting
admission evidence is INDETERMINATE and is denied for every launch (a native subagent, a `kairo-*` wrapper
and a gentle-ai actor, marked or not) with `X3` (corrupt or unreadable, `ADMISSION_STATE_UNKNOWN`, remedy
`kairo team admission status --json`), `X2`, `X4` or `X5`, in the hook, in the protocol mirror and in the
core (`team exec` and `kairo run` refuse with `X3`, and `task-stash` issues no attempt: there is no degraded
continuity; the conversation service route answers an unmarked corrupt contract with `WAIT_FOR_AVAILABLE_PROVIDER` carrying `X3`
and the remedy, or `X6` while a confirmed exhaustion restricts the provider, never a ROUTED legacy route flagged degraded). A confirmed restriction is still `X6`. The `X7` keep for a wrapper or a gentle-ai actor remains
only where the contract is not effective at all (nothing governs the launch), and a disabled contract (an
explicit `contract_inactive`, `X1`) stays the legacy route.

A gentle-ai actor name launched through the hook keeps its unchanged pass-through
and writes one trace row with `nameClaim: unauthenticated` and governance
`observable` (provider from the name's vendor, no execution id, no ledger row). A
linked launch under such a name counts as a writer and can only deny; it is never
a Reviewer for admission or task state and earns no credit.

`team task open --title TEXT` registers a task in the Architect store (state
`draft`, no plan) with the same id generation as a planning request. It adds no
state, creates nothing automatically, and registering a task never grants
retroactive authorship. `team task-state --task-id ID` is read-only and
returns only `WAIT_FOR_TASK_IDENTITY`, `WAIT_FOR_INDEPENDENT_REVIEW` or
`REVIEWED_PENDING_PROVENANCE`, with fixed reason codes; the last also requires
the review launch to have run with admission active, a completed outcome and a
pass verdict bound by `--execution-id`. No path returns an accepted state.

The role lookup reads only local approved strategy, routing inputs, run
history, local account usage samples, and the project launch ledger. It never recovers runs, probes providers, calls the network, or writes
files. Normal model-intelligence refreshes maintain one routing-input cache per
project in `~/.harness/sessions/<project-key>/routing-input-cache.json` (under
`HARNESS_HOME` when set). The cache includes every qualified role candidate,
provider capacity, eligibility, entitlement gates, and capability evidence.

With local usage samples and a ledger, routing checks task affordability before
balancing distribution. `admission.candidates` reports each model's estimated
five-hour cost, admission/rejection reason, and earliest `waitUntil` (epoch
milliseconds). `admission.decision` is `admitted` or `wait`; `why` includes the
same explanation in plain output. A wait returns `WAIT_FOR_PROJECT_TEAM`, no
provider/model/agent, and launches nothing. Route again after the reset; a future
reset is not a capacity reservation.

The per-task cost is an estimate from observed before/after consumption deltas:
the median of at least three isolated runs or launches bracketed by samples
without a quota reset or overlapping recorded work, searched in proximity order:
the same model and role tier (`model-tier`), then the same model family and tier
(`family-tier`, the shared lineage parser's family), then the provider and tier
(`provider-tier`). Every estimate carries `provenance` (`kind: estimate`, `level`,
`samples`) and rejection reasons name it, for example `cannot cover 30% task cost
(estimate: provider-tier, 3 samples)`; it is never reported as observed
consumption. Without history at any level the amount is unknown
(`fiveHourPercent: null`, `level: none`; there is no default percentage) and the
task is admitted by trusted availability only: every window known with quota
left after the known reservations, at most one open unknown-amount launch per
provider (a second one waits with that reason). Weekly cost uses an observed
weekly-per-five-hour ratio; without one the weekly window is checked for
availability only, never charged the five-hour points. Known current windows must
cover the cost. Launch grants record the same estimate (`costBasis: estimate`,
`estimate.level`, `estimate.samples`) or an unknown amount (`amount: unknown`,
`costBasis: unknown-amount`), capped at one open per provider. Missing or expired quota observations
never block an otherwise qualified model: unknown quota retains the chosen
in-band assignment, without inventing a refill or capacity measurement.

The route reads each provider's usage samples once, through one quota view that
keeps five values apart: available, unknown, reserved (live launch-grant holds,
never read or created by a route query), observed consumption and the per-task
estimate. Availability comes only from trusted observations (the
`latestObservedWindows` rule: `observed` rows from a registered source, still
valid); legacy, unregistered, estimated, attributed and stale rows are unknown,
never available and never exhausted. When the cached capacity has no usable
windows for a provider, or a trusted observation is newer than the cache, the
trusted windows take its place; a trusted denial or 0% makes the provider
exhausted until that window resets. An unknown view leaves the cached capacity
unchanged. The history rows keep feeding the cost estimate and pacing as before.
The conversation service route (governed delegation, `routeProjectExecution`) reads
the same view: its live snapshot counts as read at routing time, so a trusted
observation replaces a provider's live capacity only where that snapshot has no
usable windows.

Before waiting, routing tries every qualified, entitled, executable alternative
across configured Claude/Codex providers within the role's capability band.
Builder-provider unity and independent-review constraints still apply. A narrowed
cost cohort cannot hide another qualified alternative. `rejections` records each
refused alternative as `{provider, model, reason, reasonCode?, detail?}`; `reason` is `exhausted`,
`unqualified`, `outside band`, or `not entitled`. `reasonCode` (additive) names the verifiable cause
behind the label, because four different causes share `unqualified`: `outside_band`, `not_entitled`,
`quota_exhausted`, `quota_not_admitted`, `provider_unity_veto`, `independence_veto`,
`independence_excluded`, `capability_unverified`, `not_in_qualified_set`, `not_automatic`,
`entitlement_unverified`, `entitlement_temporary` and `provider_ineligible`. The same refusals appear in `why`,
including on WAIT. Entitlement rejection can switch to an entitled alternative;
it never authorizes the rejected model. WAIT means no compatible candidate can
currently run; a known feasible reset is reported when available.

Every `unqualified` refusal carries its own `detail` (`outside band` names its cause in the label); a provider's eligibility
note (for example a quota message) never stands in for it. `provider_unity_veto` names the Builder
provider, `independence_veto` the Builder providers the reviewer must avoid, `independence_excluded`
the provider that wrote for the task, and `not_in_qualified_set`
the role's own qualification result: owned-evidence competition (the models holding a validated,
identity-confirmed pass of the role's probe), no public evidence, no measurement for the role's
required capabilities, provisional evidence next to comparable candidates, or a role fit below the
demand floor. Evidence counts per responsibility: only the role's own probe is read, and a pass whose
served identity is unconfirmed (or a historical pass without identity) is named in the detail as
pending, never as a qualification.

**One generation policy on every routing path.** A superseded model (published lifecycle first,
catalog lineage second) is outside ordinary selection for every role; `justified_legacy` (a
demonstrated material advantage over every successor) only recommends an exception and needs an
explicit Owner authorization. A lineage
supersession holds only while a newer generation of the same family is accessible now (automatic and
not denied, temporary limits included). The project route rejects such a model with
`reason: superseded`, `reasonCode: generation_superseded` and the successor in `detail`; the
distribution pool (`qualifiedRolePool`) leaves it out and lists it in `generationExcluded`; the
provisional bootstrap team reports it in `excluded` (gate `generation`); the Bootstrap Analyst
catalog keeps it as a manual choice but never stars or tags it (`generation.superseded: true`). An
approved seat that is superseded is never selected. When an eligible successor or alternative (any
approved provider) qualifies for the role with evidence of its own (the router's shared scorer
qualified it in this route: `quality.basis: router_scored_qualified`; an approved model's aptitude is
never inherited, a caller pool alone is no evidence, and an unconfirmed identity never qualifies),
it serves the task as a compatible substitution: `ROUTED`, `assignmentSource: generation-succession`,
`decisionClass: task_dynamic_selection` and a substitution record with `cause: generation_succession`,
`reasonCode: generation_superseded`, `enablingPolicy.id: generation-succession`; no reapproval is
needed (`substitutionRule: policy_substitution`). Without one the route is `WAIT_FOR_PROJECT_TEAM`
with `blockedReason: generation_superseded`. When a current-generation candidate is eligible but has
no evidence of its own, the route proposes it: `substitutionRule: reapproval_proposal`,
`reapprovalRequired: true` and a `recommendation` that is not applied, with `why` saying `No eligible
model qualifies for <role> with evidence of its own: <model> has none for <role>; an approved model's
aptitude is never inherited.` When no current-generation candidate is eligible, the responsibility is
blocked with its cause and reapproval is not requested, because no concrete change would resolve it
(`substitutionRule: responsibility_blocked`, `reapprovalRequired: false`; `why` lists why every
current candidate is ineligible). `justified_legacy` is a classification that recommends a historical
exception on a technical, an economic or a mixed basis; it is never an authorization to use a replaced
generation, so the model is excluded like any other superseded one and its exclusion record reports the
classification (`statuses`, `classified`, `justifiedFor`). An absent, empty or incomplete classification
recommends nothing. The only authorizations are the explicit Owner choices that already exist: the user's
manual pick, an explicitly assigned (`override`) seat and an acknowledged locked seat. They are not
ordinary selection and keep their model; the route lists such a kept row in `generationKept` (`provider`,
`modelId`, `authorization` (`manual_pick`, `override_seat` or `locked_seat`), `status`, `basis`,
`successor`, `supersession`) and each admission candidate that is one carries
`generation: {status, basis, successor, authorization}`, so no kept superseded candidate appears
unexplained. The lineage and generation of a model come from its id (any family word, never a list of
families), so the newer generation of a family nobody has named yet retires its predecessor the same way.

**The approved model is kept while it stays admissible.** Admission always assesses the
approved model of the role, even when the supplied pool does not list it, and keeps it
(`assignmentSource` stays the approved one and `why` says "per the approved project team")
while it passes the entitlement, qualification and quota gates. Before admission runs the
router has already applied the tier band, the independent-review rule and the builder-provider
rule to the role's model, so at admission time only three kinds of loss can still make the
approved seat inadmissible, and they are handled as follows:

- **Lasting loss** (`not_entitled`, i.e. the entitlement is denied, `not_in_qualified_set`,
  `not_automatic`): the four substitution rules of the shared approval authority apply (they replace the
  former F5 block, which never substituted). An admitted alternative that qualifies for the role with its
  own evidence inside the approved policy (an approved provider, the router's scorer qualified it) is
  substituted automatically and recorded: `ROUTED`, `assignmentSource: policy-substitution`,
  `substitutionRule: policy_substitution`, `decisionClass: task_dynamic_selection` and a substitution
  record with `cause: policy_substitution`, `reasonCode` the loss code and
  `enablingPolicy.id: policy-substitution`; no reapproval is requested and the approved team is not
  changed. When the only admitted alternative is outside the policy (no evidence of its own) the route is
  `WAIT_FOR_PROJECT_TEAM` with `substitutionRule: reapproval_proposal`, `policyGap`,
  `reapprovalRequired: true`, `approvedModel`, `blockedReason` (the reason code) and
  `recommendation: {provider, model, assignmentSource: "recommendation", applied: false}`, a material
  change proposal. The recommendation is deliberately not `suggestedAlternative`: the cockpit
  executes that field after one confirmation, which would be the substitution. Reapprove the team
  (or assign the role) to change the model.
- **Lost qualification** (stage 03A): the router's scorer re-evaluates the approved seat instead of
  trusting it. A seat the approval recorded as qualified (its decision evidence, not provisional) that
  the scorer's evidence now covers without qualifying it for the role has lost its qualification: the same
  rules apply with `blockedReason: qualification_lost` (a policy substitution with
  `reasonCode: qualification_lost`; or `responsibility_blocked` with `reapprovalRequired: false` when no
  eligible alternative qualifies; or a reapproval proposal). Every route whose seat the scorer does not
  qualify reports the verdict in `seatQualification` (`state`, `code`, `detail`, `qualifiedAtApproval`),
  never silently; a seat the evidence does not cover, one approved without recorded qualifying evidence and
  an explicitly assigned seat route as before.
- **Unverified entitlement** (`entitlement_unverified`: a stale, never-probed or missing entry, which is
  unknown rather than lost): also `WAIT_FOR_PROJECT_TEAM` with the recommendation and nothing
  substituted, but without `reapprovalRequired`; `substitutionRule: refresh_evidence` and
  `refreshEvidence: {command, maxAttempts}` name the existing re-probe and its bound; `why` ends with
  the remedy, `Run kairo team verify-access --refresh to re-probe.` The seat is never routable without
  entitlement proof.
- **Temporary cause** (the provider's quota cannot fund the task now, quota exhausted, provider
  unavailable, or an entitlement blocked only by a temporary limit such as a 429 with `retryAfterMs`,
  `entitlement_temporary`): keeps the designed per-task admission reroute, but the route says
  `<model> replaces the approved <model> for this task` and never describes a replacement as "per
  the approved project team".

**Three decision classes.** A route that has an approved seat and resolves to a model, or that is a lasting-loss
block, says which kind of decision it is in the additive `decisionClass` field, and the three are never merged. Other
blocked routes (`no_independent_reviewer`, `independent_reviewer_unavailable_now` and any block with
`reapprovalRequired: false`) carry no `decisionClass`, and neither does a route whose replacement cause cannot be
named (`src/global/team/route-substitution.js`, `withRouteSubstitution`):

1. `approved_composition`: the route uses the model the approved team names. A phase or manual route that lands on that same model is this class too.
2. `task_dynamic_selection`: Kairo replaced the model for this task alone, inside a policy that was approved
   beforehand. No human authorization is requested for an ordinary task, and the approved team is not changed.
3. `structural_change_requires_reapproval`: the approved model was lost for good and only a reapproval proposal exists (the lasting-loss block above). A responsibility blocked with no eligible alternative (`substitutionRule: responsibility_blocked`) asks no reapproval and carries no `decisionClass`.
   Nothing is substituted until the team is reapproved.

A per-task replacement never changes the approved team silently: the stored team, the strategy and the model
list stay as they are, and the next task starts again from the approved model. A need that falls outside the
enabling policies below is an exception and asks for approval; it is never invented.

**The approved team fixes scope, not models (Stage 02 S4).** The approval covers the team's roles,
responsibilities, permissions and policies. Replacing the model of an approved seat with an eligible model
inside that policy (same role, scope, permissions and policies) is a compatible substitution: automatic,
recorded with its reason, and never a per-model approval. A material change keeps its approval requirement:
a candidate on a provider outside the approved team (`structure.teamProviders`, recorded when the team was
formed) is refused with `reason: material change`, `reasonCode: material_change` and `detail` `<provider> is not
a provider of the approved team (<providers>); adding a provider is a material change that requires approval.`;
a strategy without that record keeps today's providers. When quota, availability or execution capability make
the approved configuration non-viable, every role takes the best eligible alternative across the approved
providers through the existing mechanisms (rotation, quota re-route, availability fallback, admission); the
vetoes V1 to V6 still apply and admission is not activated by this.

**Decision stability when capacity returns (`ASSIGNMENT_HYSTERESIS`).** Every alternative is evaluated again;
nothing forces a return to the previous provider. Without capacity rotation, a role keeps its current
assignment (its most recent accepted launch in the last 7 days, the run-history window of distribution) while
that assignment stays valid under every gate of the route and sits in the same price band as the re-evaluated
pick: peers inside a price band are equivalent, so no numeric margin is used. The only sufficient reasons to
move are `assignment_not_viable` and `different_price_band`. A kept assignment is `assignmentSource: hysteresis`
with a substitution record `cause: assignment_hysteresis`, `reasonCode: assignment_kept`,
`enablingPolicy.id: assignment-hysteresis` and an evidence row `{kind: "hysteresis", policy: "same_price_band",
current, reevaluated, band, lastAssignedAt}`; `why` says `<role> keeps its current assignment <model> (<band>
price band, last assigned <time>)`. Per-task capacity rotation keeps its own approved policy and is not damped.

**Review independence levels.** For a review role the authors of the work are the providers recorded as task
authors, or, without them, the team's Builder seats. `preferred`: another provider. `alternative`: the same
provider as an author but a different model, accepted only where the approved policy allows it (V6 already
refuses it for a two-provider team without an active contract) and the task risk does not require another
provider. `insufficient`: a model that wrote the work; never accepted (`reasonCode: self_review`, detail `<model>
wrote this work; a model never reviews its own work (independence insufficient).`). A task risk of `security`,
`authorization` or `concurrency` (`readTeamRoute` input `reviewRisks`; there is no CLI flag yet) refuses the
alternative level (`reasonCode: independence_required`). With no valid reviewer the route stays pending:
`WAIT_FOR_PROJECT_TEAM`, `blockedReason: no_independent_reviewer`, and `why` starts `<role> has no eligible,
qualified reviewer at the independence level this task requires: <reason>`. A routed review role carries
`reviewIndependence: {level, authors, risks}`. Independent context is a property of the launch (every delegated
reviewer starts in its own context).

**Which mechanism may replace the approved model, and under which policy.** Each replacement carries one
additive `substitution` object (`schema: "kairo.route-substitution/v1"`; absent when the approved model is used):
`{approvedModel{provider, modelId}, selectedModel{provider, modelId}, cause, class: "task_dynamic",
enablingPolicy{id, summary}, scope{kind: "this_task", persisted: false, retryAfterMs?}, quality{basis, met}, reasonCode, evidence[]}`.
The approved model, the selected model, the cause, the enabling policy and the temporal scope are therefore always
recorded together. `substitution.approvedModel` is the authoritative record of the approved model. The route's `why` sentence
(`<model> replaces the approved <model> for this task (<assignmentSource>)`) names it only for the rotation, tier-band,
independent-review and admission replacements; a `phase` route (`delegates to <model> per the current quota phase`), a
`manual` route (`keeps your manual pick`) and the live quota re-route and availability sentences (`re-routed from <model> to
<model>`, `<model> is not currently entitled ... uses ...`) name the model that was current at that step, which after an
earlier replacement is not necessarily the approved one; only the re-route notice of a rotation that left a pressured
approved provider names the approved model itself.

One route carries one record: the approved seat, the final model and the LAST cause. When two mechanisms moved the model
(for example the approved model, then an independence move, then a quota reroute) the record names the approved seat and the
final model with the last cause, and `also_applied` lists the causes the router tracks for an independence move; the
intermediate models are not recorded (limitation: there is no `intermediate_hops` evidence row, because the router does not
keep the chain of models it passed through).

`quality` says what the router itself established about the replacement, never more. `basis` is
`router_scored_qualified` (the router's own scorer qualified the replacement: `met: true`),
`caller_pool_qualified` (the model came from a caller-supplied pool, fallback list or manual pick and the router
trusts it without scoring it: `met: null`, unknown to the router and asserted by the caller) or `not_checked`
(`met: null`). `met` is `true` only under the first basis. Role compatibility (`outside band`) is a tier-class gate,
not a quality floor, so it never turns `met` true by itself. There is no `quality_floor` evidence row.
`reasonCode` is a fixed vocabulary (the rejection codes above plus `capacity_rotation`, `outside_pool_band`,
`approved_unavailable`, `quota_pressure`, `task_admission`, `quota_phase` and `manual_pick`); trace rows persist an
unknown value as `unrecognized`.

| `cause` | `enablingPolicy.id` | What may happen |
| --- | --- | --- |
| `independent_review` | `independent-review-contract` | A Reviewer that would share a provider with a Builder (the team-wide veto, contract inactive) or sits on a provider that wrote for the task (the per-task exclusion) moves to an eligible candidate. The candidate must pass every gate `rejections` reports (qualification, entitlement, automatic access, provider eligibility, band); only a wait for quota or a temporary entitlement limit may remain. The route is labelled `assignmentSource: "independent-review"`, also for a task-exclusion replacement. `evidence` lists the Builder providers, the excluded (task-author) providers and the mode, and a `review_contract` row (see *Task-level independence* below). When an independence rule removed the approved model, `independent_review` stays the cause even if a band yield, a capacity rotation or admission then picked among the independent candidates (the route keeps that mechanism's `assignmentSource`); the mechanism is recorded in an `also_applied` evidence row. |
| `tier_band` | `tier-band-efficiency` | An approved model that is outside the role's compatibility band (for example a frontier model on a labor role, or one whose capability is unverified) or outside the supplied pool yields to the best eligible peer inside it, with or without admission; when admission itself moves the model the cause is `admission`, `quota_reroute` or `availability_fallback` instead (by the approved model's rejection code), and a yield that an independence rule caused is `independent_review`. A member that is not entitled or not executable never replaces it; the approved model then stays. `evidence` carries the price band of both models (`price_band`); `quality` states whether the router scored the replacement. |
| `distribution_rotation` | `capacity-rotation` | Per-task rotation among admitted, eligible, qualified peers, by remaining quota and reset pace. An ineligible, unentitled, exhausted or pressured candidate is never a rotation target. `evidence` lists the rotation candidates and the observed quota windows of both providers. A rotation that lands on the approved model records nothing. |
| `availability_fallback` | `availability-fallback` | The approved model is temporarily unavailable or not entitled now; a qualified, entitled, executable alternative serves this task. `scope.retryAfterMs` is set when a temporary limit reported one. |
| `quota_reroute` | `quota-reroute` | Quota pressure or exhaustion on the approved provider: the live reroute, the designed admission reroute for a temporary cause, and a rotation that left a pressured approved provider. `evidence` carries the observed quota windows. |
| `admission` | `task-admission` | Task admission chose another admitted candidate for a cause that is neither quota nor availability. |
| `quota_phase` | `quota-phase-plan` | The approved strategy's current quota phase plans a model other than the approved one and it is admitted, entitled and executable (`assignmentSource: "phase"`). `evidence` carries the phase window (`phase_plan`) and the observed quota windows. A phase that plans the approved model itself is `approved_composition` with no record. |
| `manual_pick` | `manual-pick` | A manual host pick pins the role to a model other than the approved one for this task (`assignmentSource: "manual"`); admission can still move it for quota. `evidence` names the pick (`manual_pick`). A pick equal to the approved model is `approved_composition` with no record. |

**Task-level independence.** The independent-review guarantee is per task, not per team: the Reviewer must be independent
of the providers that actually wrote the artifact under review, not necessarily of the Builder assigned to the team. A
replacement for `independent_review` carries the fields below in the `review_contract` evidence row and, identically,
in an additive `independence` block on the substitution record (persisted on trace rows after strict validation). Three
layers are kept apart and never merged into one boolean: **authorship independence** (`taskIndependent`, `independenceBasis`,
`independenceStatus`), **team independence** (`teamIndependent`) and **certification** (`certification`). Only the third says the
review may be declared independent and approved.

| Field | Meaning |
| --- | --- |
| `taskIndependent` | `true`: the effective task authors are recorded and none shares the Reviewer's provider. `false`: the Reviewer's provider is among them. `null`: the authors are unknown or only partly identified (never `true` without evidence). |
| `teamIndependent` | `true`: the Reviewer's provider differs from every Builder provider of the team. `false`: it shares a provider with a team Builder. `null`: no Builder provider is known. |
| `independenceBasis` | The evidence used: `task_authors_recorded`, `task_authors_incomplete` (a writer's provider was not identified), `task_authors_unknown` (no recorded author), `reviewer_not_qualified` (see below) or `no_independence_input`. |
| `independenceStatus` | `verified` (authors recorded, no overlap, the Reviewer is not known to be unqualified), `unverified` (authors unknown or incomplete, or the Reviewer is not established as qualified) or `violated` (the Reviewer's provider is among the authors; the router never selects such a Reviewer, so this appears only on a record built directly). `verified` is authorship only. |
| `certification` | `{certified, certificationBasis}`. `certified` is `true` only when `independenceStatus` is `verified` AND the Reviewer's aptitude (`qualification.aptitude`) is `QUALIFIED` AND its identity (`qualification.identity`) is `confirmed`. Otherwise `certified` is `false` and `certificationBasis` names the first missing layer, in this order: `authorship_not_verified`, `aptitude_pending`, `aptitude_not_qualified`, `aptitude_unevaluated` (no aptitude record), `identity_failed`, `identity_unevaluated`, `qualification_not_established`; `authorship_aptitude_identity_verified` is the basis of a certified review. |

The two axes are never one boolean. A Reviewer that shares a provider with the team Builder but with no effective author of
the task is allowed when it passes every gate, and is recorded as `teamIndependent: false`, `taskIndependent: true`,
`independenceStatus: verified`. A Reviewer that shares a provider with any effective author of the task is never selected for
the mandatory independent review: the router uses another eligible, qualified candidate or blocks with
`no_independent_reviewer` and its remedy. Several authors exclude all of their providers (the exclusion list is the set of
providers that wrote for the task). Unknown authors never certify an independent review: the route may still resolve, but the
record says `independenceStatus: "unverified"`, `taskIndependent: null`, and the route carries no `independence` label.
`independenceStatus: "verified"` is a statement about authorship only, so a verified review is not yet a certified one. The route never certifies the Reviewer's identity (the served
model is confirmed at launch: `qualification.identity` is `unevaluated`, or `failed` when a supplied identity gate failed) and never
treats an absent aptitude record as a pass: an explicit `PENDING` or `NOT_QUALIFIED` aptitude state, a failed identity gate or a model
the router neither scored nor received from the caller make the status `unverified` with basis `reviewer_not_qualified`. A
candidate without capability evidence (`capability_unverified`, `not_in_qualified_set`) is rejected and never selected; a
caller-supplied pool member is trusted for routing and reported as such in `qualification.basis` and `quality`.

**Production routes show `certified: false` today.** The route reads an aptitude record only for the approved seat (a
replacement never carries one) because aptitude persistence is not wired to the production pools, and the identity gate is
unevaluated at route time (the served model is confirmed per launch). So every route built by the router reports
`qualification.aptitude: "none"` and `qualification.identity: "unevaluated"`, `certification: {certified: false,
certificationBasis: "aptitude_unevaluated"}` (or `authorship_not_verified` when the authors are not verified) and the legacy `independent: false`,
even when authorship is `verified`. `certified: true` appears only on a record whose eligibility view carries a `QUALIFIED`
aptitude and a confirmed identity gate. No consumer may treat `independenceStatus: "verified"` alone as an approved review.
Authors are real provider ids only: null, empty and non-string entries of the exclusion list are not authors (a list of
only such entries is "no recorded author", never `verified`), and the unidentified-writer count is a finite number or a
numeric string (anything else counts as none, exactly as the callers pass it).

A route that keeps the approved Reviewer (no replacement) is `approved_composition` and carries no `independence` block:
that is neither a claim nor a denial of independence, and a consumer must not read the absence of the block as independence.

What is not guaranteed: the authors are the providers recorded as having written for the task (the linked task's launch and
trace rows, read by the authorship reader). A write the ledger did not record is not an author, so `verified` is only as
complete as that record; writers whose provider is unknown downgrade the status to `unverified` rather than pass it. A
project that wants a stricter rule applies it through the same exclusion input: listing the Builder providers next to the
task authors excludes them as well (and then `teamIndependent` is `true` too), and a stricter policy can never lower the task
minimum, because the exclusions are only ever added to it. There is no separate policy field: the contract-inactive team-wide
Builder-provider veto is the existing strict mode, and with an exclusion list it applies together with the per-task
exclusion (neither weakens the other). With several eligible, qualified, task-independent candidates the router keeps its
existing soft preference for a provider outside the Builder providers (`teamIndependent: true`) when the contract is
active; it is a composition preference, never a global veto, and it does not override the cost or aptitude ordering.
Both the core service route and `team route` pass the authorship reader's count of writers whose provider could not be
identified to the router, so the two paths give the same answer: with unidentified writers the record is `unverified`
(`independenceBasis: "task_authors_incomplete"`, `taskIndependent: null`) while the recorded authors are still excluded.

The legacy `review_contract` fields stay for current consumers with a documented, narrower meaning: `independent` is
`true` exactly when `certification.certified` is `true` (verified authorship, `QUALIFIED` aptitude and confirmed identity), so
it is `false` on every route built today and never claims more than the record proves. It is not authorship-only (read
`independenceStatus` for that) and it does **not** imply team independence (read `teamIndependent`). No consumer in this
repository reads it outside tests (the host plugin's plan display reads only an `independence` field of a plan row and the `Not provider-independent:` text of `why`, never `review_contract`). `independentOfTaskAuthors` equals `taskIndependent` and
`outsideBuilderProviders` equals `teamIndependent` (both `null` when unknown). `eligible: true` states only that the
selected model passed the router's candidate gates; qualification detail is in the additive `qualification` object
`{basis, aptitude, identity}`. The route-level `independence: "independent"` label is unchanged and legacy: it is set only
by the contract-inactive Builder-provider veto and states team independence (the selected provider is outside every Builder
provider); it is never set under the active contract and is not a task-level claim, so read the substitution's
`independence` block for the task-level guarantee.

Every substitution records the approved model, the selected model, the cause, the enabling policy and the temporal
scope. A per-task substitution never modifies the approved team silently. When no candidate satisfies the contract
the route is a blocking state with an explicit reason and remedy, never an invented exception.

**Labelling difference from the previous behavior on the inactive-contract path.** With the contract inactive, a task or provider-exclusion
replacement of a Reviewer now carries `assignmentSource: "independent-review"` (it was labelled `tier-band` before), and a Reviewer
route that finds no eligible, qualified candidate outside the excluded providers gains `blockedReason: "no_independent_reviewer"`
with its `remedy`. The decision, provider and model are unchanged; only the label and the explanatory fields differ. Also,
`blockedAssignment.model` now carries the full catalog fields of the model (not only its identity).

**No eligible reviewer blocks the flow.** When the independent-review rule finds no candidate outside the Builder
provider that is eligible and qualified (not entitled, unverified access, provider unavailable, unqualified, or only
Builder-provider models exist), the route is `WAIT_FOR_PROJECT_TEAM` with `blockedReason: "no_independent_reviewer"`,
`reapprovalRequired: false` (it is not a team change), `approvedModel` and an explicit `remedy`: "no qualified
reviewer outside the Builder provider is eligible: verify access or qualify a reviewer on another provider; the
review-requiring flow is blocked." The same text ends `why`. No exception is invented and nothing is substituted.
A manual-access Reviewer follows the same rule: when the only candidate outside the Builder provider has manual
access (not executable by Kairo), the flow blocks with `no_independent_reviewer` instead of returning
`MANUAL_HANDOFF` to a model that does not qualify.

**An outside reviewer that exists but cannot run now** is a different state. When a qualified candidate outside the
Builder provider (and outside every provider that wrote for the task) exists and is held back only by exhausted
quota or a temporary entitlement limit, the route stays the legacy `WAIT_FOR_PROJECT_TEAM` (same decision, same
`why`) and adds `blockedReason: "independent_reviewer_unavailable_now"`, `reapprovalRequired: false`, a `remedy`
("wait until the quota window or limit resets, or qualify a reviewer on another provider; ..."), `retryAfterMs`
when a temporary limit reported one and `retryAt` (absolute ISO time of the earliest known quota reset) when a reset
is known. A reviewer that is absent keeps `no_independent_reviewer`.

**Two roles per model inside one task (hard limit).** The limit of two roles per model is checked when the team is
formed and again whenever a task routes or records a launch. A route with `--task-id` reads the roles that task
already holds from its own launch ledger rows (`src/global/team/model-cap-occupancy.js`, `readTaskOccupancy`) and never
selects a model that already holds two OTHER roles of that task, on any path: approved seat, tier band, capacity
rotation, availability fallback, quota reroute, admission, phase, independent-review replacement. What counts:

- A role counts once per model, however many times it launched or retried in the task, and role aliases of one
  responsibility (`Backend Builder`, `Frontend Builder`, `Refactorer` ... all read as `Builder`) are one role. The role
  being routed never counts against its own slot.
- The identity is the F7 cap identity (a dated and an undated twin of one model are one model, see `docs/intelligence.md`).
- A launch holds its slot until its execution has an outcome row (`completed`, `failed`, `exhausted`, `stopped`). A launch
  that never reported an outcome stops counting after the timeout that was in force for it plus the 5 s kill grace:
  `kairo team exec` records that timeout on the launch row as `timeoutMs` (the `--timeout` flag, else `KAIRO_EXEC_TIMEOUT_MS`,
  else the 3,600,000 ms default; `0` means none configured). `timeoutMs: 0`, or a timeout longer than the safety ceiling, holds
  the slot for at most 24 hours (`ACTIVE_LAUNCH_CEILING_MS`, an upper bound on any launch that never reports). A row without
  `timeoutMs` (a hook-launched agent, or a row written before the field existed) keeps the default window of 3,605 seconds.
  On-demand specialists therefore count only while active.
- Occupancy is per task (`taskId`, linked tasks only). Another task, or a route with no `--task-id`, sees none, and
  without occupancy the route is byte-identical to the route without this rule.

When the approved model is full for a new role and an eligible model has room, the route uses it and records a
`model_cap` substitution (`cause: "model_cap"`, `reasonCode: "model_cap"`, `decisionClass: "task_dynamic_selection"`,
`scope: {kind: "this_task", persisted: false}`); a rejected full model appears in `rejections` with `reasonCode: "model_cap"`,
and the route carries `modelCap: {limit, skipped}`. When no eligible model has room, or a manual pick would breach the limit,
the route is `WAIT_FOR_PROJECT_TEAM` with `blockedReason: "model_cap_reached"`, `reapprovalRequired: false`,
`modelCap: {limit, holders, blocked}` and the remedy "every eligible model already holds two roles in this task: finish or
release a role (a launch with an outcome frees its slot), or wait; no model may hold a third role." Nothing is
substituted and no exception is invented.

**Concurrency.** The route cannot reserve a slot (two routes of one task can read the same occupancy and both see one free slot).
The reservation is the launch record itself: `appendLaunchRecord` counts the task's active roles on the very ledger text it
appends to, under the existing ledger lock (an atomic `mkdir` lock with stale-lock breaking), so of two simultaneous launches
only one can take the last slot. The other is refused with the error code `model_cap_reached` and writes no row; the caller
re-routes on the fresh occupancy. The remaining window: only launches recorded through `appendLaunchRecord` hold a slot (a
launch that is never recorded holds none), and a launch that never reports an outcome releases its slot only after the
window above.

**Where the cap is hard and where it is not yet.**

- Hard (the launch is refused or re-routed before any provider runs): `kairo team route` and the conversation service with a
  task id (routing); `kairo team exec` with recording (the record guard under the ledger lock); `kairo team exec --no-record`
  with `--role` and a linked task (a read-only check of the same occupancy before the spawn: it refuses a launch the ledger
  already shows to be a third role, but it is not atomic with the router's own record); `kairo team record-launch` (refuses and
  writes no row).
- NOT yet hard: the host hook path. The Claude Code hook records a launch fire-and-forget (`kairo team record-launch`, a
  failure only raises a toast and never stops the Agent launch), and the launch directive for a non-review role stays
  `keep` (row P15) even when the requested model is full: the hook honours only the closed matrix of rows and reason codes it
  mirrors from the core, and none of them means "model cap". A native agent launched unchanged on a full model therefore
  runs; its record is refused by the guard, so it holds no slot (a refused launch is not counted as an occupant), and every
  later route, exec and record still sees only the roles that were recorded.
- Deferred host item (needs a plugin change, not made here): `integrations/claude-code/kairo-router/hooks/launch-protocol.ts`
  must learn a new matrix row and reason code `MODEL_CAP_REACHED` (lines 31-51, mirrored by the core `MATRIX` and its parity
  test) with a `denyWords` entry (line 309) carrying the remedy, and the core directive must then return that row (deny, or
  redirect to an eligible model with room) when the requested model is full for the task; and
  `integrations/claude-code/kairo-router/hooks/register.ts` `recordLaunch` (lines 1064-1081, call sites near 1324, 1327 and
  1415) must treat a `record-launch` exit 1 with `model_cap_reached` as a denial of the Agent launch instead of a silent toast.

What is counted, precisely: only launches of a linked task (`taskIdStatus: "linked"`) with a known team role count as an
occupant. A launch with no task id, an unlinked or unknown task id, or no role (`role: "task"`) is not counted, so it escapes
the cap (it is still refused when it names a model that is already full for a linked task it belongs to). Identity is the F7
twin rule only: an alias such as `sonnet` and a full id such as `claude-sonnet-5-5` are not merged, so a launch by alias and a
launch by full id count as two models.

The launch directive of the hook path (`--launch-protocol`) scores the role with the launch's task id (read-only occupancy, no
admission side effect), so its `qualification.candidates` never name a model that already holds two other roles of the task; its
action is not changed (see above). A launch the record refuses through `kairo team exec` or `kairo team record-launch` is a
refused launch, not a persistence failure: `kairo team exec` prints
`Launch refused: <model> already holds 2 roles (...) in this task; the limit is 2 roles per model. <remedy>` on stderr, exits 1
(not 74), writes no ledger row and never runs the provider command; `kairo team record-launch` prints the same message and
exits 1 with no `kairo.persistence-failure/v1` marker.

**Aggregate quota for a linked task.** When current provider windows are available, project routing compares the next role's
estimated cost plus the other active roles' estimates against that provider's 5h and weekly windows. Each other role counts
once per provider, regardless of model or retry. If the windows cannot fund the total, routing may choose a qualified
alternative on another provider; otherwise admission waits. A candidate with active roles cannot pass this check on unknown
or stale windows. These are conservative estimates, not observed per-model usage or atomic quota reservations. They neither
change the approved team nor turn the host's occupancy-only model-cap check into quota admission.

An independent-review replacement whose entitlement is `unverified` (no probe or a stale one) is not launchable: it follows
the same 'must pass every gate' rule as every other replacement, so a route that returned such a replacement before this
contract now ends in `WAIT_FOR_PROJECT_TEAM` with `blockedReason: "no_independent_reviewer"`. That is a launchability change,
not a team change; re-probe with `kairo team verify-access --refresh` or qualify a reviewer on another provider.

If building the substitution record throws, the route is unchanged, `substitution` and `decisionClass` are absent
and `substitutionUnavailable: {code: "substitution_record_failed"}` is set (like `eligibilityUnavailable`).

The effective launch view reads a route's `substitution` when the launcher records it (`routeSubstitution` on a trace
payload, rebuilt from explicit fields and kept on the row): the launch record then reports
`requested.reassignment` with `provenance: "route_declared"`, `from` the approved model and `reasonCode` the cause,
only when the launch ran the model the route selected. The persisted record is validated: `reasonCode` and
`enablingPolicy.id` are fixed vocabularies (`unrecognized` otherwise), `provider` must be a plain provider id,
`modelId` a plain model id (letters, digits, `._:/-`, at most 128 characters) free of credential-like text, free text
and evidence are never kept, and a record whose approved and selected models are the same is dropped whole.
Today the one core caller that passes the record is the conversation service (`executePlan`, a launch routed by
`team route` logic): it passes `route.substitution` as `routeSubstitution`. `team exec` takes its provider and model
from the caller and builds no route record of its own, and the host plugin's hook does not pass `routeSubstitution`
(that wiring belongs to the plugin, outside the core); until it does, hook-recorded launches carry no
`route_declared` reassignment.

This applies to a checkout that contains it; installed `kairo` copies do not carry it until it is merged and
installed. The global Builder-on-Claude veto and the Default Team are unchanged. Roles without an approved seat
keep the previous route.

**Eligibility views.** A routed result, and a reapproval block, carry an additive `eligibility`
object (`schema: "kairo.eligibility/v1"`) for the model the route names (the approved model on a
block) with three independent answers: `capabilityEligible {state: eligible|ineligible|unknown,
reasons[], evidence[]}` (role-class gate plus the evidence coverage the approved seat recorded; a
required signal nobody measured for the model makes it `unknown`, never `eligible` by omission),
`aptitudeQualified {state: QUALIFIED|NOT_QUALIFIED|PENDING|none, evidenceRef, reason}` (read only from
the evidence record recorded on the seat; the persistent aptitude store is not read, and `none` is
not a failure) and `executionEligible {eligible, status, complete, reasons[], gates, unevaluated[]}` with the gates
`access`, `identity`, `containment`, `providerContract`, `band`, `quota`, `billing` and `generation`
(`billing` and `generation` were added by Official Team Readiness T10, additive to the schema;
`identity` and `containment` are confirmed per launch, so the route reports them as `ok: null` /
unevaluated, never as passed; the route folds billing into its `access` gate and does not evaluate
`generation` separately, so it reports both unevaluated). `eligible` is three-valued: `false` (`status: "ineligible"`) when an evaluated gate
fails, `null` (`status: "incomplete"`) when no evaluated gate fails but some gate is unevaluated, and
`true` (`status: "eligible"`) only when every gate was evaluated and passed; `complete` says whether
every gate was evaluated. A route always evaluates four of the eight gates, so it reports `null` (never
a bare pass) unless it fails. If building the view throws, the route is unchanged, `eligibility` is
absent and `eligibilityUnavailable: {code: "eligibility_view_failed"}` is set. Reason codes:
`outside_band`, `capability_ineligible`, `capability_unknown`, `no_aptitude_evidence`,
`provider_unity_veto`, `not_entitled`, `entitlement_unverified`, `entitlement_temporary`,
`quota_exhausted`. No existing field
changes. An unknown capability can justify an evaluation; it does not grant productive eligibility.

Normal route reads reuse persisted quota for up to 30 minutes, including across
fresh CLI processes, without spawning provider usage probes. Explicit refresh
still probes; this does not change the separate pacing-hook refresh policy.

Account-level observations are estimates, not isolated task metering; unrecorded
usage can still affect them. Recorded exhaustion overrides capacity until its
reset, including when no usage history is available.

Missing inputs, inputs older than 30 minutes, or a changed approval return
`decision: "STALE"`, the approved model, and a reminder to run
`kairo team route --refresh`; exit status is 0 so launch hooks can fall back.
An unknown role or missing approved team exits non-zero (JSON error with
`--json`).

`--refresh` explicitly rebuilds the inputs through the existing snapshot path,
including its provider probes and run recovery, and publishes them atomically.
It does not require `--role`. Refresh is not a read-only operation.

MCP tool `kairo_team_route` takes `role` and optional `cwd`, returning the same
JSON as the CLI. It is read-only; refresh is deliberately CLI-only.

### Route by agent name

```bash
kairo team route --agent team-builder --cwd /path/to/project --json
```

`--agent NAME` resolves a case-sensitive agent name through the project role
catalog, then returns the normal route plus `targetAgent` and `targetModel`.
`targetAgent` is the first agent registered for that role with an `adapterId`
matching the routed provider, or `null` when no variant exists. `targetModel` is
the routed model ID. Plain agent names remain lookup aliases, without implying
any provider. Unknown agents exit non-zero with `code: "unknown_agent"`.
If supplied together, `--role` must match the agent's role. This lookup is
read-only and preserves the existing STALE behavior.

### Launch-time routing rules

The kairo-router plugin applies these when it launches a subagent:

- An explicit `model` on the Agent call (for a Claude agent) is kept while the
  route's qualified pool shows that model as qualified and eligible. Otherwise
  the route overrides it and the toast says why.
- The distribution never picks a provider whose capacity is unknown and whose
  model has no passed own aptitude probe or measured success for the role; such
  a candidate is only a last resort, and the route reason says so.
- When the launched agent fails with a provider error that is not a task
  failure (unknown or server error, connection error, usage limit), the plugin
  records the attempt as `failed` (or `exhausted`) with the error and retries
  once on the next qualified candidate, a different provider first. The retry is
  its own ledgered launch. A task failure is never retried, and there is at
  most one failover per launch.

### Record a subagent launch

```bash
kairo team record-launch --agent team-builder --adapter claude --model sonnet --cwd /path/to/project
```

Records one completed unit of work at launch time. All three identity flags are
required; `--cwd` defaults to the current directory. The agent resolves through
the same project role catalog as `team route --agent`. Success exits 0; unknown
agents exit non-zero with a clear message and write nothing.

Records contain `at` (ISO time), `role`, `agent`, `adapterId`, `modelId`, and
`source: "launch"`. In the ledger, `modelId` means the model that was requested **after**
quota and availability policy (for a Claude host launch, the alias the host received).
It is not the selector's recommendation and not the model that ran. The recommendation
lives in the routing trace (`selectedModel`, see "Effective launch record" below), and
the ledger can carry it separately as the optional `recommendedModelId`.

Optional effective-launch declarations (additive; a value outside the fixed vocabulary is
dropped, and a launch without them keeps its exact old row shape):
`--selection-mode kairo_selector|host_bootstrap_alias|explicit` adds `selectionMode`,
`--recommended-model ID` adds `recommendedModelId` (at most 120 characters) and
`--reassignment-code pacing_downgrade|provider_handover_exhausted|provider_handover_error|explicit_model_overrode`
adds `reassignmentCode`. They are declarations by the launcher, never proof; only
`record-launch` takes them, and an outcome row never carries them.

Model identity is opt-in and additive. A launch keeps four identities apart (L2 T6b): the
default (`defaultModelId`: the model the agent file names, read by the core when
`--track-identity` is given, project agents before user agents; absent when the file names no
model, says `inherit` or cannot be parsed; the file model is a record, never the selection), the
selected one (`modelId`, `requestedModelId`), the dispatched one (`dispatchedModelAlias`) and the
reported one (`observedModelId`, only from an outcome that observed it; a launch row never carries it
and nothing copies it from another identity). `--track-identity` adds `requestedModelId`
and `identityStatus`; `--dispatched-alias ALIAS` adds `dispatchedModelAlias`, the
alias the host's Agent tool received (`sonnet`, `opus`, `haiku`, `fable`). An alias
never proves a version, so a launch row is always `identityStatus: "unverified"`
(`matched`, `mismatch` and `unverified` are the only values). Rows written without
these flags, including every row written before they existed, are unchanged and
read as legacy rows. `record-launch` rejects `--observed-model` (a launch has not run
yet): non-zero exit, a clear error, and no row written; only `record-outcome` takes it. Per-model role telemetry reads identity for one case only (a
proven mismatch); selection, distribution, deficit and running pairing keep reading
`modelId`. The per-project JSONL file lives beside routing inputs at
`~/.harness/sessions/<project-key>/launch-ledger.jsonl` (under `HARNESS_HOME`
when set). Appends use one append-mode write per JSON line. Recording prunes
entries older than eight days under an exclusive writer lock. A busy lock
times out rather than overwriting another writer; a
`launch-ledger.jsonl.lock` directory older than 30 seconds can only belong to a
crashed writer, so it is removed and the append retried.

Launch grants and their quota reservations live in ONE account-scope instance of the
same ledger module, `~/.harness/sessions/_account/authority-ledger.jsonl`, because a
reservation belongs to the provider account and not to a project. It reuses the same
lock and fsync append through `withLedgerTransaction`, and each grant row carries its
reservation, so issuing a grant and reserving its budget is one atomic row. Rows are
sealed with an HMAC key at `~/.harness/authority.key` (mode 0600), which blocks forged
or edited rows but not hostile code running as the same user. A lost key or an
unverifiable row stops every mutation (`key_lost`, `ledger_unauthenticated`) until
`recoverAuthority` archives the old files and freezes issuing for the longest run plus
a grant lifetime.

#### Launch authority on the launch path

The authority governs a launch the launch gate admitted (a negotiated directive that
proceeds) only when the project's effective admission activation also lists the
protocol `kairo.launch-authority/v1`. No command writes that entry yet (`kairo team
admission enable` lists only the launch directive protocol), so the authority is
connected but not activated in real operation; every launch then runs exactly as
before and its exec outcome records `authority: {state: "not_required", reason}` with
`reason` one of `authority_not_activated`, `not_governed` (legacy launch) or
`degraded_continuity` (never produced since S12; the name stays accepted only so an older persisted outcome still reads). With it active:

- `kairo team exec` (the governed external adapter, also behind the Claude Code
  `kairo-PROVIDER` bridges) issues and consumes ONE grant at the launch boundary, after
  every other refusal (billing, effort, seat, session, per-task model cap) and before
  the launch row and the spawn. The grant binds role (`task` for a launch without a
  role), agent, provider, model, effort, task id (`unlinked` when none), scope
  `launch`, permissions (the `--sandbox` value or `provider-default`), workspace and
  the admitted directive id. Immediately before the spawn the grant must still be
  consumed. When the child exits the grant is settled with the real outcome
  (`completed`, `failed` for an error, timeout or cancellation, `exhausted`); a capacity
  switch settles the first attempt as failed and the replacement gets its own grant.
  The exec outcome records `authority: {state: "granted", grantId}`. `--no-record` does
  not skip the grant.
- A refusal by the authority prints `Launch refused (launch authority: CODE): ...
  Nothing was launched.` and exits 1 with no launch row and no grant row: an issue
  refusal (for example `quota_unknown`, `admit_rejected`, `unknown_amount_open`) writes
  nothing, and a consume refusal revokes the grant it just issued.
- Crash recovery: before issuing, a launch reconciles expired grants and consumed
  grants past their run allowance. A consumed grant with no launch row carrying its
  execution id in its project ledger is released (`no-launch`); one whose launch row
  exists keeps its reservation until it is settled or its windows reset.
- Native Claude Code Agent launches carry a grant through the `kairo-router` hook. The
  hook passes the launch's execution id to `kairo team check-agent --execution-id ID`;
  with the authority active the verdict is `{"allowed":true,"authority":{"state":
  "required","executionId":ID}}` (nothing is issued yet). Once the route fixed the agent,
  provider and model that will run, and after every other deny check, the hook runs
  `kairo team grant-agent`, which issues and consumes the grant under that execution id
  (permissions `claude-code-native`), and `kairo team settle-agent` settles it when the
  launch stops: the foreground result, or `SubagentStop` for a background launch. A
  handover replacement takes its own grant. A launch without a role, without a known
  model, or whose pair the core does not admit as is, is refused; an execution id that
  already carries a grant is refused before anything is written, so a grant is consumed
  exactly once. A `kairo-PROVIDER` bridge needs no native grant (its `kairo team exec`
  takes its own), the unrouted gentle-ai pass-through is denied, and a `grant-agent`
  that does not answer usably denies the launch. A `check-agent` call without
  `--execution-id` still answers `code: launch_authority_unavailable` for a native launch.
- Other native agent launches cannot carry a grant to its settlement, so they are
  refused with the reason: the Codex guard hook and `kairo team guard` decline Codex
  `spawn_agent` (the Codex launch hook and per-launch model are unverified, so the
  requested model is not knowable at launch; a spawn without a role is declined too)
  and OpenCode `task`, and name `kairo team exec`.
- The Codex guard hook and the OpenCode guard plugin start `kairo team guard` through the same resolution
  (`resolveKairoCli`, one runtime authority): with a valid managed runtime the bound node and CLI of
  `runtime.json` decide, with no managed evidence at all (legacy) the CLI of the package that holds the hook
  decides, and a lost, unavailable, corrupt or incompatible managed runtime denies the call with no core started.
  The decision itself is the core's, the same for every transport: `kairo-codex` gets the delivery denials
  (`git push`, `gh pr create|edit|merge|ready|comment`, `gh release create`) that `kairo-claude` gets.
- The run-manager path (`startRun`: `kairo run`, the service, probes) issues and
  consumes the run's grant after admission and before the run record and the spawn,
  under the run id as its execution id (`run_a_b` as `run-a-b`), and settles it when the
  run completes or fails. A detached run, and a run whose process crashed, is settled
  by the next run recovery (`recoverRuns`) once its record is terminal; the run record
  counts as the launch row, so a late reconcile never releases a run that may still be
  running. Admission itself (`admitRunLaunch`) issues and reserves nothing.
- Route queries, `--launch-protocol` decision previews, recommendations and `kairo team
  preflight` never issue, consume or reserve anything.

Both cached routing and service routing combine these launches with run-store
work for the selected role, without deduplication. Routing applies its existing
distribution window and never prunes or writes the launch ledger.

### Verify a delegated task

After checking a delegated task, record the orchestrator's verdict:

```bash
kairo team verdict --pending
kairo team verdict --agent team-builder-codex --result pass
kairo team verdict --agent team-builder-codex --result fail --retry
kairo team verdict --pending --json --cwd /path/to/project
```

`--agent NAME --result pass|fail` closes the latest recorded outcome for that
agent that has no result in this project. `--retry` marks a repeated attempt.
A second verdict closes the next older unresolved outcome; it never replaces
an existing verdict. Unknown agents, invalid results, and agents without a
pending outcome exit non-zero without changing the ledger. `--json` returns
the appended verdict, or an error object with `decision: "ERROR"` and `message`.

Identity-tracked outcomes (see `team record-outcome`) are credited by what ran:
`matched` credits the requested model as before, `mismatch` credits
`observedModelId` and never the requested version (none when nothing was
observed), and `unverified` keeps the requested model credit exactly like a legacy
row, so it can credit a version that was not proven. Credit moves only on proof.
The verdict message and `--pending` table name the identity, for example
`requested claude-haiku-4-5-20251001, observed claude-haiku-5-5` or
`claude-haiku-4-5-20251001, identity unverified`; the table gains an `Identity`
column only when a pending row carries identity.

`--pending` is read-only and lists unresolved outcomes with agent, model, and
finished time (`at`). With `--json`, it returns an array of outcome records,
including `agent`, `modelId`, and `at`; an empty list is `[]`. Do not combine
`--pending` with `--agent`, `--result`, `--retry`, or `--execution-id`. Both forms accept `--cwd PATH`.

`kairo team exec` records the Codex thread id (`thread.started.thread_id`) and
the Codex CLI version on the `exec` column of the outcome row as `exec.sessionRef`
(`threadId`, `threadIdState` `captured|conflict|invalid`, `providerCliVersion`,
`providerCliVersionSource` `probe`). It is captured from the child's output for
every Codex execution, also when the run ends in a timeout, a signal or a
nonzero exit, and is absent when the child printed no `thread.started`. A
non-UUID id is recorded as `invalid` without its raw value, and two differing ids
as `conflict`. The link is traceability only: it never confirms the model that
served the call, and the CLI version is the Codex version from `codex --version`,
not the Kairo version. It is private: `team verdict --pending` and every default
reader and output omit it. Only `kairo team verdict --pending --show-session`
shows it (a `Session` column, or `exec.sessionRef` with `--json`).
`team exec` never prints the thread id: for a Codex child, lines carrying it (`thread.started`, or a `thread_id` key) are dropped from the raw stdout fallback and from relayed stderr.

`--execution-id ID` (optional) selects the pending outcome whose own row carries
that execution id, instead of the latest pending outcome of the agent. An unknown
id, or one with no pending outcome for that agent, is an error and writes
nothing. The verdict row then also stores `executionId`, `taskId` and an
`admission` block (`state`, `decision`, `reason`, `excludedProviders`)
recomputed at verdict time by the same predicate `team route` uses. A verdict is
never refused and `result` never changes. Attribution keys are untouched. A
verdict without `--execution-id` behaves as before and earns no task credit: an
agent name alone is never a correlation key.

Verdicts append references to existing outcomes without rewriting their lines.
Telemetry applies each verdict once to its original outcome, not as a second
task. Existing `record-outcome` calls, including inline `--result`, still work.
The Claude Code kairo-router checks pending verdicts on each submitted prompt
and adds one short reminder only when results await verification. Missing Kairo,
timeouts, or failed lookups add no context and never block the prompt.

### Record a subagent outcome

```bash
kairo team record-outcome --agent team-builder-codex --adapter codex --model gpt-6.1-sol --status exhausted --reason "Usage limit reached" --cwd /path/to/project
```

`--agent`, `--adapter`, `--model`, and `--status` are required. Status is
`completed`, `failed`, or `exhausted`; `--reason TEXT`, `--cwd PATH`,
`--result pass|fail`, and `--retry` are optional. The agent must exist in the project role catalog. Invalid input exits
non-zero without appending an outcome.

`--track-identity`, `--dispatched-alias ALIAS` and `--observed-model ID[,ID]` record
model identity (see `team record-launch`). `--observed-model` takes the models
seen running, comma separated; the identity core compares them with `--model`:
`matched` when all agree (a plain alias such as `haiku` matches any model of its
family), `mismatch` when any differs (`observedModelId` is the most frequent one that
differs from `--model`, so credit and label name a model proven to have run other
than the requested one; the divergence is a provider, family or version change), and `unverified` when
nothing was observed or the request names no concrete model (`agent-own`). The
row keeps `modelId` (requested) and `observedModelId` apart. Without these
options the row is the legacy row.

Use `--result pass` only when task checks are green and its review is accepted;
otherwise record `--result fail`. Completion alone is not a quality verdict.
Add `--retry` when this launch repeats an earlier failed attempt of the same task.
Record the earlier failure separately against the model that failed; the retry
flag never creates an extra failure for either model. Existing calls without
these flags retain their behavior.

Role-attributed outcomes with explicit results measure quality independently of
cost or token usage. After at least five results for a model and role, passes
divided by results replaces its public role fit score (including a binary owned
aptitude pass). Rates below the role quality floor exclude that model from the
role; selection reasons identify the measured rate and sample size. Unattributed
outcomes are ignored for quality.

Outcomes append to the same launch ledger without counting another launch.
An `exhausted` outcome marks the entire provider unavailable until its next
known five-hour reset, using local usage samples or cached capacity. If no reset
is known, the marker lasts 30 minutes. Routing and admission ignore expired
markers without deleting them; a route lookup remains read-only. A normal
outcome does not clear an active exhaustion marker.

Host integrations can call the read-only detector without importing repository
source: `kairo team detect-exhaustion --text TEXT [--adapter ID] [--exit-code N]`.
It prints JSON `{ "provider": "...", "reason": "..." }` for recognized quota
failures, or `null` otherwise. It never records an outcome itself.


### Team route table

```bash
kairo team routes --cwd /path/to/project --json
```

`team routes` routes every role of the approved project team in one call, using
the same logic as `team route --role` (cached routing inputs, task admission,
disabled providers). It reads strategy and cache once and is strictly read-only:
no refresh, no launch records, and re-form notices are not marked announced.
`--json` prints `{"status","rows","fingerprint","orchestrator"}`; each row is
`{"role","provider","modelId","displayName","decision","waitUntil","why","cell","seatKind"}`.
`cell` is `{ "id", "name" }` from the role registry or the approved project
proposal, or `null` for unclassified roles. `seatKind` is `lead`, `worker`, or `authority`; authority has a null cell and its own Frontier Authority group outside cells.
`orchestrator` is `{ "role": "Master Orchestrator", "model": "session model", "permission": "read-only" }`;
it describes the user's session, never a Kairo-selected model. JSON row order
and all existing fields remain unchanged.
`status` is the strategy status (`active`) or `none` when no team is approved
(rows are then empty). `waitUntil` is an ISO timestamp or `null`. `fingerprint`
changes only when a row's role, provider, model, decision or `waitUntil`
changes, never for `why` text. Missing or stale inputs yield `STALE` rows, as
`team route` does. Without `--json` it prints a tree: Master Orchestrator first, then each cell
with its lead before its indented workers, showing role, model, provider and
current state. Unclassified rows appear under `Other` at the end. The Claude
pane and per-prompt context use the same hierarchy. This is
separate from `kairo team plan`, which shows quota phases.

## Run a task on a routed model

```bash
printf '%s\n' 'Implement the task described here.' | kairo team exec --provider codex --model MODEL --role odd-worker
```

`kairo team exec [--provider P --model M] [--task-sha256 HEX] [--effort LEVEL] [--cwd PATH] [--role R] [--no-record] [--verify-provider] [--task-id ID] [--sandbox read-only|workspace-write] [--no-git-check] [--output-file PATH] [--search]` reads the
whole task from stdin. Kairo calls the provider execution adapter's `buildLaunch`
with that model, then starts a child with an argv array, never a shell. Backticks,
dollar signs and angle brackets in the task are passed unchanged. Stdout and
stderr stream unchanged; Kairo exits with the child's exit code. No retry or
model substitution occurs. A signal exit uses `128 + signal number`.

With a known active host (the runtime marker or `KAIRO_HOST`), a provider the route
refuses for that host is refused here too, on the provider about to be spawned and
before any ledger row or spawn: `Launch refused (host_provider_unavailable): REASON
Nothing was launched.` (from Codex CLI, for example, OpenCode Go, Cursor and Gemini).
An unknown host keeps host-neutral launching. A governed launch carries a launch grant
when the launch authority is active; see "Launch authority on the launch path". The
exec outcome and the exec trace row record the launch facts: `host`, `transport`, the
`authorizedModel`, `dispatchedModel` and client-reported `reportedModels`, and
`authority`, each only when known and valid.

Codex adapter options (first cut). Each one is explicit, accepted once, built into the Codex argv only by
the adapter from validated fields, and refused with exit code 1 before any spawn, ledger row or trace when
invalid. None is ever ignored, downgraded or carried to another provider. They prepare the adapter only:
they add no launch grant, admission or routing rule, and a role launch still needs its routed seat.

- `--sandbox read-only|workspace-write` (codex only, closed set). `read-only` launches Codex through the
  adapter's read-only path (`--sandbox read-only --ignore-user-config`, never `--approve-for-me`), also for a
  roleless or writable role launch. `workspace-write` and an absent `--sandbox` keep the existing launch
  (`--approve-for-me`, which selects the workspace-write sandbox, plus `--ignore-user-config` for a role
  launch; Reviewer and Security Reviewer stay read-only); making a sandbox mandatory per role belongs to a
  later grant gate.
- `--cwd PATH` must exist and be a directory. Its real path (symlinks resolved) is used for the Git-root
  resolution, the spawn, the ledger and the trace. A missing path, a file or a dangling link refuses.
- `--no-git-check` lets a directory outside any Git repository run, using its real path as the project
  root. It relaxes only that requirement; inside a repository nothing changes. The launch ledger, routing
  trace and session directory are keyed by that path (`<harness home>/sessions/<key>/`), so running in a
  non-project folder creates a session entry for it.
- `--output-file PATH` (codex only) passes Codex's native `-o PATH`. The path must be absolute, without a
  NUL byte or a `..` segment; its parent must be an existing directory whose real path lies inside a system
  temporary root; an existing target must be a regular file owned by you and not a symbolic link. Kairo
  never creates the file, so the mode is whatever Codex uses when it writes it.
- `--search` (codex only, off by default) passes the top-level Codex `--search` flag before `exec`. It
  cannot be combined with `--verify-provider`.
- `TMPDIR`, `TMP` and `TEMP` (codex only): when set, each must be an absolute path to an existing directory
  owned by you whose real path is inside the real `os.tmpdir()`, `/tmp`, `/private/tmp`, `/var/folders` or
  `/private/var/folders` (a root-owned sticky `/tmp` itself is accepted), and must not be the home
  directory, the work directory or inside it. An unset variable is fine; a valid one passes unchanged. The
  Codex adapter checks the same rule for every caller of its launch.
- A task text that starts with a dash is placed after `--`, so it can never become a flag; other tasks keep
  the existing argv. A capacity switch or a launch directive redirect to a different provider is refused
  while one of the codex-only options above is set (another Codex model keeps them all); the original
  failure stands.

Claude governed role launches add `--safe-mode` to `--model M -p --output-format stream-json --verbose`
(after `--model M`, before `-p`). It disables customizations including CLAUDE.md, skills, installed plugins,
hooks, MCP servers, custom commands and agents, output styles and workflows. Admin-managed policy settings
and managed-plugin hooks still apply; authentication, model selection, built-in tools and plugins, and
permissions continue normally. HOME and CLAUDE_CONFIG_DIR are unchanged; `--bare` is not used. Roleless
launch argv, the read-only `--restricted` path and the strict-write path are unchanged. The core billing
gate still runs before spawn, independently of child hooks. Claude 2.1.332 local help documents these
flags, but their combined operation with print/stream-json and transcript persistence under safe mode
still need an authorized real check; no such model call was made for this change.

Codex governed role launches add `--ignore-user-config`. Writable role launches
keep `codex exec --json --approve-for-me` and get a per-invocation untrusted project
override because the user trust decision is not loaded. Reviewer and Security Reviewer
instead use `codex exec --json --sandbox read-only --ignore-user-config` without
`--approve-for-me`. Neither path uses `--ephemeral` or `--ignore-rules`: session
rollouts remain enabled for the exact consumption join, and user exec rules are not disabled.
Roleless argv is unchanged. Kairo checks model executability and billing before spawn,
independently of child hooks. Reviewer role matching is case-insensitive. With
`--verify-provider`, the evidence allowlist accepts these governed argv shapes.
The config check reports `check-unavailable` because the app-server cannot inspect
the isolated config. Launch and rollout linking are unaffected.

Role launches need a route: without a negotiated launch protocol (no effective admission contract), a launch
with `--role R` (or a `kairo-role:` line in the task) runs only when `kairo team route --role R` answers `ROUTED`
and `--provider P --model M` is that routed target or the role's approved seat. Otherwise it exits `1` before
any ledger write or spawn with `Launch refused (role "R" has no ROUTED route: <code>): ...` (for example
`no_approved_team`, `unknown_role`, or a non-`ROUTED` decision such as `STALE`) or `Launch refused (role "R" is
routed to P1/M1, approved seat P2/M2, not P/M): ...`, and names `kairo team route --role "R"` as the remedy. A
capacity switch is not checked again: its model comes from a `ROUTED` answer. A launch without a role is
unchanged. With an effective contract the launch directive decides instead (see Launch governance for unrouted agents).

Subscription-only credentials: pay-per-token and billing-route variables (for example
`OPENAI_API_KEY`, `CODEX_API_KEY`, `ANTHROPIC_API_KEY`, base URLs, Bedrock and Vertex switches)
are removed from the child environment, so a paid fallback is impossible. Before the ledger
write and the spawn, `team exec` checks the Codex session without blocking a valid login that
lives in the OS keychain: an `auth.json` in API-key mode or without subscription tokens refuses
(`codex_auth_api_key_mode`, `codex_subscription_session_missing`); an `auth.json` with
subscription tokens passes; with no `auth.json` Kairo asks the provider itself (`codex login status`,
scrubbed environment, 5 second limit, killed on timeout). `Logged in using ChatGPT` passes;
`Logged in using an API key` or an explicit `Not logged in` refuses with the same two codes and
a secret-free message, leaving no ledger row; a missing binary, a failure, a timeout or
unrecognized text is unknown and the launch proceeds with the session recorded as `unverified`
in the outcome facts. Claude is not pre-checked at launch (`claude auth status` would add a
provider process to every launch and the adapter preflight does not receive the child
environment); the Claude child simply runs with its billing variables removed.

Timeout and cancellation: the child runs in its own process group with a wall-clock
limit of **one hour by default** (a routed coding task can legitimately run for
tens of minutes; an unbounded run keeps a hung CLI and its ledger row forever).
`--timeout SECONDS` or `KAIRO_EXEC_TIMEOUT_MS` (milliseconds, `0` disables) changes
it; the flag wins over the variable, and an invalid value refuses the launch with
nothing started. On timeout, or on SIGINT, SIGTERM or SIGHUP sent to `kairo team exec`,
Kairo sends SIGTERM to the whole group, escalates to SIGKILL after a grace period
(`KAIRO_EXEC_KILL_GRACE_MS`, default 5000), sweeps the group once more so no
descendant is orphaned, then records the outcome. A timeout or cancellation is
final and never switches provider. Exit codes decided by Kairo: `124` timeout,
`130` SIGINT, `143` SIGTERM, `129` SIGHUP, `74` persistence failure after a zero
exit; a provider failure keeps the child's own exit code, and a spawn failure is `1`.

Outcome record: each outcome row keeps its legacy `status` (`completed`, `failed`,
`exhausted`) and adds an `exec` object with the explicit state (`completed`, `failed`,
`timed_out`, `cancelled`), a reason code (`timeout`, `cancelled`, `provider_error`,
`launch_error`), provider, requested model, the confirmed model (always an explicit
`null` unless the provider output proves it; never guessed), exit code, signal, whether
SIGKILL was needed and the duration. A run is `completed` only when the process exited
0 and the row is durably written (fsync). If the write fails (after one retry), Kairo
prints a `kairo.persistence-failure/v1` line on stderr, keeps the intended row as
`launch-ledger.recovery/<execution id>.<state>.json` next to the ledger (no stdout,
environment or tokens) and exits `74` instead of `0`; a failed provider run keeps its own
exit code. A torn ledger line is ignored and never reads as an outcome.

`kairo team verdict --pending` lists, after the legacy columns, the State
(`completed`, `failed`, `timed_out`, `cancelled` or `unknown` for a record whose state
cannot be determined), the Reason and the Execution id of each outcome awaiting a
verdict; `--json` adds `state`, `executionId` and `verdict: "pending"`. Pending is never
success, nothing is expired or deleted, and records written before these fields
existed list unchanged with `unknown` only when their status is unreadable.

Optional `--effort LEVEL` passes the selected effort unchanged: Codex receives
`-c model_reasoning_effort="LEVEL"`, Claude receives `--effort LEVEL`, and
OpenCode receives `provider/model#LEVEL` (its model variant syntax). An existing
OpenCode `#variant` plus `--effort` is rejected rather than overwritten. Other
providers reject explicit effort until their launch contract supports it. For Codex
and Claude the effort (explicit, or set by a routing redirect) must be one the model
lists: the stored Codex `model/list` row (`supportedReasoningEfforts`) or the Anthropic
published pages stored by `team catalog --refresh`; a model no source declares a list
for falls back to the static list `low`, `medium`, `high`. Any other effort is refused
before anything is spawned, exit `1`, with
`Launch refused (effort_unsupported): <effort> is not a supported effort of <model> (supported: <levels>; source: model|provider_fallback). Nothing was launched.`
Omitting the flag preserves the previous provider argv; Kairo does not invent an effort.
When effort is explicit or supplied by a redirect, new launch rows retain it as optional `effort` metadata. An omitted effort stays absent; no provider default is inferred and old rows are not migrated.
The `effort` field is the requested effort: the `--effort` value passed by whoever launched (or the effort a routing redirect or capacity handover set in its place). It is not the observed effort the provider ran at; Kairo does not read that back. A row has no `effort` field when nobody passed the flag and no redirect supplied one. Nothing reads the field from the ledger: routing, review credit and `team consumption collect` ignore it.
The cached route currently exposes no effort field (T4/S16 remains pending).

Optional `--verify-provider` (Codex only; any other provider exits non-zero with
`Explicit --verify-provider is only supported for codex.`) records provider
evidence for that execution in `routing-trace.jsonl` as an optional
`providerEvidence` field. Without the flag, argv, environment, stdout, stderr,
exit code, ledger rows and trace rows are unchanged. With it, Kairo launches the
resolved absolute `codex` path on an exact environment allowlist (`PATH`, `HOME`,
`USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TMPDIR`, `TERM`, plus
`CODEX_HOME`); no proxy, certificate, base-URL, originator override, exec-server
or API-key variable is passed. Before the launch, one deterministic preflight per
call checks the pinned version (`codex-cli 0.166.0`), the code signature
(one `/usr/bin/codesign --verify --strict -R="anchor apple generic and certificate leaf[subject.OU] = \"2DC432GLL2\""` on the exact resolved path that is launched: a non-zero result is `untrusted`, an unavailable or timed-out tool is `none-detected`), system proxies, the
launch argv (a `--` separator is inserted before the task on verified launches only, so stdin text cannot parse as an option; the real parser acceptance of `--` is unproven until an authorized real run), other Codex processes (one `ps -axww -o pid= -o comm=` read, run before Kairo's own short-lived `app-server` is spawned so that one is never counted; no argument text is read or interpreted, and the check rests on process identification only). A row is a foreign Codex process when its `comm` basename is exactly `codex` or `(codex)` and its pid is not Kairo's own pid, which is excluded. A foreign Codex process, whatever its arguments (an `exec`, an `app-server`, an interactive session or the desktop app), is `none-detected` with the reason `other-codex-process`, never `untrusted`. Names such as `codex-helper` or `codex.md` and other executables have no effect. `ps` failing, timing out or listing zero rows is `check-unavailable` or `check-timeout` (`none-detected`) and is never read as the absence of processes. For accepted argv that loads the user config, Kairo reads the effective configuration from one short-lived
`app-server` (10 second bound, always killed): provider, base URL, profile,
`model_providers`, layers and requirements. After the child exits, the evidence is
linked only through the single `thread.started` thread id in the child stdout to
exactly one regular rollout file under `CODEX_HOME/sessions` (never a symlink or FIFO, at most 64 MiB, one overall 5 second read deadline), to the execution id. The rollout itself must parse completely, hold exactly one `session_meta` matching the run, and one `turn_context` whose `turn_id` equals that of its single `task_complete` event; more than one `thread.started` event is `untrusted`. A rollout
found by date or proximity is never credited; exit code 0 and `turn.completed` are
also required. `--verify-provider` currently records provenance only. Provider credit is disabled: the status `controlled` is not produced and `providerVerified` is always `false`. A run where every check passes is `none-detected` with the reason `provider-credit-disabled`, and `rolloutLinked: true` records that the exact `thread_id` to rollout link succeeded with no rollout reasons (`false` otherwise). States: `none-detected` (incomplete evidence without a
demonstrated contradiction, or credit disabled; never promoted) and `untrusted` (disallowed,
inconsistent or untrusted configuration; wins over `none-detected`). Reasons use a
fixed vocabulary; the row stores no prompt, environment value or path.
`servedModelId` is always `null` and `modelVerified` is always `false`: the
exact served model is not proven. The evidence is observability only: it changes
no selection, admission, quota distribution or verdict, nothing reads it back, a
failed preflight still launches (except that Kairo exits non-zero with one stderr line, spawning nothing and writing no launch record, when the trusted environment cannot be built or the `codex` executable cannot be resolved), and an evidence error never changes the exit
code or stdout. Only a result produced by the in-process classifier can appear as `providerEvidence`: any other value, including a JSON payload sent through `kairo team record-trace`, is dropped from the row. Known limitations: the provenance check protects the Kairo API, while `routing-trace.jsonl` itself is a local unsigned file that anyone with file access can edit, so any future consumer must not treat a row as a certification; an npm wrapper that starts the standalone `codex` as a child process (orphan with a wrapper) is not specially handled; there is a TOCTOU window between `config/read`
and exec;
the version pin means any other Codex version gets `none-detected`; allowlist
tool compatibility is unproven until an authorized real run; an uninterruptible in-flight filesystem call may outlive the 5 second evidence deadline (traversal stops and the rollout handle is closed at once, but Node cannot cancel a call the OS will not interrupt); and the other-process check is conservative by design and may deny credit in legitimate cases. Exclusivity is a limited operational guarantee, not proof that no other process can affect transport. The absence of other observable Codex processes is a conservative admission condition, not a transport attestation. Out of scope: local adversaries able to manipulate the operating system, rename executables to evade detection, or modify processes during inspection. TOCTOU between preflight and execution is accepted. Exclusivity is a temporary verification mechanism: it prevents parallel verified Codex runs, and any other Codex process, including an open interactive session or the desktop app, denies credit while it runs. R3 must evaluate binding each launch to its process and transport without global exclusivity. Open finding: a nonblank `ps` row that cannot be parsed is dropped when other rows parse, which reads as clear. It is not fixed because credit is disabled, and it must be resolved before credit could return.

Supported execution providers are Claude, Codex, Cursor (`cursor-agent`),
OpenCode (including `opencode-go`/`opencode-zen` IDs), Pi and Gemini. Gemini's
team-exec adapter does not add it to the automatic routing pool. Provider IDs
are lowercase. Unknown providers or models not executable for that provider
exit non-zero with a one-line error. Executability uses the fresh project
routing-input cache, automatic access and cached entitlement; it does not probe
credentials or model access. Refresh inputs separately with
`kairo team route --refresh`. The installed CLI must still be available at launch.
A project governed only by the selected official team has no routing-input cache
(refresh needs an approved project team), so a role launch with the official team
selected that fails those checks is decided after its task is resolved: it is
executable only when `--role`'s route answers `ROUTED` from the official team for
that linked task (valid approval, active admission) and `--provider` and `--model`
are that role's official seat. The official composition seats a model only on
fresh access and billing evidence. An unlinked launch, another model, another
role's seat or a launch without `--role` is still refused with the same one-line
error, nothing spawned and no ledger row. A model billing does not admit (an
unknown Claude id included) is never deferred: it is refused at once, before stdin
is read or any route is checked. A deferred refusal keeps the same precedence as
an immediate one: "not executable" comes before an invalid `--timeout` or
`KAIRO_EXEC_TIMEOUT_MS` and before a conflicting `kairo-role` line. With
`--task-id` the deferred check runs before stdin is read; with only a
`Kairo-Task-Id:` marker in the task, stdin is read first, then the check runs,
then the timeout is resolved.

Each invocation records a launch and its completed, failed or exhausted outcome
in the existing project launch ledger. `--role` supplies the role ID; without it,
the ledger uses `task`. Recognized provider-limit output records exhaustion even
when the child exits zero. This command does not perform a handover itself.

### Automatic checkpoint

```bash
kairo checkpoint --trigger commit|delegate|compact [--command TEXT] [--json] [--cwd PATH]
```

Called by the `kairo-router` hooks after a Bash command that mentions `git commit`, before an `Agent` launch and before a compaction. A commit trigger writes only when HEAD is a commit the last checkpoint does not record and is at most 2 minutes old; command text is never trusted for success. Writes the session checkpoint and a best-effort Engram save, at most once per feature per 60 seconds. It never starts or closes a session, prints nothing and always exits 0. No feature document means nothing happens.

With `--json` (commit trigger only) it prints one line, `{trigger, written, clean, taskType, feature, head}`: whether this call wrote a checkpoint, whether the working tree is clean, the task type (`feature` when a feature document exists for the branch, else `small`) and the HEAD it saw.

#### Fresh-session suggestion

```text
kairo checkpoint --decide [--cwd PATH]
```

Reads the commit trigger's JSON plus `contextPercent` on stdin and prints `{suggest, reason, message?}`. Used by the `kairo-router` mod: after a commit checkpoint it reads `$.session.usage()`, asks this command and, when it says suggest, shows one toast such as "Delivery closed and checkpoint saved (context 47%). Start a fresh session: run kairo continue in a new terminal, or /kairo-continue." The suggestion runs inside the unawaited checkpoint loop, so the commit's tool result is never delayed or changed. Nothing closes, clears or compacts on its own.

Kairo suggests only at a stable point, and all of these must hold: a task just closed (the commit trigger wrote a new checkpoint), the working tree is clean, and the context fill reached the threshold for the task type. It shows at most once per HEAD.

| Task type | Rule |
|---|---|
| small (no feature document for the branch) | never suggested |
| feature (a feature document exists) | suggested at a closed delivery when the context fill is at or above `feature.contextPercent` (default 40) |
| investigation | no automatic signal for a changed hypothesis: never suggested; run `kairo continue` or `/kairo-continue` by hand |

Configure it in the project `.harness/kairo.json`:

```json
{ "session": { "freshSessionSuggest": { "enabled": true, "feature": { "contextPercent": 40 } } } }
```

`enabled` is a boolean and `feature.contextPercent` a number above 0 and at most 100. An invalid value falls back to the defaults and prints one warning on stderr.

### Claude Code hooks

These commands back the `kairo-router` hooks; they are plain, read-mostly and
safe to run by hand. The plugin fails open for plans and prompts: a missing
`kairo`, a timeout, a non-zero exit or unreadable output never blocks a plan or
a prompt. Agent launches are the exception: without a usable `check-agent`
verdict a governed Agent launch is denied (see below).

```bash
kairo team check-agent --agent NAME [--model MODEL] [--session-id ID --transcript-path PATH --tool-use-id ID] [--execution-id ID] [--cwd PATH] [--json]
kairo team grant-agent --agent NAME --adapter PROVIDER --model MODEL --execution-id ID [--task-id ID] [--cwd PATH] [--json]
kairo team settle-agent --execution-id ID --status completed|failed|exhausted [--reason TEXT] [--json]
kairo team dispatch [--cwd PATH] [--json] < plan.md
kairo team prompt-context [--cwd PATH] < '{"prompt":"...","cwd":"..."}'
```

`check-agent` answers whether a subagent launch is allowed. Allowed: agents and
role ids of the project role catalog (Kairo, gentle-ai and user roles, including
the agents `kairo team roles init` registers), known provider wrappers generated
by roles sync,
plugin agents written `namespace:name`, and Claude Code's `claude-code-guide`
and `statusline-setup`. Anything else, including the default general-purpose
agent, is denied with a reason that lists the Kairo agents per role, because
generic agents inherit the orchestrator's model and skip routing. `--json`
prints `{"allowed":true}` or `{"allowed":false,"reason":"..."}`; the exit code is
always 0. The plugin denies the launch only
on `allowed: false`. `--execution-id` names the launch about to start; it changes
the answer only while the project's launch authority is active (see "Launch
authority on the launch path"): a native launch is then allowed with
`"authority":{"state":"required","executionId":ID}`. `grant-agent` takes that
launch's grant (`{"allowed":true,"authority":{"state":"granted","grantId":...,
"executionId":ID}}`, `{"allowed":true,"authority":{"state":"not_required","reason":
"provider_bridge"|"authority_not_activated"}}`, or `{"allowed":false,"code":
"launch_authority_refused","reason":"..."}` with nothing issued or reserved), and
`settle-agent` settles it (`{"settled":true}`, also for a repeated settle, which
writes nothing; `{"settled":false,"reason":"no_grant"}` when no grant was consumed
under the id). Both always exit 0. Set the plugin option `enforceAgents` to `false` to turn
enforcement off. gentle-ai review and judge actors are never checked.

`check-agent` also applies the billing policy to the model the launch would
run, resolved with Claude Code's own precedence: `--model` (the Agent call's
explicit model), else the `model:` of the agent definition (project
`.claude/agents` before the user's, by file name or frontmatter `name`), else
`CLAUDE_CODE_SUBAGENT_MODEL`, else the parent conversation model. `inherit` as
the explicit or definition model means the parent model. With
`CLAUDE_CODE_SUBAGENT_MODEL_FORCE` set, the explicit model is ignored by Claude
Code (it is still checked, and a blocked one is still denied) and the
definition model applies only when `CLAUDE_CODE_SUBAGENT_MODEL` is not set.
Each model passes the alias remaps above; a codex-backed definition's
`codex exec -m MODEL` is validated against the Codex account catalog.

The parent conversation model is read from the exact parent message of the
Agent call, never from the settings `model` or `ANTHROPIC_MODEL` (a `/model`
switch changes the session, not those values): `--session-id` (the Claude
session id), `--transcript-path` (its session transcript, which must be a
regular file inside the Claude projects directory, `CLAUDE_CONFIG_DIR` or
`~/.claude`, then `projects`, after resolving links) and `--tool-use-id` (the
Agent call's tool_use id). The last 8 MiB of the transcript are read; the
assistant record whose content holds a `tool_use` block with exactly that id
is the parent, whichever message is the latest. Its `message.model` is the
served model and its `requestedModel` the requested one; when they differ (a
temporary fallback) both are checked. An inherited launch is blocked when any
of the three flags is missing (`inherited_parent_unspecified`), the transcript
is missing or unreadable (`parent_transcript_unreadable`), lies outside the
projects directory or is not a regular file
(`parent_transcript_outside_projects`), has records of an unknown shape, for
example after a Claude Code update (`parent_transcript_format_unknown`), ends
in a torn line without the parent (`parent_transcript_partial`), has no parent
record (`parent_message_absent`), holds a parent of another session
(`parent_session_mismatch`) or contradictory parent records
(`parent_transcript_contradictory`), and when the parent model is blocked or
unknown. A blocked or unresolvable model answers
`{"allowed":false,"code":"billing_blocked","reason":"Kairo billing denied this launch: ... (requested: R; resolved: V; served: S[; parent message ID, transcript version N])","billing":{...},"model":{"requested","resolved","served","effective","source"[,"parent"]}}`:
`requested` is what the launch asked for (none when it names no model),
`resolved` the model Claude Code's precedence settles on, and `served` the
model that served the parent message (not known before launch otherwise);
`parent` records the parent message id, its session and the transcript
`version`. An allowed launch still prints `{"allowed":true}`. Claude Code's
PostModelSwitch hook is not used as evidence: Kairo has no store of model
switches keyed by the Claude session id, so the transcript is the only source
and every doubt blocks.
A refusal for `parent_message_absent`, `parent_transcript_partial`,
`parent_transcript_format_unknown` or `parent_transcript_unreadable` also carries
an additive `billing.diagnostic`, so a transcript that was not yet written when
it was read can be told apart from a wrong path or session. It holds metadata
only, from the one read of the transcript: `bytes` and `mtimeMs` of the file,
`tailTruncated` (the read covered only the tail window), `parsed`, `shaped`,
`assistant`, `torn` (row counts), `lastLineTorn`, `lastRowAt` (the last row's own
timestamp, or null), `sessionIdInRows` (`match`, `mismatch` or `none`: whether
a row carries the given session id), `toolUseIdRef` (the first 8 hex characters
of the SHA-256 of the tool_use id), `idMentionedElsewhere` (the id appears in the
read text without being a parent) and `checkedAt` (ISO time). A fact the read
never observed (an unreadable file) is null. It never holds transcript content,
a path, a session id or the tool_use id, and it changes no decision: `allowed`,
`code` and `reason` are the same with or without it, and nothing waits or
retries. For a billing denial the kairo-router hook copies it into the
routing-trace row as `parentDiagnostic`, with the hook's own facts `pathSource`
(`event`, `engine` or `none`: where the transcript path came from) and the
booleans `hasSessionId`, `hasTranscriptPath` and `hasToolUseId`; the core keeps
the field only when every value has its expected type.
A name that is denied keeps its own reason and carries any billing block under
`billing`. The plugin runs this check for every Agent launch, including
gentle-ai actors (`review-*`, `jd-*`), Claude Code's helper agents
(`claude-code-guide`, `statusline-setup`), a launch without `subagent_type` and
launches made with `enforceAgents` set to `false`. It passes the explicit model
with `--model`, the session id, its transcript path and the Agent call's
tool_use id (from the event, else the engine session), and denies on a billing
block. It never retries without a flag and never swaps the model for
another one. A gentle-ai actor keeps its pass-through otherwise: no rewrite, no
route read, no ledger row, and its name is never denied. With `enforceAgents`
off, a name denial is not applied but a billing block is. A helper agent with
no explicit or definition model runs its own built-in model and is not
blocked. A `model:` field whose value sits on the next line or in a block
scalar (`|`, `>`) is read; an empty field, YAML null, a flow collection or a
value that is not one model id is `unknown` and blocked, never treated as
inherited.

When `check-agent` gives no usable verdict, every governed Agent launch is
denied, with or without a model, gentle-ai actors and helper agents included:
a timeout (no answer within 2 seconds), `kairo` that cannot be started (not on
PATH, exit 127), a non-zero exit, an older core that rejects an option the
plugin passes (for example `Unknown option "--session-id"`), output that is not
a JSON object with a boolean `allowed`, or a transport error. The deny message
is an availability block, worded apart from a billing block: it starts with
`Kairo is unavailable, so this Agent launch was blocked (not a billing
decision): kairo team check-agent ...`, names the cause and ends with the fix,
for example `Fix: make sure the kairo CLI is installed and on PATH for Claude
Code (kairo --version), then retry.` or `Fix: update the Kairo core to the
version that ships this plugin (kairo upgrade), then retry.`. A billing block
keeps its own text, `Kairo billing denied this launch: ...`, with the
requested, resolved and served models. The session's own model and `/model`
are never decided; only Agent tool launches are.

A synthetic or alias `kairo-*` role name is not a native agent registration.
Unless it is a catalog-registered agent, a known provider wrapper, a plugin
agent, or present in the user's or project's `.claude/agents`, `check-agent`
returns `allowed: false`. The reason names the role, states that no native
agent is registered for it, and points to an existing role agent or
`kairo team roles sync`. No agent files are generated by this check. The router
table checks the native target with the same command and shows `unlaunchable`
with that reason instead of `routed` when denied. A Claude route whose role agent
is not installed shows `routed` instead when the route (`kairo team route --json`)
carries `launchTransport: "kairo-claude"`: the core adds that optional field only for
the Claude Code host, a responsibility whose permission allows a transport launch and an
installed `kairo-claude` (user or project agents), and the router still asks `check-agent`
about the transport; a route-named agent, a missing `roleAgentName` or a denied transport
keep the denial above. The route carries the optional field `launchTransportRefusal` (the refusal reason) only when
the host is Claude Code, the provider is Claude, the responsibility is excluded from transport launch and `kairo-claude` is installed; it never appears together with `launchTransport`.
A static hand-built agent that the route maps (`targetAgent`, from `roles.json` and an installed definition; Claude Code host only) is judged once, in the route (L2 S15). The
definition is read as the host loads it (the project's agents before the user's) with the same recognition the launch conformance uses. When it runs the route's provider, model and
effort, the agent is kept exactly as before. When it does not (another model, another effort or none named, another provider, a Claude-native definition of a codex agent), the answer
carries the optional field `agentRedirect`. `state: "redirected"` replaces only `targetAgent` by the managed `kairo-codex` transport (the provider, model, effort and role of the route
are unchanged and nothing is reselected; the task still travels as data, bound to that pair, and the Reviewer keeps its read-only containment because the role travels with it); the
field names `code: "AGENT_DISPATCH_REDIRECTED"`, `from` (the original agent), `transport`, `provider`, `model`, `effort` and the `reason`, and the sentence is appended to `why`, which the
hook trace keeps as the selection reason. The hook launches the transport only while `check-agent` allows it, and denies otherwise (`AGENT_DISPATCH_REDIRECT_REFUSED`).
`state: "refused"` (`code: "AGENT_DISPATCH_REDIRECT_REFUSED"`) leaves the agent in place and gives the reason no equivalent transport exists (the managed `kairo-codex` is not installed, or
the provider has no authorized bridge, as for the disabled bridges): the launch is denied and never receives the agent's own model. An agent whose definition cannot be read, a
transport agent and a host other than Claude Code are not judged here (the launch conformance still decides them, fail closed). `check-agent` follows the same rule in the advice of an
unregistered name: it recommends a static provider agent only when its provider has a valid redirect path (an installed, managed `kairo-codex`), so it never names a launch no path
would admit. Its verdict for a name that is registered is unchanged. The ledger row of a redirected launch stays attributed to the agent that was asked and keeps that agent's configured
identity beside the requested one, so it earns no model credit (the conservative reading).
The same decision travels in the launch directive (L2 L52): the directive `target` carries the optional `agentRedirect` record (same fields, plus the `note` sentence; `redirected` requires the
transport and the note), the hook applies it as it applies the route's, and the sentence is the selection reason of the one hook trace row of the launch (it carries the directive's attempt id),
so a redirect is recorded once and correlated with the authorized attempt. A `refused` target is denied with the reason; a malformed record makes the directive invalid.
A delivering role (Deliverer) never gets `launchTransport` until the
delivery authorization of L2 T6 (MA55) is bound to the launch. Routing a Deliverer role does
not authorize push or publish; existing delivery permissions still apply.

`dispatch` runs after a plan is approved (ExitPlanMode). It reads the approved
plan from stdin, saves it as `last-plan.md` in the project's Kairo state folder
for a plan critic, and returns one block of dispatch instructions: classify the
task as small (inline) or large or high-risk (delegate), which agent to use for
mapping, writing, tests, debugging and review (taken from the role catalog), and
that Kairo's per-launch route decides the provider. Before the first implementation
step, show a table with columns `Step | Role | Model (provider) | Inline or delegated`.
Resolve each delegated model with `kairo team route --role ROLE`; inline steps
read `Orchestrator (session model)`. The prompt hook also supplies this short
instruction. Main-session inline writes over 20 changed lines are blocked. The
plan critic is skipped when every provider with quota data is at CONSERVE or
CRITICAL. `--json` returns `{"context","planPath","saved"}`.

`prompt-context` filters `codegraph prompt-hook` for the prompt on stdin. It keeps
at most five blast-radius symbols whose file still exists and is not under
`third_party`, `vendor`, `node_modules`, `dist`, `build`, `coverage` or
`graphify-out`, drops source code and relationship lists, and caps the text at
1500 characters. It prints nothing when no symbol is relevant or `codegraph` is
missing. Set the plugin option `showCodeGraph` to `false` to turn it off.

### Claude write containment (srt)

A strict delegated write run of Claude (`requireVerifiedWriteContainment`: Builder,
Debugger (fix), Test Runner probes and every kernel spawn) is admitted only when
the whole Claude Code process can run under Anthropic's sandbox runtime. The
launch is `<node> <srt script> --settings <file> -- <claude> --restricted --strict-mcp-config
--tools <role tools> [--allowedTools Bash] --permission-mode acceptEdits
--permission-prompts none -- <task>`, where `<claude>` is the pinned absolute path;
it is never `--bare` (that skips the keychain, so a subscription login stops
working), never `--permission-mode auto` and never a force/yolo bypass. The `--`
before the task keeps a task text that starts with `--` from being read as a flag;
its live behavior with claude is verified only by the future authorized canary, and
a failure would be visible (the run errors), never unsafe. The child environment is
still the `buildProviderEnv` allowlist (no API key, no ambient token); `srt` is
started by the same launch boundary.

- Requirements: macOS, `srt` (`@anthropic-ai/sandbox-runtime`) and `claude`, both
  installed outside every path the sandbox may write, Claude Code 2.1.259 or later,
  an existing `~/.claude`. `claude` comes from an absolute `PATH` entry (relative
  and empty entries are ignored). `srt` comes first from the Kairo-owned pinned
  install `<kairo home>/.harness/tools/sandbox-runtime/<version>/` (an isolated
  `npm install --prefix ... --ignore-scripts`; the code pins `{version, integrity}`
  and checks it against `install-manifest.json`, the lockfile, the installed
  package and `srt --version`; an install that does not match is refused with no
  PATH fallback) and, only when that directory does not exist, from an absolute
  `PATH` entry. Anything missing is refused as `isolation_unavailable` and nothing
  is spawned unsandboxed. Kairo's runtime code never installs `srt`; the pinned
  install is a separate, owner-authorized step (see
  `docs/delegated-execution-containment.md`, "Pinned `srt` install").
- Pinned binaries: `srt` (its script) and `claude` are resolved once, by realpath, bound
  in the launch digest, and the launch runs exactly those paths (no new `PATH` lookup,
  and the canary's `claude --version` uses the pinned path too).
- Trusted executable paths: `node`, `srt` and `claude` each must pass one rule set at the
  canary and again at launch: every component from `/` to the file (and every symlink on the
  way) is owned by the current user or root, not world-writable (a sticky `1777` ancestor
  such as `/tmp` is refused too), not group-writable except root's own group on a root-owned
  component (macOS `staff` and `admin` include other local users), and the file is a regular,
  executable, non-setuid, non-setgid file. A failure is `isolation_unavailable` naming the
  component, mode, owner and group. The result is the in-memory additive record field
  `pathTrust` (schema stays 2). Credentials, the global install and the sandbox policy are
  untouched (`docs/delegated-execution-containment.md`, "Trusted executable paths").
- Absolute `node`: `srt` is a node script and is never run through its
  `#!/usr/bin/env node` shebang. The launch runs the running executable
  (`process.execPath`, realpath; no `PATH` lookup, nothing downloaded) on the pinned `srt`
  script, for the canary and the real launch. It must be an executable outside every
  writable grant with a trusted path (the rule set above); its `--version` stdout must be exactly one line `vX.Y.Z`
  (one trailing newline allowed) at `v22.12.0` or later (the `engines.node` of the pinned
  `srt`); and when it is the default `process.execPath`, `process.release.name` must be
  `node` and `--version` must equal `process.version` (a Bun or Electron host is refused).
  Its sha256 is computed from the bytes at the canary and again at every launch (no stat-keyed
  cache); the launch is refused on a mismatch. The hash-then-exec-by-path window is a residual
  shared with the `srt` and `claude` pins (no fd-based exec on macOS). Realpath, version and
  sha256 are in the receipt record (`nodePath`, `nodeVersion`, `nodeSha256`) and in the launch
  digest; a node replaced after the canary is refused at launch. Any failure is
  `isolation_unavailable` (see `docs/delegated-execution-containment.md`, "Pinned absolute
  `node`").
- Workspace root guard: a root that is, contains or lies inside `/`, `/private`,
  `/private/tmp`, `/tmp`, `/var`, `/Volumes`, `/Users`, the home directory, an
  ancestor of any grant or `~/.claude` is refused.
- Strict gate order: a strict request combined with `read-only` or any bypass
  (`force`, `yolo`, `all`, `dangerously-*`) is refused before any preflight, so no
  canary, auth status or read-only canary runs for it.
- Fresh per launch: a no-model canary runs `<node> <srt script> --settings <file> -- <node> -e <probe>`
  and requires the in-workspace write to succeed and the home, TMPDIR, parent
  directory and `~/.claude/settings*.json` writes to be denied, with no leaked
  file and an echo control. A write counts as denied only with `EPERM` or `EROFS`
  (deliberately fail-closed: `EACCES`, `ENOENT` and any other code fail the canary;
  if live srt reports another denial code the live canary will show it and the rule
  is revisited with the owner). When TMPDIR or the parent directory lies under
  `/private/tmp` (a documented grant) it is recorded as `granted`, not probed. A
  canary file left by a crashed canary (older than 10 minutes) is swept from the
  workspace at the next canary start. The evidence is a single-use,
  workspace-bound, in-memory receipt bound to the launch argv (everything except the
  task text) and good for 60 s at launch; it is never persisted and a JSON copy
  cannot admit.
- The per-run settings file is written with mode 0600 outside the workspace and
  removed after the run, or at once if the spawn fails. Writes are allowed only for
  the canonical workspace, `~/.claude`, `~/.claude.json` and `/private/tmp`; config
  and hook files (for example `~/.claude/settings*.json`, `hooks`, `agents`,
  `commands`, `skills`) are denied; the network allows only `api.anthropic.com`,
  `claude.ai` and `platform.claude.com`. Builder gets Read, Grep, Glob, Edit and
  Write; Debugger and Test Runner also get Bash, which is safe only because `srt`
  confines it. The role comes from the run (`startRun` role); kernel spawns pass the
  WorkRequest role, and a launch without a role gets the Builder set (no Bash).
- Weaker than Codex: `~/.claude`, `~/.claude.json` and `/private/tmp` stay
  writable because Claude Code needs them (unlisted `~/.claude/*` paths and
  `~/.claude.json` can persist into later sessions), reads are unrestricted and the
  network allowlist is not probed.
- Not proven by this canary (it needs a model call, a separate authorized step):
  a full session under the profile, the keychain/OAuth refresh under Seatbelt and
  `--restricted` in practice.

## Provider environment policy

`src/global/runtime/provider-env.js` is the single place that decides which
environment variables a provider CLI starts with. It never changes `process.env`
or your credentials; it builds a new object per launch. Four concerns stay
separate: building the allowed environment (`buildProviderEnv`), validating the
authentication policy (`assertProviderEnv`), running the process
(`createProviderSpawn` / `spawnProvider`, the launch boundary) and recording the
result safely (`describeProviderEnv`: variable names only, never values).

### What is enforced

- The policy is applied at the exact point where each process is created, not only
  by its callers: `team exec` (`superviseChild`), the run supervisor, review agents
  (`runBoundedProcess`), quick-ask, aptitude probes, usage, quota and model
  discovery probes, sandboxes, provider connections, `kairo continue`, the setup
  router install and every execution adapter. A caller or adapter that hands over a
  raw environment still goes through the allowlist and the assertion.
- Strict allowlist per provider (`claude`, `codex`, `opencode`, `pi`, `cursor`,
  `gemini`, `generic`) and kind (`exec`, `review`, `usage`, `models`,
  `auth-status`, `login-status`, `sandbox`, `probe`, `version`): `PATH`, `HOME`,
  `USER`, `LOGNAME`, `SHELL`, locale (`LANG`, `LC_*`), `TERM`, `TMPDIR`, proxy,
  certificate (`SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`) and `XDG_*`
  variables plus the provider's own config home (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`,
  `PI_CODING_AGENT_DIR`). macOS Keychain and official login sessions keep working.
- Strip, not refuse: a billing or API-credential variable that is merely present in
  your shell is removed from the child and the launch continues on the
  subscription login. There is no silent fallback to a pay-per-token API. A launch
  is refused (names only, nothing spawned, no value ever printed) when the policy
  cannot be met: a billing variable named in `extraEnv` or `keep`, an unknown
  provider or kind, an adapter without a known provider id, or a Codex auth store in
  API-key mode.
- Everything outside the allowlist is dropped for `exec` launches, including
  `SSH_AUTH_SOCK`, `GH_TOKEN`, `NPM_TOKEN` and similar. A launch that needs one
  passes it explicitly with `keep` (`createProviderSpawn({ keep: [...] })`), and
  `extraEnv` adds values after the allowlist; neither can carry a billing variable.
  Interactive provider logins keep only the display and session variables they need
  (`BROWSER`, `DISPLAY`, `WAYLAND_DISPLAY`, `XAUTHORITY`, `XDG_RUNTIME_DIR`,
  `DBUS_SESSION_BUS_ADDRESS`) through that same `keep` list.
- Denylist mode ("everything except billing variables and known secrets") exists
  only for `generic` and needs a written reason. It is used for the user's own
  interactive host session (`kairo continue`), `claude plugin` management during
  setup and user-chosen benchmark commands. It strips every billing variable and
  every secret-bearing name (see "Trust boundaries of generic commands"); a caller
  that needs one names it in `keep`, with a reason in the code.
- Billing credentials need consent. The provider-owned API-key variables of `pi`,
  `gemini`, `cursor` and `opencode` are never passed because they exist in the
  environment: a key found in `process.env` is not consent. They pass only with an
  explicit authorization object `{ provider, kind, authorizedBy, reason }` given by
  the caller, scoped to exactly that provider and kind (an authorization for `pi` /
  `exec` admits neither `gemini` nor `pi` / `review`). For `opencode` the
  authorization must also name the `tier`, `"go"` or `"zen"`. `keep` and `extraEnv`
  cannot carry them around the check. No call site passes an authorization today, so
  these providers run without their API keys (opencode runs on its own login store).
- Source-host and registry tokens (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`,
  `GITHUB_ENTERPRISE_TOKEN`, `NPM_TOKEN`, `NODE_AUTH_TOKEN`) never reach a provider
  process, whatever `keep`, `extraEnv` or the caller environment say: `keep` naming
  one is refused and `assertProviderEnv` refuses one in the launch environment. The
  only door is `setupSecret: { name, operation, reason }`, for an explicit, bounded
  private-setup operation. It is accepted only for provider `generic`, kind `probe`,
  in denylist mode, for the operation `private-marketplace-clone` and only for
  `GH_TOKEN` (the allow table `SETUP_SECRET_OPERATIONS` in `provider-env.js`);
  anything else throws and nothing is launched. The safe record names only the
  variable and the operation. Today no call site passes one: the setup router
  install (`team/setup-bootstrap.js`) has no private-token flow and keeps `GH_TOKEN`
  stripped. The single place to enable it is its `createProviderSpawnSync` call.

### Authentication contract per provider

| Provider | Authentication | Variables that survive besides the baseline |
| --- | --- | --- |
| `claude` | subscription login only | `CLAUDE_CONFIG_DIR`; `CLAUDE_CODE_OAUTH_TOKEN` (the subscription token of `claude setup-token`, a secret) for `exec`, `auth-status`, `usage` and `probe` only. No `ANTHROPIC_*`, `CLAUDE_CODE_USE_*` or cloud-routing variable. |
| `codex` | ChatGPT subscription login only | `CODEX_HOME`. No `OPENAI_*`, `AZURE_OPENAI_*`, `CODEX_API_*` or access-token variable. |
| `cursor` | its own login session (config home through `HOME` / `XDG_*`, macOS Keychain). `CURSOR_API_KEY` / `CURSOR_API_ENDPOINT` are disabled by default for automatic launches while their billing mode is unverified | the two variables only with an authorization for exactly `cursor` and the kind (`exec`, `models`, `usage`, `auth-status`, `probe`). `login-status`, `version` and `sandbox` never carry them. |
| `opencode` | its own login store (`auth.json` under `HOME` / `XDG_DATA_HOME`, never blocked). `OPENCODE_API_KEY` is disabled by default: one variable keys both the OpenCode Go plan and OpenCode Zen (pay as you go) and the key cannot tell which tier serves a request | the key only with an authorization for exactly `opencode`, the kind (`exec`, `models`, `usage`, `auth-status`, `probe`) and a `tier` (`go` or `zen`, never inferred). A `zen` key reports modality `api-key-authorized` (metered); a `go` key reports `none-verified` because nothing proves a given key is a Go key, so unattended metered consumption stays blocked. The record adds `tier`, `tierVerified: false` and `consumption` (`metered` or `unverified`). |
| `pi` | provider API keys, pay-per-token by nature (flagged `payPerTokenByNature`). No subscription or OAuth login path is verified in this repository | `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `GOOGLE_API_KEY`, `GEMINI_API_KEY` only with an authorization for exactly `pi` and `exec` or `review`; `PI_CODING_AGENT_DIR` always. |
| `gemini` | provider API keys, pay-per-token by nature. No subscription or OAuth login path is verified in this repository | `GEMINI_API_KEY`, `GOOGLE_API_KEY` only with an authorization for exactly `gemini` and `exec`; only `HOME` / `XDG_*` otherwise. |
| `generic` | none | denylist mode only, with a written reason; every billing variable is removed. |

`CLAUDE_CODE_OAUTH_TOKEN` is subscription authentication, not billing, but it is
a secret: it is kept only for the Claude kinds that talk to the subscription
(`exec`, `auth-status`, `usage`, `probe`; not `version`, `models`, `login-status` or
`sandbox`), and dropped for every other provider, every generic command and every
log. A `keep` entry naming it is refused for any provider except `claude` and the
generic host session of `kairo continue` (host `claude` only). The per-kind choice is
inferred from the call sites; no real Claude run proved it.

Each launch record (`describeProviderEnv`) carries an authentication `modality`
next to the variable names: `subscription` (the only credential route left is the
provider's login; it does not say the session is valid), `api-key-authorized` (an
authorized billing key is present; the record adds `authorization` with provider,
kind, `authorizedBy` and the variable names, never the reason or a value) or
`none-verified` (no verified subscription route: `pi`, `gemini`, `opencode`,
`generic`, and an authorized opencode `go` key). Unverified never counts as verified. A future explicit setting plugs in
at a call site by passing the authorization object to `createProviderSpawn`,
`spawnProvider`, `buildProviderEnv` or `assertProviderEnv`; no user-facing setting
exists yet.

### Trust boundaries of generic commands

Provider `generic` (denylist mode) runs commands whose environment cannot be
enumerated. Each caller, what it can run and what it receives (default: every
billing variable and every secret-bearing name is stripped: the known names such as
`CLAUDE_CODE_OAUTH_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, `NPM_TOKEN`, `AWS_*`,
`AZURE_*`, `GOOGLE_APPLICATION_CREDENTIALS`, `SSH_AUTH_SOCK`, `SSH_AGENT_PID`, and any
name ending in `TOKEN`, `SECRET`, `PASSWORD`, `API_KEY`, `PRIVATE_KEY`, `ACCESS_KEY`
or `CREDENTIALS`):

| Caller | Commands it can run | Secrets kept (explicit `keep`) and why |
| --- | --- | --- |
| `kairo continue` (`session/continue.js`) | the user's own host session: `claude`, `codex` | `SSH_AUTH_SOCK`, `SSH_AGENT_PID` (the session runs git over ssh for the user); `CLAUDE_CODE_OAUTH_TOKEN` only when the host is `claude`. `GH_TOKEN` and `GITHUB_TOKEN` are not kept. |
| setup router install (`team/setup-bootstrap.js`) | `claude plugin marketplace add`, `claude plugin install` | `SSH_AUTH_SOCK`, `SSH_AGENT_PID` (the plugin repository is cloned over git/ssh). Never the token: plugin management is not a model run. `GH_TOKEN` stays stripped; a private marketplace would need an explicit `setupSecret` for `private-marketplace-clone` here and none exists today. |
| KairoBench (`intelligence/kairobench-runner.js`) | verification commands chosen by a benchmark task | none: a task-chosen command is untrusted input. |
| `cli-probe.js` (not a provider binary) | `sysctl`, `git`, `graphify`, `hermes`, `gentle-ai`, `which` | none: probes only read versions and status. |

Behavior change to know: a generic command no longer inherits `GH_TOKEN`,
`GITHUB_TOKEN`, `NPM_TOKEN`, `AWS_*`, the ssh agent or the Claude subscription token
unless the table above keeps it. `keep` can no longer name `GH_TOKEN`, `GITHUB_TOKEN`,
`NPM_TOKEN` and the other source-host or registry tokens: a private plugin marketplace
that authenticates through `GH_TOKEN` needs an explicit `setupSecret` (see "What is
enforced"), not a `keep` entry.

### Router plugin test (`npm run test:router-plugin`)

The script runs `scripts/run-router-plugin-test.mjs`, which launches
`claude plugin test integrations/claude-code/kairo-router` through
`createProviderSpawn` (provider `claude`, kind `version`, the least privileged
kind). The child no longer receives the caller's whole environment: only the
baseline variables and `CLAUDE_CONFIG_DIR`, with no API key, no token and no
subscription token. The exit code and the output of `claude plugin test` pass
through unchanged; `--print-env` also prints the safe record (names only) to
stderr. `test/provider-env-router-plugin.test.js` checks it with a fake `claude`.
On 2026-11-26, one real run in an isolated scratch home with the version-kind
environment needed no login and no network, and passed only allowlisted variable
names. On `feat/governed-first-run`, that run found that `register.ts` does not load
under the mod compiler (`$.session` used as a value). After the fix (the session id
and transcript are read as `$.session.id()` and `$.session.info()` at the call site),
a second run on 2026-11-26 loaded the plugin: 613 tests, 609 pass, 4 fail. None of
the four failures involves the session read; each is named with its cause in
`odd/tasks/governed-first-run.md`, L10.

### Pi minion template (portable policy)

`global-template/components/orchestrator/extensions/pi/kairo-minion.js` launches the
`pi` minion child. Kairo copies only that file to `~/.harness` (the component lists
it alone in `assetFiles`), so it cannot import `src/`. Its policy is a block
generated from `provider-env.js` (`portableProviderEnvPolicy("pi", "exec")`) between
the `BEGIN GENERATED provider-env portable policy` and `END GENERATED ...` markers:
the allowed names (baseline plus `PI_CODING_AGENT_DIR`), the billing names and
families, and the secret names and families. `spawnMinionProcess` builds the child
environment through it and asserts it right before the process is created. A
billing or secret name that survives (for example through a tampered builder) throws
a names-only error and nothing is spawned; that error is not retried. The child
receives the allowlisted variables plus `KAIRO_MINION_BRIEF` (set explicitly); it
does not receive `KAIRO_ORCH_*`, because the child only runs the path and budget
guards. The template passes no authorization object, so Pi's pay-per-token keys are
never admitted. `CLAUDE_CODE_OAUTH_TOKEN`, `GH_TOKEN`, `NPM_TOKEN`, `AWS_*`, other
providers' keys and any unknown inherited variable never reach the child.

Refresh the generated block after changing `provider-env.js`:

```bash
node scripts/gen-pi-portable-env.mjs          # rewrite the block
node scripts/gen-pi-portable-env.mjs --check  # exit 1 when it drifted
```

`test/provider-env-adoption-template.test.js` regenerates the block and fails when
the committed one differs, and checks that the template imports only `node:`
builtins. The inventory marks the entry `adoption: "portable-generated"` and
requires the markers, no `src/` import and no drift.

Limits of control when Pi is launched manually, outside Kairo:

- Protection starts at the minion spawn boundary only. Kairo does not own the
  manually launched parent Pi process, so it cannot filter that process's
  environment, and it cannot control what the parent forwards to its own tools.
- Pi's own config files and any key the user stores in Pi's settings are outside
  Kairo's control: the child reads them from `PI_CODING_AGENT_DIR` or `HOME`.
- When Kairo starts the parent Pi, the parent environment is already filtered by the
  Pi adapter; the template filters again at the minion spawn. When Pi starts the
  template by hand, the raw environment is filtered at that spawn.

### Limits and guarantees

- The policy does not verify a login: an `unverified` session (for example a Codex
  login that lives only in the OS keychain) is never treated as `verified`, the
  trace keeps that state, and it never approves a gate that needs confirmed access.
- Windows: the baseline does not include `SystemRoot`, `USERPROFILE` or `APPDATA`.
  The policy was written and tested for macOS and Linux; a Windows launch that
  needs them must pass them with `keep` until the baseline is extended.
- `spawnDetachedSupervisor` hands the full process environment to Kairo's own
  worker process, which is not a provider; the worker's provider launch is rebuilt
  through the policy at the spawn.
- Evidence is fixture-based: fake binaries dump the environment they receive. No
  real provider was run, and the macOS Keychain path was validated only with a fake
  status command.
- `provider-env-manifest.js` lists every file that starts a child process, in
  `src/`, `integrations/`, `scripts/`, `bin/`, `packages/`, `global-template/` and
  `repo-template/` (shell scripts included). Each entry has a category:
  provider-real, internal, external-tool or indirect-unknown (the last records how
  far the environment reaches). The inventory test fails when a spawn site is
  missing or has no category, when a provider-real entry is neither adopted, an
  exception with its contract, nor pending with an owner (no pending entry is allowed
  now), when an indirect-unknown entry has no
  `envReach`, and when an adopted entry does not import `provider-env.js` itself
  (or name the adopted boundary file that does, or carry the generated portable
  block of a shipped template). Its scanner also detects execa,
  shelljs, `promisify(exec)`, `process.binding`, `Bun.$`, shell template tags and
  shell wrappers that invoke provider binaries.

## Claude Code launch router plugin

From this repository, install explicitly:

```bash
claude plugin install ./integrations/claude-code/kairo-router
```

Make `kairo` available on the host's PATH, approve a project team, generate its
provider-specific agent catalog with `kairo team roles init --yes`, refresh routing
inputs with `kairo team route --refresh`, then preview and install wrappers with
`kairo team roles sync --host claude-code` and the same command with `--yes`.
Only the Claude Code host is covered here; the routing core remains host-agnostic.

At each Agent launch, `kairo-router` reads the route in the session's working
directory with a two-second process timeout. A ROUTED result selects the
user-mapped provider-specific `subagent_type`, or `kairo-PROVIDER` when no mapping
exists. Built-in wrappers receive the governed identity of the launch as metadata
lines before the task: `kairo-model: ROUTED_MODEL` first, then `kairo-provider:`, the
route's `kairo-effort:` (only a valid effort token, only when the route names one),
`kairo-role:` (task-marked redirects) and `Kairo-Execution-Id:`. The execution id only
links the ledger rows of the launch: it is a label, never an authorization, so
removing, altering, duplicating or forging it changes nothing. The effort is bound to
the decision that authorizes the attempt: for a role launch (`--role` or the
`kairo-role:` line) the live route, and for a negotiated launch the admitted
directive. `kairo team exec` runs the attempt at the effort that decision names for
its exact provider and model (supplied when the launch names none, checked against
the efforts the model declares) and refuses a different one with `effort_not_routed`
before anything is spawned. The binding is re-derived on every attempt from that
attempt's own decision: a replacement or provider change runs at the effort of its
own route (none when it names none) and never inherits the failed attempt's. A
direct `kairo team exec` with no role and no directive keeps its explicit `--effort`;
a role launch that wants another effort than its route runs without `--role`. Only
Claude routes set the Claude subagent's `model`; non-Claude model IDs
are never placed in that field. The model of the agent file is never the selection (L2 T6b): a
Claude route whose model the Agent tool has no alias for (`claudeModelAlias`) launches through
`kairo-claude` (model, provider, effort and role as metadata lines, bound again by `team exec`)
when the route carries `launchTransport: "kairo-claude"` and `check-agent` allows that agent;
otherwise (not installed, a role excluded from transport such as the Deliverer, a denied
transport) the launch is denied with the reason and nothing is launched. A Claude launch never
reaches the Agent tool without a routed alias or the transport, so it never runs the agent file's
model or the session model, and the same holds for a handover replacement (no replacement, the
original result stands). The launch's trace row records the route's model as
`effectiveLaunch.authorizedModel` and what was sent as `effectiveLaunch.dispatchedModel` (the alias,
or the model handed to the transport); a denial records the selected model and `MODEL_UNREPRESENTABLE`.
The native Agent tool carries no effort: only a transport launch carries the route's effort.
Effort limitation (L2 T6b follow-up, L26): a native (alias) Claude launch whose route names an effort
cannot apply it. The hook records the request, never an application: the ledger launch row gains
`requestedEffort` and `effortApplied: false` (`team record-launch --requested-effort LEVEL --effort-applied false`;
`false` is the only value `record-launch` accepts, a caller can never declare an effort applied) and the trace
row's `effectiveLaunch` gains the same two fields. No row, trace or message states that effort as applied. A
transport launch carries the effort in its metadata and `team exec` binds it: only an exec launch row and
its trace row say `effortApplied: true`, beside the `effort` it bound (a `--verify-provider` launch binds none).
A route with no effort records neither field. The route has no field that tells a preferred effort from a
mandatory one: dynamic effort selection is therefore not fully met, and routing a mandatory effort through a
transport (or another authorized route) is pending L6, which owns the selector.

Task hand-over (L2 U1). A transport wrapper (`kairo-codex`, `kairo-claude` and the other
`kairo-PROVIDER` agents) is a model agent. It used to write the delegated task into a file by re-typing it,
and a model that re-types can change bytes: in 68 historical `kairo-codex` heredoc task-file writes, 61 were
byte-exact, 2 dropped the `Kairo-Execution-Id:` line, 2 added harness `<system-reminder>` text, and 3 changed
bytes inside a line (a lost backslash, a dropped comma, a rewritten path); no `$` loss was observed. The hook now
hands the task over as data. It runs one `kairo team task-stash --provider P --model M [--effort E] [--role R] [--cwd PATH] [--sandbox read-only|workspace-write]` process
with the exact bytes the wrapper would pipe (the `kairo-role:` and `Kairo-Execution-Id:` lines, then the task
unchanged) on stdin; the core writes them to `<home>/.harness/task-handover/<digest>.txt` (directory 0700, file
0600, created exclusively and never through a link, files a day old pruned) and prints `DIGEST PATH`. The
digest is bound to the attempt: it is the SHA-256 of the provider, model, effort, role and execution id followed
by the task bytes, so a file or digest of another attempt never matches. The launched prompt carries
`kairo-task-file: PATH` and `kairo-task-sha256: HEX` after the route lines, then the `kairo-role:` and
`Kairo-Execution-Id:` lines, and no task text at all: an LLM wrapper has nothing to re-type. The wrapper feeds the file to
`kairo team exec ... --task-sha256 HEX`. Exec, the last controlled point, recomputes the digest from the stdin
bytes and the attempt record it names (see below), refuses the launch with `task_digest_mismatch` on any difference,
an explicit `--task-id` must equal the task the attempt was decided for (`task_digest_mismatch`), and a recorded read-only sandbox the launch cannot carry is refused with `attempt_permission_unenforceable`,
and claims the hand-over only after every policy refusal has passed and after the launch grant is consumed, immediately before the launch row and the spawn (L40, S11, S12): a refusal of any earlier step, a quota or grant refusal included, leaves the hand-over unclaimed.
The digest is mandatory for a task the hook handed over, and that is decided by state, never by the wrapper's text:
`task-stash` also records the execution id (`<sha256 of the id>.id`, created exclusively, holding the digest), and
exec refuses a task that carries a recorded execution id and names no `--task-sha256` (`task_digest_mismatch`,
"must name its digest"), so omitting the flag is no bypass. Consumption is an atomic claim: exec creates
`<digest>.claim` exclusively before it removes the file, so two concurrent consumers have exactly one winner, and
the claim and the id record are never removed, so a consumed attempt cannot be handed over again
(`task-stash` refuses an execution id it already handed over) or consumed again, not even after its file is
recreated. A replay, a missing file, a file older than a day, a file that is not a private regular file of this user and
a file the hook has no record for are refused with `task_handover_unavailable`. Either refusal says nothing was
launched and writes no ledger row. A launch whose task cannot be handed over (the process fails, times out or
prints no digest), and a redirected wrapper launch whose prompt is not the one the hook built, are denied by the hook
with `TASK_HANDOVER_FAILED`; the task is never re-typed. A direct wrapper launch the hook did not redirect (no hand-over
lines, no recorded execution id) keeps the previous behavior. The exception that lets a delegated independent review
run through the Kairo CLI keeps its guarantees: `kairo team task-stash` on stdin prints `DIGEST PATH`, and
`kairo team exec ... --task-sha256 DIGEST < PATH` runs exactly those bytes (read-only with `--sandbox read-only`),
consumes the file once and refuses a replay (pinned in `test/l2-u1-routing-pep.test.js`). Residual, not claimed
closed: a wrapper that discards every reference and writes a task of its own is a plain `team exec` launch, covered only by
the exec-side route checks (L23 and S3 stay open). `[no-redirect]` is not needed for a Codex role.

Attempt record (L40, S11). `task-stash` obtains ONE decision from the core, never from its flags: the launch gate decides the role for the
execution id (the same decision `team route` makes, constrained to the host; under an active admission contract the negotiated directive, bound
to the attempt). The caller's provider, model and effort are only compared with that decision (a different one is refused, nothing is written), and
a read-only role asked for workspace-write is resolved to read-only and the attempt is issued read-only (the record keeps `requestedSandbox` beside the
authorized `sandbox`); at exec an effective sandbox wider than the attempt's is refused with `attempt_permission_widened`, and a transport that cannot
apply read-only is denied. The record
`<digest>.attempt` (JSON, `kairo.task-attempt/v1`, 0600) binds the execution id, project key, task id, role, provider, model, effort, sandbox,
`requestedSandbox`, digest, `issuedAt` and `expiresAt` (at most the directive window), and holds the directive when the contract governs the launch. `kairo team exec
--task-sha256 DIGEST` then runs exactly that pair, role and sandbox: `--provider`, `--model` and `--effort` may be omitted. A different role
or a role supplied for a roleless attempt is refused, as is an effective sandbox wider than the attempt's. Without a digest, both
`--provider` and `--model` are required. Both `team exec` and `team task-stash` accept `--provider=P` and `--effort=LEVEL`.
Exec uses the frozen target: the directive is revalidated (project, attempt, role, pair, window) and an
expired attempt is refused with `task_attempt_expired`. Under an active contract a launch with no live attempt is refused with
`launch_attempt_required`, and a launch that names no digest and no execution id is refused while a live hand-over of its project, provider and
model exists (a wrapper that drops both cannot run ungoverned). The ledger and trace rows carry the attempt's execution id. Residual, not claimed
closed: the claim marker is per digest, so a live attempt that is never launched stays live until it expires (5 minutes).
Attempt records are published atomically. An unreadable record is reported by path: a launch naming it is refused, but an unrelated project is not blocked.

Order of an exec launch from an attempt (S12). Every mandatory check comes first (the binding, the permissions, the provider limit, the confirmed exhaustion, the acknowledged
seat, billing, effort, the session), then the launch authority issues and consumes its grant (`authorizeLaunch`), then the hand-over is claimed, then the launch row is written,
then `stillConsumed` is checked immediately before the spawn. A refusal before the claim never consumes the payload. A claim that fails after the grant was consumed
leaves no launch row and no credit: the grant is settled as failed (`settleGrant`), and a crash in that window is released by the reconcile (a consumed grant with no launch row);
no other transaction exists. Route stability: for a legacy attempt (no contract) a role launch's routed target or approved seat is resolved once, when the attempt is issued
(`task-stash`); exec checks that the role still routes and uses the current route as evidence, not as a replacement target.
An ordinary rotation does not refuse a live attempt. A corrupt admission contract, or disabled or ineffective admission for a governed attempt, refuses before claim.
Exec also checks the provider limit, a confirmed exhaustion of the provider (P11), the acknowledged manual seat (P9) and the loss of the approved
seat the pair stands on (a policy substitution, a generation succession, an availability fallback, an independent-review constraint or a model cap), which still refuse the launch with
nothing consumed. A capacity handover (G4) still issues a NEW authorized attempt for the replacement.

Policy enforcement point (L2 U1). Before a routed launch runs, the hook compares the authorized
decision (the route's provider and model) with what the launched agent would really dispatch, read from
the agent definition as the host loads it (project agents before user agents). A definition is classified
as a Claude-native agent, the managed transport for one provider (the owned marker and its
`team exec --provider`), a copy or edit that only claims to be a transport, or a hand-made agent that runs a
provider CLI itself (`codex exec -m MODEL`, `opencode run`, `cursor-agent`, `gemini -p`), with the model and effort
it fixes. The parser is a signal, never the boundary: a definition that is not a recognized way to run the
authorized provider and model is denied with `AGENT_DISPATCH_MISMATCH`, naming the authorized
provider and model and what the agent would dispatch. No model or agent is substituted and no launch is
recorded; launch through the Kairo transport for the authorized provider, or ask Kairo for a route the
agent can run.

Launch scope (S10). The enforcement points first classify the launch in one of three states, deterministically and only from
trusted facts (the route or directive the core decided, the actor identity the core or the hook establishes, the transport,
the project state the core reports); never from model-written text, and never from a missing field: no role, task id, model,
effort or metadata makes a launch ungoverned, and an inactive contract is not by itself a proof. A launch inside a governed
parent stays governed. `GOVERNED` (reason `SCOPE_ROUTE_DECIDED` or `SCOPE_GOVERNED_PARENT`): the policies apply and conformity must be
verifiable, otherwise the launch is denied (fail closed, no model swapped). `UNGOVERNED` (`SCOPE_OUT_OF_SCOPE_PROVEN`, with the
proof named): only when trusted context proves the operation is outside the governed scope; it keeps its previous behavior and never
earns governance, qualification or independence credit. `INDETERMINATE` (`SCOPE_INDETERMINATE`): denied inside the controlled
surfaces. The general safety controls and the control plane stay as they are whatever the scope, and nothing here claims control
over arbitrary processes of the same user (L23 stays open). The classifier is `launchScope` and `launchConformance` in
`src/global/team/model-identity.js` beside `dispatchMismatch`; the plugin mirrors it in `launch-protocol.ts` (parity-tested), and
the Codex guard uses the same functions. In the Claude hook a launch that reaches the PEP carries a decided route, so it is
`GOVERNED`; a definition the hook cannot read is then verified only through a trusted identity (the core named this very agent
in its route answer, resolved the asked agent to a role of the approved team, applied a core directive that names the role of this very
launch, or the hook composed the Kairo transport of the route's provider itself) and is otherwise denied with `AGENT_DISPATCH_UNVERIFIABLE`; a readable definition is always compared with the
route. The core `team exec` checks the hand-over digest above, not the agent definition. The Codex host guard applies the same
rule to a native `spawn_agent` that the launch authority admits (it is not active for the project), reading the role's route
(`kairo team route --role ROLE --json`): `UNGOVERNED` only when `git rev-parse` says the directory is no Git project or when the
core itself says no project team is persisted or approved (`WAIT_FOR_PROJECT_TEAM` with `bootstrap.persisted` and `bootstrap.approved` false);
`GOVERNED` when a role is named and the core decided a route; `INDETERMINATE` otherwise (a spawn that names no role in a governed
project, an undecided route, a core that fails or answers something unreadable), denied with `SCOPE_INDETERMINATE`. For a governed spawn:
another model or effort than the route authorized is `AGENT_DISPATCH_MISMATCH`, a route that is another provider is
`MODEL_UNREPRESENTABLE` (a native Codex spawn can only run Codex), and a route that names an effort when the spawn names none is
`AGENT_DISPATCH_UNVERIFIABLE` (the effective effort would be the session's and cannot be established); nothing is launched and
no model is substituted. A spawn that matches passes unchanged, and the launch-authority denial is unchanged. `kairo team exec` called from a
shell on the Codex host is not judged by the guard: it stays covered by the exec-side digest and route checks.

Configured identity (L2 U1). `team record-launch` reads the definition of the launched agent and, for a
hand-made agent that runs a provider CLI, records `configuredProvider`, `configuredModelId`,
`configuredEffort` and `launchTransport: "provider-cli"` beside the requested identity (`modelId`,
`requestedModelId`, `dispatchedModelAlias`); the observed and the served identity stay empty until a
confirming source observes them. When the configured provider or model differs from the requested one
the work ran under an identity nothing proved, so no consumer credits the requested model: no outcome
credit (`creditedIdentity` is null), no per-model consumption in the distribution, authorship lists both
plausible authors (the configured one with `basis: "configured"` and no served model), so neither can be the
independent reviewer, and the writer split counts the configured provider. Observed consumption is never dropped: the
outcome row keeps its tokens, cost and duration, and the model distribution and the routing ledger input keep the launch
as consumption of the configured provider with the model `unknown`, crediting no model. A launch row written before this,
or by a path that could not read the definition, is reconciled by appending a row of source `attribution`
bound to the same `executionId` with the configured fields; the original rows are never edited, and
every reader goes through `withAttribution`, which also joins an outcome (or any later row) to its launch row by execution id
before any credit is calculated, so an outcome inherits the configured identity of its matching launch row. Without such a row
everything reads exactly as before.

Built-in wrapper launches and outcomes are
accounted against the original catalog agent, preserving role distribution and
the existing one-time quota handover.
No prompt or Agent text skips routing, including a bracketed `no-redirect`;
only the exact gentle-ai actor names are excluded. After a provider is
exhausted, a re-delegation is routed again. Selection excludes the exhausted
provider, but this is not a guarantee: when no alternative exists
(WAIT_FOR_PROJECT_TEAM) or selection fails, the launch stays unchanged and may
reach that provider. STALE inputs, unknown agents, timeouts, and errors leave the
launch unchanged, with at most one warning toast per session. The only denial is
agent enforcement (see Claude Code hooks above); routing itself never denies.
After a successful rewrite or confirmed original agent, the plugin starts
`team record-launch` with the catalog agent, provider, and model in the background.
It never waits for recording, denies a launch on accounting failure, or shows
an extra toast. Routes with no launchable provider variant are not recorded.

After the Agent returns, the plugin detects Claude/Codex quota or rate-limit
messages and wrapper `fallback:` lines. Normal results record a `completed`
outcome in the background. Exhaustion records an `exhausted` outcome and shows
one toast naming the provider and announcing handover. Once that recording
succeeds, the plugin routes the original task again and relaunches at most once,
only on a different provider. The prompt tells the replacement to continue from
the current working tree and not redo finished work. The replacement's outcome
is recorded too, but never triggers another retry.

If recording or rerouting fails, inputs are STALE, or no different provider is
available, the plugin returns the original result unchanged. Accounting and
handover never deny a launch.

This replaces the team-pacing mod's launch rewriting; do not enable both launch
routers together. Installation and disabling an existing mod remain explicit
user operations; Kairo does not modify installed plugins here.

## Host role files

```bash
kairo team roles sync [--host ID|all] [--cwd PATH] [--json]        # preview
kairo team roles sync --host claude-code --yes
kairo team roles retire [--host ID|all] --yes
```

Writes one Kairo-marked static role file per catalog role into the project, for
hosts whose agents carry a model field: `claude-code` (`.claude/agents/<name>.md`),
`codex` (`.codex/agents/<name>.toml`), `opencode` (`.opencode/agents/<name>.md`,
model as `provider/model`), `cursor` (`.cursor/agents/<name>.md`) and `gemini`
(`.gemini/agents/<name>.md`). `kimi` (no model field) and `pi` (owned by gentle-pi)
report `unsupported`. Without `--host`, only detected hosts are used; `all`
covers every host. Nothing is written without `--yes`.

Each generated agent is named `kairo-<role>`, with the role id in lowercase kebab case, for example
`kairo-explorer` for the Explorer role. When the project has an approved team, sync writes and registers agents
only for its active responsibilities (the team's roles plus your own roles in `.kairo/roles.json`); any other role with a route is reported as
`inactive` and gets no file. The `launchability` rows of `kairo team default --json` carry each responsibility's launch state as `state` (`launchable`, `registered`, `unregistered`, `not-a-responsibility`). Legacy unprefixed files (for example `explorer.md`) still resolve to
the role where an earlier sync registered them, and `roles retire` still removes them. Transports
(`kairo-claude`, `kairo-codex` and the like) are never role names. With `--yes`, sync also registers the name of every file it wrote, and of every unchanged
file that carries its own Kairo marker, as an `agents` entry of the role in `.kairo/roles.json` (the entries
`roles init` writes; existing entries are kept and a second run changes nothing). Only then does `kairo team
route --agent NAME` resolve that name, and launch governance, task authorship and the reviewer snapshot treat it
as that role. A same-named file sync did not generate (no marker, or a marker for another role) is kept as is,
is reported as `skip-foreign` with a `foreign file` reason, and is not registered, so the name stays unknown. If
another role already claims the name, sync reports `name-conflict` for the role, names the current owner, and
writes no file for it. If `.kairo/roles.json` is invalid, sync does not rewrite it and reports why the names
could not be registered. `roles retire --yes` removes the registrations of the files it removes.

The gentle-ai actors `review-risk`, `review-resilience`, `review-readability`,
`review-reliability`, `review-refuter`, `jd-judge-a`, `jd-judge-b` and
`jd-fix-agent` are excluded from init and sync. Sync reports `skipped` with
`owned by gentle-ai`; `team route --agent NAME` returns `NOT_ROUTED` with that
reason so launch hooks leave the original actor unchanged.

Work aliases include `team-builder` and `team-builder-codex` (Builder),
`team-test-runner` (Test Runner), `team-explorer` (Explorer), and `kairo-deliverer`
(Deliverer). The Deliverer catalog role activates in a git repository with a
remote; it commits, pushes and opens the PR the parent authorized, never edits
files, and routes to a light-tier model. It follows the gentle-ai delivery skills
(`work-unit-commits`, `branch-pr`, and `chained-pr` for PRs over about 400
changed lines), resolved by registry name, falling back to conventional commits
and a plain PR body when a skill is missing. `odd-worker` follows
Builder when it has no separate approved assignment. Backend and Frontend
Builder follow Builder when needed; a generic Builder launch uses the first
approved split Builder when no generic Builder assignment exists.
Every generated agent and wrapper includes short context guidance: use
CodeGraph, Engram, Graphify and RTK-filtered output before broad reads, and
read only the needed line ranges. Wrappers still forward task bytes unchanged.

Picks come from the read-only `team route` logic per role (roles outside the
approved team follow their base role); a STALE route falls back to the approved
assignment, and each file reports its `source` (`route` or `approved-fallback`).
On Claude Code, sync also generates `kairo-codex`, `kairo-opencode`,
`kairo-cursor` and `kairo-gemini` agents when their respective CLIs exist, and `kairo-claude`,
the contained Claude transport (`kairo team exec --provider claude`, under the read-only and
scratch-only containment), when a `claude` CLI is on PATH. Like every owned wrapper it runs the
CLI of the managed runtime (a lost or corrupt runtime refuses the install) and is re-pinned by a
managed update. `kairo team roles sync` binds every wrapper it writes the same way, through the same
resolution (`resolveKairoCli`): a managed home gets the bound node and CLI, a legacy home with no managed
evidence keeps `kairo`, and a lost, unavailable or corrupt runtime refuses the sync with nothing written.
The bound node and CLI paths sit inside the wrapper's single-quoted `sh -c` body. `roles sync`, the Claude kit and
the managed update bind them through one helper: each path is one double-quoted word with backslash, double quote,
dollar and backtick escaped, and an apostrophe is escaped for the outer string as `'\''`, so a path with a space or any of
these characters reaches the shell as exactly one argument with its exact bytes. Only a control character (newline,
carriage return, NUL) cannot be written: it is refused with "The bound runtime path cannot be written into the Claude kit
safely: PATH" and no file is written. It is a transport, not a role: it opens no delivery path, so `git push` and `gh pr`
delivery commands stay denied for it exactly as for the other wrappers.
OpenCode also gets `kairo-opencode-go` and `kairo-opencode-zen` bridges for
its distinct routing identities; Cursor requires `cursor-agent`, not an unrelated
`agent` executable.
These marked agents use Haiku only as the Bash launcher: the actual task runs
through `kairo team exec` on the concrete model selected for that launch.
They take provider, model and optional effort from `route.provider`, `route.model`
and `route.effort`, or standalone task metadata (`kairo-provider:`, `kairo-model:`,
`kairo-effort:`). Missing provider/model metadata requires a matching-provider
`ROUTED` result; conflicts or unavailable routes stop execution. They remove only
the metadata lines and pipe the remaining task unchanged to exec, returning its
output unchanged. Missing effort remains unset, never a fixed delegated default.
Codex TOML rendering also preserves `pick.effort` as `model_reasoning_effort` when
supplied. Current role-pick collection does not carry effort from routes yet.
A non-native role pick reports `needs-wrapper` with its wrapper target when
available. Other hosts retain their existing native files and wrapper limits.

Existing files without the Kairo marker, and symlinks, are never
touched (`skip-foreign`); updating a marked file first keeps a
`<path>.kairo-backup.<stamp>` copy. `retire` removes only marked files.

## Project roles

Each project has one role catalog: Kairo's 14 built-in roles, gentle-ai's workflow
roles (`odd-*`, `review-*`, `jd-*`; each inherits capabilities and quality tier from
the Kairo role named in its `sourceRole`), and your own roles from
`<project>/.kairo/roles.json`. There is no limit on role count.

```json
{
  "roles": [
    {
      "id": "Data Wrangler",
      "description": "Cleans and reshapes datasets",
      "capabilities": ["coding", "terminalExecution"],
      "qualityFloor": "standard",
      "agents": ["team-data"]
    },
    { "id": "Reviewer", "qualityFloor": 0.8, "agents": ["team-reviewer"] }
  ]
}
```

Fields: `id`, `description` and `capabilities` (new roles; one of `reasoning`, `coding`,
`terminalExecution`, `softwareExecution`, `instructionFollowing`, `agenticExecution`,
`responseTime`); `qualityFloor` (a tier `light`/`standard`/`demanding` or a number 0-1);
`agents` (plain names or `{ "name": "team-builder-codex", "adapterId": "codex" }` objects, for launch hooks); `extends` (copy tier,
volume and flags from an existing role). Reusing an existing id (second entry) overrides
that role's capabilities, floor or agents. An invalid file is ignored as a whole: built-in
and gentle-ai roles stay and the problems are reported with their field path. Duplicate
agent names keep the first role.

### Provider-specific agents

Plain names keep their existing role lookup behavior. Use objects to declare
which already-existing agent runs that role on each provider:

```json
{
  "roles": [{
    "id": "Builder",
    "agents": [
      "legacy-builder",
      { "name": "team-builder", "adapterId": "claude" },
      { "name": "team-builder-codex", "adapterId": "codex" }
    ]
  }]
}
```

Both `name` and `adapterId` must be non-empty strings. If multiple variants claim
the same provider, the first wins and the catalog reports a warning. A duplicate
name claimed by another role cannot become this role's launch target.

## CLI commands

| Command | Description |
|---|---|
| `kairo` | Primary — short and direct |
| `kairo-runtime` | Descriptive alias |
| `harness` | Legacy alias (prefer `kairo`) |
| `agentic-harness` | Legacy descriptive alias |

```bash
kairo --version
kairo
kairo --dry-run
kairo setup
kairo setup --dry-run
kairo setup --agents all
kairo install --agents cursor,codex --yes
kairo status
kairo status --json
kairo connections
kairo connections --json
kairo control-plane --json
kairo fleet
kairo fleet --json
kairo fleet models
kairo fleet models --profile
kairo fleet configure
kairo fleet configure --yes
kairo fleet configure --codex-model gpt-5.6-sol --yes
kairo fleet configure --from gentle --platforms claude,opencode
kairo fleet set --platform opencode --agent sdd-apply --model opencode-go/deepseek-v4-pro
kairo fleet set --platform opencode --agent sdd-apply --model opencode-go/deepseek-v4-pro --yes
kairo mcp
kairo mcp --workspace-bound --cwd <abs>
kairo mcp install
kairo mcp install --yes
kairo adapters
kairo adapters --json
kairo sync
kairo sync --dry-run
kairo sync --dry-run --json
kairo policy
kairo policy --json
kairo policy set profile safe
kairo policy reset
kairo install
kairo install --agents all
kairo install --agents cursor,codex --components orchestrator,sdd-core
kairo doctor
kairo doctor --json
kairo orchestrator --json
kairo architect --task "Design duplicate-payment protection"
kairo plans list
kairo plans show <taskId>
kairo plans approve <taskId>
kairo plans reject <taskId>
kairo plans execute <taskId> --role <role> [--confirm]
kairo plans cancel <taskId>
kairo plans result <taskId>
kairo intelligence status
kairo intelligence models
kairo intelligence context --json
kairo intelligence route --task "explain architecture"
kairo intelligence ask --prompt "Summarize project risks" --json
kairo intelligence aptitude-plan [--json] [--roles A,B] [--providers a,b] [--absolute-timeout-ms N] [--max-output-bytes N] [--authorization request|request-stage-2 [--snapshot DIGEST]]   # dry run, never invokes a model; adaptive qualification planner: reuses own evidence (QUALIFIED/NOT_QUALIFIED/PENDING_QUALIFICATION), prints criteria, fingerprint and limits; planning is not authorization; --providers is an experiment scope for this one plan (never persisted, never names a model, no stage 2 planned); --absolute-timeout-ms and --max-output-bytes (strict positive integers) bind the owner-approved grant limits into the plan: they set limits.absoluteTimeoutMs/maxOutputBytes values, enter the plan fingerprint and the --authorization request binding (grantLimits), and aptitude-run (which takes the same flags, so the fresh plan is recomputed identically, like --providers) refuses before any call a grant whose absoluteTimeoutMs, maxOutputBytes or maxCalls differs from them or is missing; without the flags the values stay null, the fingerprint is unchanged and grants keep their previous checks; the byte bound covers the captured transcript, or for Builder and Test Runner the captured provider events, and is not a cap on what the provider generates; the default plan skips roles whose catalog is `available` (Researcher: plan it with --roles Researcher; Change Verifier has no role-specific probe and --roles reports nothing to plan); request-stage-2 continues from the stage-1 snapshot (--snapshot, from the stage-1 run report) and refuses after a material change
# aptitude evidence identity: every new row stores requestedModelId, servedModelId (null unless the provider CLI itself confirmed it; never copied from the requested id), identitySource, identityConfidence, provider, adapterVersion, probeId and probeVersion; historical rows are never backfilled; a pass whose served model is unconfirmed or differs from the requested one is PENDING_QUALIFICATION (identity_unconfirmed / identity_mismatch), never QUALIFIED; a new row also records `identityCondition` (the adapter's declared served-identity `source` and `version`, plus the probe contract digest in force) so a later plan can tell whether another probe could bring new identity information
# aptitude attempt-aware planning (T46): the plan keeps capability uncertainty, identity uncertainty, acquired evidence and expected new information apart (`information` per candidate). A pass with an unconfirmed served model keeps its state but is pending identity reconciliation (`identityReconciliation`): the same probe is not planned again for that model (excluded `identity_reconciliation_pending`, scoring terms untouched, no penalty and no model-name rule) while the adapter's declared capability (`servedIdentity` in the provider policy: `source` and `version`), the adapter version and the probe contract digest equal those recorded on the row; a changed declaration, adapter version or contract re-opens it. An adapter whose policy declares no source (`source: null`) can never confirm a pass, so no model of it can reach QUALIFIED: the plan reports a derived, never persisted blocker `{ scope: "adapter", adapterId, code: "identity_mechanism_unavailable", affectedCandidates, resolution }`, excludes its open candidates (`adapter_identity_blocked`), does not promote other candidates of it to use the budget, leaves other adapters and historical QUALIFIED rows untouched, folds the declarations and blockers into the fingerprint, prints the blocker and the request to resolve it before planning more probes, and makes `--authorization request` and `aptitude-run` refuse when nothing else is planned
kairo intelligence aptitude-plan --offline [--json] [--roles A,B] [--providers a,b]   # plans from the routing inputs already persisted for the repository (a copied routing-input-cache.json, read through the same cache reader as team route, older copies accepted and reported as stale): no network, no provider call, no refresh, no write; adds `offline` (source, cachePath, generatedAt, ageMs, cacheState, refreshed false, network "none", providerCalls "none"; an observation, never current availability) and `coverage` (providers claude and codex with their cached candidates, eligibility, served-identity source and blocker; the nine official seats; the on-demand roles Execution Coordinator, Frontier Authority, Delivery Coordinator, Researcher and Change Verifier; the advisory Master per host, aptitude not measured; per role the risk class from its permission and cell and the evidence it requires by risk, `evidencePolicy.final: false` until the evidence policy is decided); refused with --authorization and on aptitude-run; neither block enters the fingerprint; exit 1 with no write when no usable cache exists
kairo intelligence aptitude-run --authorization '<JSON>' [--roles A,B] [--read-only-roles] [--providers a,b] [--absolute-timeout-ms N] [--max-output-bytes N]   # checks every grant (identity and billing through the strict subscription bridge) before any discovery, recomputes the plan (exact binding and call cap), refuses a plan whose blocker leaves zero calls, runs each planned call through the production invoke bridge (a real provider call on the subscription) and persists the evidence; stage 2 needs the stage-1 snapshot binding
kairo aa-key status [--json]               # Artificial Analysis key: source and whether set; never the key
printf '%s\n' "$KEY" | kairo aa-key set   # add or replace; reads stdin or a hidden prompt, never an argument
kairo aa-key check [--json]                # the only command that calls the network; explains each failure
kairo aa-key remove                        # delete the stored key file
kairo openrouter-key status [--json]        # key presence and cache-only snapshot health; never the key
printf '%s\n' "$KEY" | kairo openrouter-key set # stdin or hidden prompt; never an argument
kairo openrouter-key check [--json]         # one GET /api/v1/benchmarks?max_results=1
kairo openrouter-key remove                 # safely delete the stored benchmark key
# Cloud (OpenRouter/free) only after explicit consent + confirm:
# OPENROUTER_API_KEY=... kairo intelligence ask --prompt "..." --cloud-consent --yes
kairo update   # update the Kairo CLI from npm (--yes applies)
kairo detect
kairo components
kairo components validate
kairo components init <id> --label "<label>"
kairo components pack <id> --out <file>    # advanced
kairo components import <file>             # advanced
kairo components configure sdd-core [--overwrite-conflicts] [--dry-run|--yes]
kairo components adopt sdd-core [--agents <list>] [--dry-run|--yes]
kairo components diff sdd-core [--agents <list>] [--json]
kairo components verify sdd-core [--json]
kairo components rollback sdd-core --receipt <id> [--dry-run|--yes]
kairo components retire sdd-core (--dry-run|--yes) [--json]   # stop managing sdd-core in an existing install
kairo backups
kairo history
kairo history --command sync --action repaired
kairo history last --json
kairo report
kairo report --json
kairo report --out ./diagnostics.txt
kairo rollback --to <snapshot> [--apply]
kairo uninstall
kairo install --scope=workspace   # opt-in / legacy
```

`components retire` takes only `--dry-run`, `--yes` and `--json` (plus `--cwd`). Any other option (for example `--agents`, `--adapters`, `--components`, `--receipt`) is refused with an error naming it, and nothing is changed. With `--dry-run` and `--yes` together, `--dry-run` wins.

`kairo aa-key check` and the model reader use only the documented free endpoint,
`https://artificialanalysis.ai/api/v2/language/models/free`. The free limit is 100 requests per 24 hours. A local
snapshot younger than 6 hours is reused without a request. After a failed request no new request is made for
1 hour, and the cached snapshot (or `unknown` when there is none) is returned with the same error text. The free
endpoint carries no per-benchmark scores, so those fields stay empty.

`kairo openrouter-key` manages a personal benchmark-only credential at
`~/.harness/secrets/openrouter.key`; `OPENROUTER_BENCHMARKS_API_KEY` takes precedence.
The stored key is never used for inference. Check and refresh requests go only to
`https://openrouter.ai/api/v1/benchmarks`, with Bearer authorization and no redirects.
Limits: 30 requests per minute per key and 500 per day per account, shared with other
consumers and explicit checks. Refreshes reuse a 24-hour snapshot and pause for 1 hour
after failure. If persistence fails, fetched rows remain available and the process retains
the freshness or failure pause, reporting `snapshot_write_failed`.
Status never refreshes or writes: text includes snapshot state (`fresh`, `stale`, or
`absent`), age, row count, and last failure class. JSON adds `snapshot.state`,
`snapshot.ageMs` (nullable), `snapshot.rowCount`, and `snapshot.lastError` (nullable).
Preview and read-only team actions read cache only, without requests or writes.
Source: OpenRouter Benchmarks, openrouter.ai/rankings. Each row retains its upstream
`source`. See [OpenRouter benchmark safeguards and storage](openrouter-benchmarks.md).

MCP details: [docs/mcp.md](mcp.md).

Legacy CLI aliases (backward compatible): `harness`, `agentic-harness`, `sgs-harness`, `harness-sgs`

`kairo help` lists commands and JSON support; longer examples live in this README.

To try locally from this repo:

```bash
node ./bin/kairo.js setup --dry-run
node ./bin/kairo.js status
node ./bin/kairo.js connections --json
node ./bin/kairo.js fleet --json
node ./bin/kairo.js sync --dry-run
node ./bin/kairo.js adapters --json
node ./bin/kairo.js install --dry-run
```

## Status line

`kairo statusline` is the Claude Code status line. Claude Code pipes its status JSON on stdin; the command prints one line with each fact once:

```text
model (effort) · Context N% · Claude 5h N% · week N% · Codex 5h N% · week N% · role - model - provider, role - model - provider +N more
```

- Percentages are quota or context left. Claude numbers come from the stdin JSON; Codex numbers come from Kairo's cached quota data (the same source as `kairo team pacing`).
- The running segment appears only while delegated work runs (the data of `kairo team running`). It shows at most two items, then `+N more`.
- Codex quota caches are fresh for two minutes. Older data still shows its last known percentages with their age, for example `Codex 5h 65% (4m ago)` or `(3h ago)`, and triggers a background refresh that replaces it with real data on a later render. A window whose reset time already passed shows `reset` instead of its old percentage, for example `Codex 5h reset · week 72% (1h ago)`, and also triggers the refresh. `Codex quota unavailable (missing or stale)` appears only when no Codex data has ever been cached.
- The command never probes a provider or refreshes caches, finishes well under 300 ms, and omits other facts it cannot read. Malformed input prints `Kairo` and exits 0.
- After printing, it records the Claude `rate_limits` windows (only those with a future `resets_at`) in the usage samples with source `claude-statusline`, the original observation time, a validity limit of 30 minutes or the reset, and an unknown account. It skips an unchanged percent under 60 seconds old, never throws, and gives up after a short bounded wait, so the line is unchanged when the store is unwritable.
- Set it in Claude Code settings: `"statusLine": {"type": "command", "command": "kairo statusline"}`.

## Continue in a fresh session

`kairo continue [--feature NAME] [--host claude|codex|gentle-shell] [--model MODEL] [--print] [--cwd PATH]` restarts work from the latest checkpoint. It never closes or kills the current session.

- Feature document: the `odd/tasks/*.md` whose header `Branch:` matches the current git branch, else the most recently modified document with an unfinished task. `--feature NAME` overrides. No document exits 1 with one line.
- Next task: the first unfinished line under `## Tasks` (`- [ ] ...` or a `- T...` line without done, complete or closed).
- Checkpoint: a Markdown file under `~/.harness/sessions/<project key>/checkpoints/<feature>.md` (feature document, next task, branch, last commit, uncommitted file count, timestamp), plus a best-effort `engram save` under topic `odd/<feature>/checkpoint`. An Engram failure or missing binary is only a warning. Uncommitted files print one warning and the command continues.
- Manual and automatic checkpoints copy the last explicit entries under `## Log` from these optional third-level headings: `### Effective state`, `### Standing decisions`, `### Evidence`, `### Blockers`, `### Next operation`, and `### Pending authorizations`. Record only information safe to mirror to Engram. A checkpoint records context; it does not grant authorization.
- Model: before the launch the session model is resolved and validated by the billing policy, then passed explicitly as `--model MODEL`. `--model MODEL` names it explicitly (for example `kairo continue --model claude-sonnet-5-5`); without it, Claude uses `ANTHROPIC_MODEL`, else the Claude settings `model` (project local, project, user), through the alias remaps of the billing policy, and Codex uses the Codex config `model`, else the account catalog default, listed in the account catalog. An unresolvable or blocked model (for example `--model fable` or an unrecognized id) prints `kairo continue: launch refused: ...`, starts nothing and exits 1; pass an included model with `--model` and run it again. Another model is never chosen in its place. `--model` without a value is refused before anything runs.
- Launch: `claude` or `codex` starts with `--model MODEL` and the resume prompt as its positional argument, stdio inherited, in the project root, and `kairo continue` exits with the child's code. The default host is the active host, else `claude`. For `gentle-shell` (and `pi`, `opencode`) the positional prompt is unverified, so the prompt is printed with an instruction line instead.
- `--print` prints the resume prompt and launches nothing; so does a non-TTY stdout.

## Install scopes

| Scope | Default for | Behavior |
|---|---|---|
| `agent-global` | `setup`, `install`, `doctor`, `status`, `uninstall` | Kairo adapter integration and managed-state operations. Configuration writes use managed sections and `~/.harness` state. No project folders. |
| `workspace` | `init` only (opt-in/legacy) | Explicit `--scope=workspace`. Copies `repo-template/` into the current repo. |

Bare `kairo` only prints the terminal UI retirement notice. `kairo update` previews
updating the CLI from npm; `--yes` applies it. Agent configuration methodology,
workflow, review, skills, and memory remain gentle-ai's responsibility.

### Architecture plans

`kairo architect` runs the subscription-authenticated Codex CLI in read-only,
ephemeral mode. It supplies a bounded context pack from Kairo's existing compiler,
including applicable `AGENTS.md` governance while excluding private files and broad
repository dumps. Kairo captures the final plan and writes the Git-owned handoff to
`.ai/tasks/<taskId>/`:

```text
task.md       Original task
plan.md       Codex architecture plan
status.json   Digests, base HEAD, state, and decision evidence
execution.json Reserved Claude run linkage after explicit execution
```

Plans start as `awaiting_approval`. Approval and rejection are explicit; both
refuse changed artifacts or a different Git `HEAD`.
Identical requests reuse an awaiting plan or a draft held by a live process;
an interrupted orphan draft is failed and replaced after stale-lock recovery. The
request identity includes canonical project root, Git `HEAD`, normalized task, and model.

```bash
kairo architect --task "Refactor authentication boundaries"
kairo plans approve <taskId>
```

```bash
kairo plans execute <taskId> --role <role>            # read-only preview
kairo plans execute <taskId> --role <role> --confirm  # execute the previewed target
kairo plans cancel <taskId>
kairo plans result <taskId>
```

`--role` is required (PROJECT TEAM is the sole authority). The preview picks the
most under-served model among every qualified, executable model of every available
provider, proportional to quota headroom and respecting the role's quality floor
(`distribution` in the preview explains targets, actuals and the choice). Without `--confirm`,
`execute` only prints the preview; with `--confirm` it fails with
`Cannot execute "<taskId>": <reason>` when the preview has no confirmation target.
On execution Kairo revalidates the plan digests, Git `HEAD`, and the working-tree fingerprint
captured at approval, then starts a detached Claude run. Claude must report
first-party `claude.ai` subscription authentication; API-key and alternate-cloud
credentials are stripped, and the new flow uses `--permission-mode auto` with no
permission bypass flags.
OpenCode execution remains unavailable until Kairo can verify `opencode-go/*` and
that server-side **Use balance** is disabled.

### Retired terminal UI

The standalone Ratatui UI and Pi host were retired. Bare `kairo` prints:

```text
The terminal UI was retired. Use `kairo status` or `kairo setup`.
```

Bare `kairo` exits 0. `kairo host`, `kairo shell`, `kairo ui`, `kairo start`,
`kairo resume`, `kairo list`, and `kairo conversation` print the same line and
exit 1. They never launch a UI.

### `kairo` / `kairo setup`

Bare `kairo` prints the retirement notice above. Plain `kairo setup` (no `--yes`,
`--confirm`, `--dry-run`, `--json`, `--adapters` or `--components`) behaves by where it runs:

- **On a terminal** it is a guided four-step flow: Detect (each host's executable,
  configuration and authentication as separate facts, plus the provider list), Configure
  (the integrations to set up, defaulting to the hosts whose executable was found; a host with
  only a configuration directory is listed as such and never preselected, and the
  optional Artificial Analysis key), Review and apply (the same plan as `--dry-run`, then one
  confirmation), and Verify (the doctor result, the capabilities available now and one next
  command). Cancelling or interrupting before the confirmation applies and stores nothing,
  including the key. See [Getting started](getting-started.md).
- **Off a terminal** it is a read-only preview that asks nothing and changes nothing: the
  same Detect facts, analysts (only inside a Git repository), approved-team state, ordered steps and the next command.

What setup runs on your machine depends on the path.

- **Detect** (the guided Detect step, and the detection pass of the off-terminal preview and of `--dry-run`) runs, for
  each provider whose executable was found on PATH, the version command and the sign-in status command, concurrently,
  with the provider status timeout of 10 seconds per command (worst case about 20 seconds). For a signed-in Codex it
  also runs `codex app-server` to read the model catalog. The off-terminal preview and `--dry-run` read provider state
  more than once per run (the detect facts and the provider inventory), so each of these commands, including
  `codex app-server`, can run more than once in a single setup run.
- **Team analyst discovery** runs in the off-terminal preview and in `--dry-run` only inside a Git repository. It collects
  provider state and runs more commands: when the executable is installed it runs the Claude CLI usage command in print
  mode (`claude -p /usage`, 15 second timeout), `claude auth status`, `codex app-server` (2.5 second timeout),
  `cursor-agent models`, `opencode models` and `opencode stats`, and it invokes the Pi CLI (`pi --help`, 5 second
  timeout). It also makes network requests: the Hugging Face leaderboard dataset API, and the OpenCode Go usage API when a
  credential is available. It reads Artificial Analysis data from the local cache only and makes no request to that
  service; only `team analyze --yes`, `team approve --yes` and `team rebuild --yes` refresh it, under the 6 hour reuse and
  the pause after a failed request.
- **Local Ollama check**: every run of setup that reaches the managed configuration step (`--dry-run`, and the apply of
  `--yes` or of the guided flow), as well as `kairo status`, `kairo doctor`, `kairo sync` and `kairo upgrade`, makes a
  request to `http://127.0.0.1:11434/api/tags` (2 second timeout) to list local models; it can be made more than once in
  a single run. The off-terminal preview
  without `--dry-run` does not make it. With the default address the request stays on the machine; if the
  `OLLAMA_HOST` environment variable points to another host, the request goes to that host.

A host executable may create its own files in your home when it is invoked; Kairo does not control that. Kairo does not
run the paid model-access check (`kairo team verify-access --refresh`) during setup.
When no analyst can run, setup says why (model access not verified, or no usable provider) and, for unverified
access, names `kairo team verify-access --refresh` with its potential consumption as the next step. That step makes
one model call for every model in the Claude catalog plus a sign-in check, including models that already have a
result, so the stated number is the catalog size, not the number of unverified models. Models with no evaluation data count as unverified like the others; `kairo team analysts` reports no usable provider only when no provider is installed, signed in and eligible. Setup never
calls a model and never runs that step itself. The off-terminal preview and `--dry-run` take the cause from the
analyst discovery above. The guided flow takes it from the detection facts and the cached access display. The confirmed
`--yes` run without an analyst takes it from local state only: it runs no host command, makes no analyst discovery,
no leaderboard or Artificial Analysis request and no model call, and reads the executables found on PATH and the cached
access display. Use
`--dry-run` to preview without writing Kairo's files, or `--yes` / flags to skip prompts.
Use `--dry-run` to preview without writing, or `--yes` / flags to skip prompts.
In the `[Y/n]` confirmations of `setup`, `sync` and `upgrade`, only `y` or `yes` (any letter case) or an empty
line applies; `n`, `no`, any other text, the end of input and an interrupt cancel and write nothing.
The Review step, the off-terminal preview and `--dry-run` all print the list of files and directories
the apply would touch: **will create**, **will modify** (only Kairo's managed part), **will replace**
(whole file, with its backup), **kept**, plus the files that are rewritten on every run and the
steps whose files cannot be listed in advance. Long lists are summarized per directory; add
`--verbose` (`kairo setup --dry-run --verbose`) to print every file. `--json` adds a `changes`
object to the preview report. The confirmation names the number of files that will be replaced.
A symbolic link under `~/.harness/components` is listed under **will not be written (conflict)**: setup
never writes at, through or over it, even with `--yes`. Nothing is written before the confirmation.
A component link conflict is found before the first write of the run, so nothing at all is written (not
even the components without a link, and no history line). A step that fails after writes began (for
example the SDD skills step) fails the whole setup on every path: non-zero exit code, a diagnostic
naming the operation, no success message, history action `failed` and no installation recorded in
`~/.harness/state.json`. With `--json` the failure report adds
`ok: false`, `status: "failed"`, `failed` (operation and reason) and `exitCode: 1` next to the existing
fields; the output also lists what was applied and not applied, the backups taken and the recovery. See [Kairo with an existing setup](existing-setups.md).
The Clack wizard remains in `runHarnessSetup` for programmatic use; the command line never
reaches it. Use `kairo install` for explicit non-interactive configure in CI and scripts.
Setup writes Kairo-owned `~/.harness` state and managed adapter sections — not
Gentle methodology files ([companion boundary](gentle-companion.md)).

After the agent setup, when Claude is a selected agent and `~/.claude` exists, setup
installs the Claude Code kit: the baseline responsibilities `kairo-builder`, `kairo-explorer`,
`kairo-test-repro-runner`, `kairo-reviewer`, `kairo-technical-lead` and `kairo-deliverer`, the
`kairo-<provider>` wrappers for installed providers in `~/.claude/agents/`, plus a short Kairo section in `~/.claude/CLAUDE.md`.
The kit registers only the baseline and the responsibilities a project has active (selective registration): it does not
install an agent for every role in the catalog, so no agent description is loaded for a role you do not use. The other
role agents (for example `kairo-quality-lead`, `kairo-documenter`) are written by `kairo team roles sync` for the active
responsibilities of the approved team; the kit does not write a custom responsibility of your own. Setup (preview, `--yes`, and the
change preview) shows one line per such role, `<role> has no kit agent and is not installed; run: kairo team roles sync --yes --cwd <project root> --host claude-code`
(`kairo team roles sync` alone only previews; the command names the project setup ran in and the Claude Code host, and fixes no model).
`kairo setup --json` carries the same items as `routed` (`step`, `role`, `command`, `text`; also under `changes.routed` in a preview).
Nothing is added to the output when the project has no such role. `kairo-architect` and `kairo-test-runner` are legacy names of
`kairo-technical-lead` and `kairo-test-repro-runner`: they still resolve to those responsibilities where an earlier kit installed them, and the
kit no longer ships them. Wrappers are transports, never roles. `kairo sync` does not install kit agents: rerun `kairo setup` to receive newly added ones
between `<!-- kairo:claude-md:start -->` and `<!-- kairo:claude-md:end -->`. Only files
carrying a Kairo marker are updated (with a backup); foreign files, symlinks and
everything outside the CLAUDE.md markers are preserved. A malformed marker pair is
skipped, never repaired. A file created or changed by someone else between the
preview and the write is left as it is and reported as skipped (changed during setup).
`--dry-run` previews the kit; `--json` suppresses its summary lines.
gentle-ai actors (`review-*`, `jd-*`) are never part of the kit.

```bash
kairo
kairo --dry-run
kairo setup
kairo setup --dry-run
kairo setup --agents cursor,codex --components orchestrator,sdd-core --yes
kairo install --agents cursor,codex --yes
```

### `kairo status`

Control panel for the local ecosystem: detected vs managed agents, installed
components, check counts (ok/missing/stale/warning), backups, overall status, and the
recommended next action. Installed components expose public health
(`healthy` / `degraded` / `drifted` / `missing`).

```bash
kairo status
kairo status --json
```

`--json` prints a stable machine-readable envelope for CI, tooling, and debugging
(`ok`, `overall`, `agents`, `components`, `componentHealth`, `checks`, `backups`,
`nextAction`, `cliVersion`). Human text remains the default. Exit code is non-zero when
`overall` is not `ok`.

### `kairo control-plane`

Atomic IDE panel report (`kairo.control-plane/v1`): work snapshot + Gentle
workflow + team + attention. Gentle workflow is a passthrough of
`gentle-ai.review-integration/v2` — see [Gentle companion boundary](gentle-companion.md).

```bash
kairo control-plane --json
```

### `kairo sync`

Primary convergence command. Detects managed state, repairs drift with the same
safe engine as `update` (managed content only, backups before config changes,
user content preserved), then prints a status summary.

```bash
kairo sync
kairo sync --dry-run
kairo sync --dry-run --json
```

- No state → recommends `kairo setup`, writes nothing.
- Already OK → writes nothing.
- Drift/missing/stale → repairs, then shows status.
- Writes **Kairo-owned** managed sections and `~/.harness` only — not Gentle
  `.gentle-ai/` files, review inventory, or SDD change documents
  ([companion boundary](gentle-companion.md)).
- `--json` uses the same stable envelope as `status`, plus sync fields
  (`action`, `wrote`, planned/applied repairs when present).
- With `sdd-core` selected, `--dry-run` lists the pending SDD operations: the counts per action (create, update,
  conflict kept, unchanged) and, per file that is not unchanged, its home-relative path and action (`--json`: `sdd`
  with `summary`, `files` and `conflicts`). It also names the records the applied run writes (`--json`:
  `records`): `~/.harness/state.json`, `~/.harness/history.jsonl`, the SDD receipt and its backups, and the
  harness backups. `--yes` reports the same shape for what it did (created, updated, kept by conflict) and
  names the receipt it wrote. Exit codes are unchanged.
- An existing SDD file that cannot be installed or updated because of a conflict (a file you created or edited)
  is kept byte for byte and reported by `install`, `setup`, `sync` and `upgrade`: the warning names each
  file, says it was kept unmodified, and names the two commands to inspect or resolve it,
  `kairo components verify sdd-core` and `kairo components configure sdd-core --overwrite-conflicts` (which
  replaces them after a backup). `kairo diff` lists the pending SDD operations as planned changes too.
- A component file, a directory on its way or the components directory that is a symbolic link makes the
  sync **fail**: the preflight finds it before the first write, so nothing is written (no component, no
  configuration, no backup, no state), the exit code is non-zero, no success line is printed, the output names
  the component, the link path and the manual resolution, the history records `action: failed` with the
  operation `component files`, and `--json` adds `ok: false`, `status: "failed"`, `failed` and the backups of
  the run under `backupsOfRun` (the envelope field `backups` stays the numeric count of snapshots). `--yes`
  accepts permitted changes only: it never overwrites or follows a link. In an interactive run no
  confirmation is asked when a link conflict exists, and the preflight summary printed before the apply states
  the conflict instead of saying that nothing is planned. The residual race between the last check and the
  rename is documented in [existing-setups.md](existing-setups.md); there is no absolute protection against
  concurrent changes by the same user.
- `kairo upgrade --yes` behaves the same way for a linked component (failed result, non-zero exit,
  no `Applied upgrade` line, history `failed`); `--json` prints the failure report with `ok: false`,
  `status: "failed"` and `failed`.
- `kairo upgrade` prints the `npx` command that runs `setup` for the version to converge on. It uses `@latest`
  when the registry latest is the same as or newer than the running version, and the exact running version
  (`@<version>`) when the registry latest is older, or when it is unknown and the running version is a
  prerelease. Setup also installs the Claude Code kit (agents and command), which upgrade and sync do not install.
- A write that throws after the apply started (for example `EACCES` on a managed configuration file) in `setup`,
  `upgrade --yes` or `sync --yes` is reported like any other failed step: exit code 1, the failed step with the
  original error code and path, what was applied and what was not, the backups taken with their paths, and the
  recovery commands. The run is recorded as `failed`, nothing is rolled back, and running the command again after
  the cause is fixed converges. For the adapter that failed, and for the managed state file, each target file is listed as written (the file holds the
  planned content), not written, or possibly partial when its content cannot be verified. If the history entry itself
  cannot be written, the report is still printed, followed by one line saying so.
- `kairo update` remains as a technical alias.

### `kairo history`

Read-only audit log of managed operations under `~/.harness/history.jsonl`.
Use it to investigate what Kairo Runtime applied without parsing JSONL manually.

```bash
kairo history
kairo history --command sync
kairo history --action repaired --limit 10
kairo history last
kairo history last --json
kairo history last --command sync
```

- Filters: `--command`, `--action`, `--limit` (combine before limiting).
- `history last` prints the most recent matching event; exit 0 when empty.
- Queries never write to `~/.harness`.

### `kairo report`

Read-only local diagnostics bundle for support and debugging. Combines status,
policy, adapters, diff/drift preview, and recent history without modifying
`~/.harness` or agent configs.

```bash
kairo report
kairo report --json
kairo report --out ./diagnostics.txt
kairo report --limit 10
```

- Default stdout is human-readable; `--json` is stable for CI.
- `--out <file>` writes only to the path you specify (text or JSON per flags).
- `--limit <n>` controls history events included (default 20).
- Corrupt `history.jsonl` lines appear as warnings; valid events still display.
- No telemetry and no full config contents — paths, states, and summaries only.

### `kairo policy`

Optional local operation preferences under `~/.harness/policy.json`. Use this
when your team wants consistent apply/preflight defaults without repeating CLI
flags on every `setup`, `sync`, or `upgrade`.

```bash
kairo policy
kairo policy --json
kairo policy set profile ci
kairo policy set preflight true
kairo policy set agents detected
kairo policy set components orchestrator,sdd-core
kairo policy reset
```

Profiles:

| Profile | Behavior |
|---|---|
| `safe` | Preflight on; interactive terminal prompts before apply (default). |
| `ci` | Preflight on; non-interactive apply allowed via policy (`applyMode: confirm`). |
| `fast` | Same as `ci` — preflight on, confirmation via policy instead of a prompt. |

Precedence: **CLI flags > policy file > internal defaults**. Without a policy
file, behavior matches 0.18.0. `policy reset` deletes only `policy.json`; it
does not touch `state.json`, managed adapters, or installed components.

Keys: `profile`, `applyMode` (`prompt` \| `confirm`), `preflight`, `agents`
(`detected`, `all`, or a comma-separated list), `components`.

Visibility (0.20.0+): `kairo status`, `kairo explain`, and apply preflight on
`setup`/`sync`/`upgrade` show the effective policy and consent source (`cli`,
`policy`, `interactive`, or `none`). `status --json` includes a stable `policy`
field.

### `kairo install` (agent-global)

Non-interactive configure. Same engine as `setup`.

```bash
kairo install --dry-run   # preview the plan, writes nothing
kairo install             # apply
kairo install --agents cursor,claude
```

Components: without `--components` or `--no-default-components`, `install` and `setup` keep the components of an
existing install exactly as saved in `~/.harness/state.json` (nothing added, nothing removed, `sdd-core` stays retired
if it was retired) and the output names them. The catalog defaults apply only on a new install; an explicit selection
is honored as given.

What it does:

- Detects local agents: `cursor`, `codex`, `opencode`, `claude`. If none are
  detected, it targets all supported agents.
- Installs the orchestrator/conductor contract to `~/.harness/core/`.
- Adds a managed marker section to each agent config
  (for example `~/.cursor/AGENTS.md`):

```md
<!-- harness:managed:start -->
...managed content, refreshed by kairo sync...
<!-- harness:managed:end -->
```

- Everything outside the markers is user-owned and always preserved.
- Before modifying any existing config it snapshots the file to
  `~/.harness/backups/<timestamp>/`.
- Records everything in `~/.harness/state.json`.
- Set `HARNESS_HOME=/some/dir` to redirect the whole managed root (useful for
  testing and sandboxed environments).

### `kairo update` (agent-global)

Technical/compatibility alias for the repair engine used by `sync`. Prefer
`kairo sync` for day-to-day use. Requires an existing `~/.harness/state.json`.

### `kairo doctor` (agent-global)

Reports installed agents, managed state, backups, and missing configs.
Exits non-zero when managed state or a tracked config is missing.

```bash
kairo doctor
kairo doctor --json
```

`--json` uses the same stable control-plane envelope as `status`, including the
detailed `checks` array.

Component paths are inspected without following links. A component file, a directory on its way or the
components directory that is a symbolic link is never reported healthy: the check status is `CONFLICT`
(the link stands where Kairo would write, pointing inside `~/.harness` or to nothing) or `UNSAFE_TARGET`
(the link points outside `~/.harness`), the component is listed under the same label in `componentHealth`,
`ok` is false and the exit code is non-zero (`kairo status` reports `overall: failed`). The message names
the link path and the manual resolution (remove or replace the link by hand), never the content of the
target. When a directory above the component files is the link, every component below it carries the label.
The link checks are read-only, read no file content and make no network call.

The report ends with a static context diagnosis: the instruction files a host
could load (with byte sizes), duplicated blocks across them, MCP server names
and scope, and recommendations. It is a static estimate from files on disk, not
real processed tokens or loaded tools, and it never changes the exit code. With
`--json` it is the single key `contextDiagnosis`. See
[context-diagnosis.md](context-diagnosis.md).

### `kairo uninstall` (agent-global)

Removes managed sections from agent configs (with a fresh backup first),
deletes `~/.harness/state.json` and `~/.harness/core/`. Backups are preserved.


### Effective launch record and `kairo team launches`

Selecting a model before a launch and the assignment a launch really received are
different facts, and Kairo records them separately in the `kairo.effective-launch/v1`
record. It has four identities that are never merged:

- `recommended`: the model the selector recommended before the launch (`provider`,
  `modelId`, `reasonCode`, `evidenceRefs`). It is a plan, never the executed model.
- `requested`: the model asked for after quota and availability policy (`provider`,
  `modelId`, `alias`, `resolvedAliasVersion`, `reassignment`). An alias is kept as
  requested and `resolvedAliasVersion` records the version the process reported for it, or
  `null`. `reassignment` is `null` or `{from, to, reasonCode, tier, provenance}` with
  `reasonCode` one of `pacing_downgrade`, `provider_handover_exhausted`,
  `provider_handover_error`, `explicit_model_overrode` (declared or inferred) or, for a
  `route_declared` reassignment, the route substitution's `cause` (`independent_review`,
  `tier_band`, `distribution_rotation`, `availability_fallback`, `quota_reroute`,
  `admission`, `quota_phase`, `manual_pick`), and `provenance` one of
  `hook_declared` (the launcher declared it), `inferred_from_trace` (the core inferred it from
  the trace row: for example a recommended opus family model, the `sonnet` alias requested and
  the Claude tier CONSERVE or CRITICAL at launch), `core_recorded` (the core wrote a
  `team exec` capacity switch itself) or `route_declared` (the route itself declared a per-task
  `kairo.route-substitution/v1` replacement and the launch ran the model it selected; the
  conversation service passes it today, the host plugin does not). A difference the core cannot
  explain stays `null`.
- `reported`: `{ids, sources}`, the models the launched process reported about itself.
  For host subagents the only source is `message` (the `message.model` of the subagent
  transcript); an id read from the ledger without a recorded source has source `unspecified`.
- `served`: always `{id: null, ...}` today. No reliable source of the served model exists
  for host subagents or for Codex (`team exec` records `confirmedModel: null` on purpose).

`identity.status` (`matched`, `mismatch`, `unverified`) compares **requested** with
**reported** only. The recommendation never takes part, so a quota reassignment (recommended
opus, requested sonnet, reported `claude-sonnet-5-5`) reads `matched` with the warning
`recommended_ne_requested`, never `mismatch`. A real mismatch (requested `sonnet`, reported
another family) reads `mismatch` with `requested_ne_reported`. A client-reported model is a
declared consistency check, not a cryptographic attestation. Warnings come from a fixed
list (`recommended_ne_requested`, `requested_ne_reported`, `host_bootstrap_alias`,
`reassignment_inferred`) with fixed texts.

`selectionMode` is `kairo_selector` (Kairo chose a concrete model), `host_bootstrap_alias` (the
host still resolves a Claude alias such as `sonnet`: a bootstrap selection, not an
autonomous composition validated by Kairo) or `explicit` (a caller or the agent's own model);
it is `null` when nothing proves it. Every Claude alias dispatch recorded today is
`host_bootstrap_alias`. `outcome` joins the ledger status and the verdict by execution id
(`quality.verdict` is `pass`, `fail` or `none`). `legacy: true` marks a record built from
rows written before this record existed. Consumption is not part of the v1 record; `kairo team launches` adds a separate `consumption` summary to a launch only when a `kairo.consumption/v1` row exists for it (see below), and the field is absent otherwise.

New routing-trace rows carry the record as `launchRecord` (built from the row itself, never
for a denied launch), and the optional payload fields `selectionMode` and `reassignmentCode`
(fixed vocabularies only) are kept as hook declarations. The existing trace fields keep
their old meaning for old consumers: in a trace row `requestedModelId` and `identityStatus`
still compare the **recommendation** (`selectedModel`) with the observation, which is why
the older fields can read `mismatch` for a launch whose `launchRecord.identity` reads
`matched`. New code reads the record, not those fields.

```bash
kairo team launches [--json] [--since DURATION|ISO] [--limit N] [--role R] [--cwd PATH]
```

A read-only view: it spawns nothing, writes nothing and takes no lock. It joins the routing
trace, the launch ledger and the verdict rows by execution id (the trace id for rows the hook
wrote) and shows one compact line per launch, oldest first: `recommended -> requested
[reassignment, provenance] -> reported [source]`, then identity, selection mode, outcome and
warnings, with `legacy` for older rows. A footer states that recommended is not the executed
model, that reported is client-declared and that served is unknown unless attested. `--json`
prints the v1 records as an array. `--since` takes a duration (`90m`, `2h`, `7d`) or an ISO
timestamp, `--limit` keeps the latest N and `--role` matches the role case-insensitively.
Launches of agents outside the role catalog (role `unknown`) are listed too. Rows follow the
existing eight-day retention.

Availability: the installed Kairo and the installed host plugin do not carry the record,
the new columns or this command until the change is merged and installed. Until then the
view still reads older rows and shows them as `legacy` with the fields it can infer from
the trace. The host plugin still chooses models through aliases; that is recorded as a
bootstrap selection, not as autonomous composition.

### Passive consumption and `kairo team consumption`

```bash
kairo team consumption collect [--since DURATION|ISO] [--json] [--cwd PATH]
kairo team consumption [--json] [--since DURATION|ISO] [--limit N] [--cwd PATH]
```

Kairo records what each launch consumed in `kairo.consumption/v1` rows, appended to
`consumption.jsonl` beside the launch ledger (`~/.harness/sessions/<project-key>/`, under
`HARNESS_HOME` when set). It is passive: `collect` reads data that already exists locally (the
launch ledger, the usage samples, a Codex rollout, a Claude exec session transcript, and a Claude
subagent transcript when an exact key supplies it) and never spawns a provider or contacts a model. `collect` is the only writing
mode; it appends the missing rows (idempotent by execution id, so a second run adds nothing),
prunes rows older than the ledger's eight days, keeps the file at mode `0600` and takes a
`consumption.jsonl.lock` directory while it writes. The view without `collect` is read-only and
creates nothing. `collect` prints how many rows it added, skipped (existing or still pending)
and pruned, how they split by attribution, and how many launches had no exact join key.
`--since` limits collection to launches after that time. A launch with no recorded outcome is
left pending for six hours and is then recorded as open (`outcomeAt: null`).

Each row holds only numbers, ids, enum strings, timestamps and opaque references. It never holds a
prompt, message text, tool input or output, an email, authentication data or an absolute path;
`evidenceRef` is a file basename (for Codex, the `rollout-...-<thread id>.jsonl` name). The fields:

- `schema`, `executionId`, `provider`, `launchAt`, `outcomeAt` (or `null`), `collectedAt`.
- `durationMs` and `durationBasis`: `process_exit` (the duration a `team exec` recorded),
  `host_stop_bounded` (launch to the outcome row; `completed` means the host stopped, not that the
  worker finished) or `unknown`.
- `tokens`: `{input, output, cacheRead, cacheWrite, reasoning?}` of observed usage, or `null`.
  `tokenSource` is `observed_usage`, `estimated` or `unknown`; `measuredBy` is
  `claude_subagent_transcript`, `codex_rollout`, `claude_result_event` (reserved: no collector writes it yet) or `none`. Missing evidence
  gives `tokens: null` and source `unknown`, never `0`. Tokens are deduplicated by `message.id`:
  one API call is logged once per content block with identical usage, and summing the lines would
  count it several times. No collector produces an estimate today; one, if ever supplied, lives in a separate
  `estimatedTokens` field with `tokenSource: estimated` and is never added into `tokens`.
- `model.reported`: the model the artifact itself reported, or `null`. Nothing is attributed per
  model when the telemetry does not allow it.
- `quota`: `before` and `after` (the usage samples at or before the launch and at or after the
  outcome: provider, window, integer `remainingPercent`, `sampleAt`) and `delta`
  (`{points, window, attribution}`), the weekly window first and the 5h window when only it moved.
  `delta` is `null` for a change below one point, a rise, a quota window that rolled over, or a
  missing bracketing sample.
- `concurrency`: `overlappingLaunches` and `ids`, the other recorded launches of the same
  provider (in any project of the same home) active anywhere between the two bracketing samples.
  A launch with no recorded end counts as open for six hours.
- `attributionConfidence`: `exact` (tokens from an artifact joined by an exact id),
  `concurrent_ambiguous` (the launch finished while another overlapped and no exact artifact
  exists) or `none` (no evidence).

Attribution rule. Tokens come only from a transcript or rollout joined by an exact id. A quota
delta is attributed to a launch (`observed_quota_delta`) only when exactly one recorded launch
overlaps the bracketed span, two usage samples bracket it and the delta is at least one point;
otherwise it is `unattributed`. A quota delta is never copied into `tokens`. Honesty note: a
change in a quota snapshot is not that launch's consumption. It is the account's change between two
probes, and Kairo cannot see other usage in that span (the orchestrating session, a launch started
outside Kairo, another device). Weekly percentages move in whole 1% steps, so a small launch often
shows no delta. With concurrent launches the snapshot difference does not belong to any one agent,
which is why those rows say `concurrent_ambiguous` and list the overlapping ids. Nothing here
changes quota policy, pacing, routing or composition.

Join keys. A `team exec` Codex launch is joined by `exec.sessionRef.threadId` on the exec
outcome row, only when `threadIdState` is `captured`, to the rollout whose file name ends in that
thread id (never by time); only `token_count` records are read, and two files for one thread id
are treated as missing. Claude `team exec` captures `session_id` from its stream-json init/result
events into the same optional `exec.sessionRef` shape. Invalid or conflicting ids never become a
join key. The collector reads the exact `<session-id>.jsonl` basename in the immediate project
directories under `CLAUDE_CONFIG_DIR/projects` (otherwise `<home>/.claude/projects`), then reuses
the transcript reader and message-id deduplication. No time matching is used; missing or duplicate
transcripts keep tokens null with honest confidence. This does not alter provider argv or output.
A host subagent launch has no exact key today: the ledger and the routing
trace carry neither the agent id nor the transcript path, so its tokens are `null` and
`measuredBy` is `none`, and `collect` reports those launches as `unjoinable`. Kairo does not link
them by time proximity. A later change that records the host agent id with the launch can supply
the exact transcript to the collector. Compressed (`.jsonl.zst`) rollouts are not read.

`kairo team launches` adds `consumption` (`tokens`, `tokenSource`, `measuredBy`,
`attributionConfidence`, `quotaDelta`, `durationMs`, `durationBasis`) and a compact
`tokens in X out Y cache R/W [confidence]` fragment to a launch that has a row. A launch without a
row, and every legacy row, is shown exactly as before. The text view ends with the legend: observed
tokens come from the provider artifact joined by id; quota deltas are shown only when exactly one
launch overlaps; otherwise ambiguous; nothing here changes quota policy.

Availability: the installed Kairo and the installed host plugin do not carry this command, the
store or the `team launches` join until the change is merged and installed.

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
the reason and `fallback:` line so the orchestrator can re-delegate. The line names an
installed Claude-native Kairo agent that runs `--role` itself (for example `fallback: kairo-builder`,
or the registered name of a custom role). A role the catalog does not know, or a role with no installed
agent, prints `fallback: none` with the reason: Kairo never names an agent that is not installed and
never substitutes another role by name suffix (`Mobile Builder` does not fall back to `kairo-builder`).
The line is always present on an exhausted run, so `kairo team detect-exhaustion` still recognises it.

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


### Split test and debugging roles

The registry uses `Test Designer` and `Debugger (diagnosis)` for analysis,
and `Test Runner` and `Debugger (fix)` for execution. `Verifier` remains verification.
`Debugger (diagnosis)` establishes the cause, bounded repair plan and regression
acceptance criteria. `Debugger (fix)` consumes that handoff and uses Builder's
execution capabilities, weights and floor; it escalates an invalid or missing
plan instead of doing the lead's diagnosis. Diagnosis retains its own demanding
analysis requirements. A worker must qualify on its own execution evidence;
the lead's score never qualifies the worker, and no model is admitted by name.

Builder specializations, Explorer, Refactorer, DevOps, Deliverer and Documenter are labor.
Architect, Planner, Reviewer and Security Reviewer are analysis.

Existing stored `Tester` entries expand to Test Runner plus Test Designer;
`Debugger` entries expand to Debugger (fix) plus Debugger (diagnosis).
Strategy, pending-proposal, routing-cache and `.kairo/roles.json` readers expand
in memory only. Explicit modern assignments win over their legacy equivalents.
Old singular route requests and agent aliases target the execution half.
Reads do not rewrite stored teams; explicit team approval persists the new shape.

Frontier classification uses AA intelligence evidence, never price. The fixed
`aa-generalist-2026-10-29/v1` reference in `frontier-reference.js` contains twelve
first-party generalist coding families (OpenAI, Anthropic, Google), with one
current default/highest-effort catalog identity per family. Its nearest-rank Q3
is 54.5; ties qualify. Membership and values do not change with configured
providers, entitlement or live quota. Reference updates require a new version.
Frontier models may analyze, coordinate or verify, never perform labor.
Role qualification still uses role-weighted component percentiles and existing
absolute floors. Unpriced models remain eligible with unknown cost. AA-unmatched
models remain visible with `capability_unverified`; only validated local role
probes can qualify them. Price ranks API cost, not capability or qualification.
Formation, reform, approval and routing reuse the same class predicate; custom
roles inherit their class from `.kairo/roles.json`. Price-peer rescue below the
role floor is not allowed.

Reviewer and Security Reviewer must use a different provider than every Builder
when both providers are configured. All Builders must use one provider and
review must use the other. There is no same-provider degradation, even
when quota is scarce. Formation fails with `reviewer_independence` and its reason
when no compatible cross-provider model is available; approval and automatic
reform cannot activate a same-provider review. Runtime waits rather than bypassing
this restriction.

#### Team independence and the contract

With the contract inactive (the default: no file, a disabled file, a corrupt file,
or an enabled file read by a caller that does not declare `--admission-contract 1`)
every rule above holds exactly as written: Builders share one provider, approval
refuses a split-provider team and a Reviewer on a Builder provider, and routes of
Reviewers stay on the other provider.

With the contract active, those team-wide vetoes become per-task decisions and
nothing else moves. Formation still seats no split team and suggested teams do not
change; entitlement, capability, band and price gates and the formation errors
keep applying. Approval (`approve`, a pending proposal, and an automatic re-form
carrying an earlier override) reads the project file alone, because approval has
no hook caller, and no longer refuses a split-provider Builder team or a Reviewer
on a Builder provider. Routing reads the file together with the caller's
capability: the hook route (`team route --admission-contract 1`) needs both,
while `team exec`, the conversation service routes and the read-only `team routes`
and status views are core-owned and use the file alone, so one contract state gives
the same answer on every path. An enabled file with a hook that has not declared
the capability keeps the earlier routes and earns no admission credit. A Builder
then routes to the provider of its role; a confirmed-exhausted provider is
redirected, or the decision is `WAIT_FOR_AVAILABLE_PROVIDER` when none is left.
A linked Reviewer excludes only the providers that wrote for its task, so a Claude
Reviewer can review a Codex-written task of a Claude Builder team when one
qualifies under the shared scorer; no score is relaxed, and when none qualifies
the decision is `WAIT_FOR_INDEPENDENT_REVIEW`. An unlinked Reviewer prefers a
provider outside the Builder providers while a candidate remains, otherwise its pool
stays open; it is neither denied nor credited, and its route carries no
`independence` field. A replacement made for a Reviewer under the active contract records its independence per task (*Task-level independence* in the route section): verified only with recorded task authors, never from the Builder providers alone. The router's `admissionActive` input is supplied only by those
core callers from the one admission reader, never by a prompt, option or Agent input.

A split team approved under an active contract stays registered after `team
admission disable`. Disabling restores today's rules and never deletes or edits the
approval, so its Builder routes are blocked again under the earlier rules (All
Builders must use one provider so review can use the other; rebuild and approve the
team). `team admission disable` names that case on stderr (and adds a `splitTeam`
field to `--json`) and advises `kairo team rebuild`; no migration is needed. The
admission guard on `enable` and `disable`, the `enforcement: prevented` stamp and the
`--admission-contract 1` declaration are operational declarations, not proof: they
describe what the Router and the hook did, and none of them certifies who wrote a
file or that a host stopped a launch. Rebuild a migrated legacy team to re-evaluate inherited test-role
assignments; reading alone never rewrites the saved team.

## Managed runtime distribution (isolated validation)

A managed runtime binds the Codex hooks, the Claude router plugin and the
owned Claude wrappers to one verified distribution instead of a `kairo` on
PATH or a working tree. It is validated in isolated temporary homes only.

```bash
kairo runtime status [--json]
kairo runtime detect [--json]
kairo runtime install --archive PATH --receipt PATH [--project PATH] [--rebind-user-wrappers] [--activate-codex-guard] [--yes] [--json]
kairo runtime migrate --archive PATH --receipt PATH [--project PATH] [--rebind-user-wrappers] [--activate-codex-guard] [--yes] [--json]
kairo runtime deactivate [--project PATH] [--yes] [--json]
kairo runtime rollback [--yes] [--json]
```

`kairo runtime detect` also reports legacy-unmanaged wrappers: Claude agents in `~/.claude/agents` (typically skillshare symlinks) that launch another provider with a fixed model or a fixed model-choice rule instead of a route. Each is shown with its provenance, `retirable`, and `reappeared` (it was retired by a migration and came back). Routed wrappers (`kairo team route|exec`) and ordinary agents are never reported.
`kairo runtime migrate ... [--retire-wrapper NAME]...` retires a wrapper only when named, once per item. `--yes` alone retires none. The preview shows the rest as `candidates`. Retirement removes the link and journals the link, its target and the target content; it never edits or deletes the skillshare target. `kairo runtime rollback --yes` restores the link and target exactly. It never overwrites a later change (kept and reported). A symlinked `~/.claude/agents` directory refuses (fail closed).

These commands are thin wrappers over `src/global/runtime/managed-runtime.js`
(described below); every decision stays in that module.

### Stable launcher and the `kairo` on PATH

`kairo runtime install` and `kairo runtime migrate` also write the stable
launcher `<harness home>/managed/bin/kairo` (usually `~/.harness/managed/bin/kairo`)
and rebind the `kairo` on PATH to it, in the same journaled transaction. The
launcher is a small POSIX shell script that holds only the absolute node path
and the harness paths fixed when it was written (every install rewrites it when
they change, quoted so any path works) and runs an embedded validator with that
node. At every call the validator reads `runtime.json` with a real JSON parser,
checks the schema, compatibility and the runtime identity, requires the real
path of the runtime to be a direct child of the real `managed/runtimes`
directory, and only then runs `<nodePath> <runtimeRoot>/bin/kairo.js "$@"` of
the active runtime with inherited stdio and exit code, so the PATH `kairo` never
has to be re-pointed after an install, update or rollback. It needs no hook, no
Claude session and no other Kairo command, so `runtime status|install|rollback`
always work through it. It is fail-closed: a missing, unreadable, truncated,
corrupt or incompatible `runtime.json`, a runtime outside `managed/runtimes`, or
a CLI, node or identity that is missing or does not match the state, stops with a
message on stderr and exit 78 and runs nothing; it never falls back to another
`kairo`.

- The preview lists the file (`add <harness home>/managed/bin/kairo`) and the
  rebind as `rewrite <PATH kairo> -> <harness home>/managed/bin/kairo`
  (JSON `changes` entries of kind `launcher` and `path-kairo`, the latter with
  `to`). `--yes` writes the launcher after the managed state and replaces the PATH
  `kairo` with a symlink to it after every host step succeeded; a failed step
  rolls both back.
- The PATH `kairo` is the first executable `kairo` on `PATH`, the same lookup
  `runtime detect` reports as `cli`. It is replaced only when it is not already
  the launcher AND it is Kairo's own: a symlink into an
  `@kal-elsam/kairo-runtime` install (or into a managed runtime directory), or a
  file carrying the launcher marker, located inside the home with no symlinked
  directory above it. Anything else (another install, a dev checkout link, a file
  you wrote, a `kairo` outside the home) is kept and reported as
  `kept <path> (reason)` (`kept` in the JSON preview, `pathKairo` with
  `action: keep` in the result); it is never overwritten.
- `runtime rollback` restores the original symlink text, or the original file
  bytes and mode, and removes the launcher and its directory. A PATH `kairo` or
  launcher you changed after the install is kept and reported, never overwritten,
  and a journal that names anything else than a `kairo` inside the home with a
  Kairo pre-image is refused before any write. A repeat of the install changes
  nothing and writes no journal.
- `runtime status` and `runtime detect` report `pathKairo` (`path`, `target`,
  `managed`, `launcher`) and, when the PATH `kairo` exists but is not the managed
  launcher, a `warnings` entry and a `Warning:` line in the text output.

- `runtime status` is read-only: the managed state (`valid`, `absent`,
  `corrupt` or `incompatible`, with its reason), the installation kind
  (`managed`, `legacy`, `none` or `inconsistent`), the state file and, when
  valid, the bound package, plugin version, source commit, archive digest,
  runtime root and project, and `pathKairo` against the managed launcher (see
  above). JSON schema `kairo.runtime-status/v1`. It writes
  nothing and runs nothing; exit 1 when the state is `corrupt` or
  `incompatible`.
- `runtime install` installs or updates the managed runtime for one project
  (`--project`, default the current directory). Without `--yes` it verifies the
  archive against its receipt and lists planned file changes and native steps
  (`action: preview`, `applied: false`); nothing is written and no
  command runs. With `--yes` it calls `installManagedRuntime`: interrupted
  transactions are recovered first, then one journaled transaction writes the
  managed state, repoints the Codex pacing hook, re-pins the owned wrappers and
  registers the router plugin through the `claude` CLI; a failed step is rolled
  back (exit 1, `rolledBack: true`). A repeated install answers
  `action: unchanged`. A tampered archive, a receipt mismatch or a corrupt or
  incompatible current state is refused with exit 1.
- Both commands rebind existing owned project wrappers. Use
  `--rebind-user-wrappers` to include existing Kairo-owned wrappers under
  `~/.claude/agents`, and `--activate-codex-guard` to register the guard in an
  existing Codex configuration. Neither flag authorizes a write without
  `--yes`. These changes share the runtime journal and rollback. Normal sync may
  rebind an existing guard but does not activate it. Setup does not install the
  legacy Claude router when managed runtime evidence exists, and leaves existing
  managed user wrappers for explicit rebinding.
- `runtime detect` is read-only: the facts of a legacy install (JSON schema
  `kairo.legacy-detect/v1`): the global `kairo` found on PATH (and its resolved
  target and npm prefix), the legacy `kairo-router@kairo` plugin with its
  installed version against the loaded CLI version (`mismatch`), the user-scope
  kit agents of the old blanket kit under `~/.claude/agents` split into `remove`
  (Kairo marker, legacy alias `kairo-architect` or `kairo-test-runner`, or a role
  agent the project does not use), `keep` (Kairo marker, baseline or active
  responsibility) and `foreign` (a same-named file without the Kairo marker,
  never touched), and the managed state. `legacyUnmigrated` is true while no
  managed runtime is installed; `legacyInstall` also requires a legacy trace. It
  writes nothing and runs nothing; exit 1 when the managed state is `corrupt` or
  `incompatible`.
- `runtime migrate` moves a legacy install to the managed runtime. Without
  `--yes` it verifies the archive and lists every change (`add`, `rewrite`,
  `remove`, plus the `claude` plugin steps and the files kept because they are
  not Kairo-marked); nothing is written and no command runs. With `--yes` it
  runs `installManagedRuntime` with the legacy removals in the same journaled
  transaction: the managed state, the Codex hook, the owned wrappers and the
  plugin registration as `install`, and the removal of only the Kairo-marked
  legacy kit agents (the journal keeps each pre-image, so `runtime rollback`
  restores them byte for byte). The transaction commits only after a validation
  (the home resolves to the managed runtime and every legacy file is gone); a
  failure at any step rolls everything back. Files and sections Kairo does not
  own (user agents, same-named agents without the marker, Gentle AI sections,
  other settings) are never touched. After a committed migration the home has a
  managed state, so `resolveKairoCli` never returns the legacy PATH fallback for
  it, even if `runtime.json` is lost later (it fails closed instead); a home that
  was not migrated keeps the fallback. A repeat answers `action: unchanged`. The
  baseline kit is then registered under its canonical names, bound to the
  managed runtime, with `kairo setup --yes`.
- `runtime deactivate` turns Kairo off in ONE project with the native
  per-project mechanism that already disables the legacy plugin there
  (`claude plugin disable kairo-router@kairo-managed --scope local`, run in the
  project; the project's own `.claude/settings.local.json` says whether Kairo is
  active, so there is no registry of projects). It is one journaled transaction
  (journal action `deactivate`); the managed state, the global runtime, the Codex
  hooks, the owned wrappers and every other project are not touched (use
  `kairo team roles retire` to remove a project's Kairo-marked role files).
  Without `--yes` it prints the plan (`kairo.runtime-deactivate/v1`,
  `action: preview`, `applied: false`) and changes nothing and runs no command.
  A project that is already deactivated answers `unchanged` and writes no
  journal; a valid managed runtime is required and a project where Kairo is not
  active is refused (exit 1, nothing written); a failed native step is undone.
  `runtime rollback` re-enables the project while the deactivation is the last
  committed transaction, and `runtime install --project PATH --yes` activates it
  again at any time (it adds `claude plugin enable ... --scope local`).
- `runtime rollback` undoes the last committed transaction with
  `rollbackManagedRuntime`. Without `--yes` it prints the current state and
  changes nothing. With `--yes` it answers `rolled-back` (with the restored
  runtime root, `null` when there was no previous managed runtime) or
  `nothing-to-roll-back`; a fail-closed refusal exits 1 with `refused: true`,
  the state, the recovered journals and `manualRecovery: true`. Rolling back a
  migration restores every removed legacy agent byte for byte and the home
  resolves again through the legacy-unmigrated fallback when it did before; a
  file you created after the migration at the path of a removed legacy agent
  and that carries no Kairo marker is kept as it is and listed under
  `preserved`. Nothing prunes the journals or the runtimes: a journal is marked
  (`committed`, `rolled-back`, `rolled-back-by-request`, `recovered`) and kept
  with its pre-images as history, and an update or rollback never removes a
  runtime it did not create. An interrupted migration is recovered by the next
  `runtime rollback --yes` or `runtime migrate --yes` (the retry plans its
  removals after that recovery); until then a crash before the managed state is
  written fails closed (`lost`), it never falls back silently.
  A recovery whose native undo (for example `plugin marketplace remove`) fails or
  stopped inside the call has an unknown effect (L2 L52): the journal is
  `needs-reconcile`, no undo is repeated, and the runtime and the receipt the
  transaction created are KEPT (the journal still names them as `createdRuntime`),
  because the native registration may still point at them. A pass that finds no
  unresolved undo removes them.
  Recovery and rollback are safe against a tampered or damaged journal and an
  incomplete undo: (1) the legacy agents of a migration are removed only after
  the managed runtime validated, each one only while it still holds the bytes
  that were planned (a file swapped in since is kept, the migration fails and
  rolls back); (2) the journal is written before the runtime is published, so a
  crash at any point is recovered, and a runtime directory with no journal and
  no state that is exactly the one being installed (it matches its receipt) is
  adopted by the retry, anything else stays corrupt; (3) every native step is
  journaled with its undo before its call, so a crash after the call is
  undone; (4) before any write, removal or command the whole journal is checked
  and refused (exit 1, `violations` and `manualRecovery: true`, the journal
  stays as it is) when it names a path outside the managed set (the managed
  state, `~/.codex/hooks.json`, the project's `.claude/settings.local.json` and
  owned wrappers, the legacy kit agents it removed, the runtime it created),
  a path that crosses a symbolic link, or a native undo that is not a
  `claude plugin` command; (5) a native undo that fails never ends as a clean
  rollback: the journal becomes `undo-incomplete`, the command exits 1 with
  the undo errors (`action: undo-incomplete`), and the next `rollback`,
  `install`, `migrate` or `deactivate` retries only the undo that is still
  missing before planning anything new.

Never run `install` or `rollback` against a real home to try them: they change
the Claude plugin registration, the project's `.claude/settings.local.json`,
the owned wrappers and the Codex hooks of that home.

```bash
node scripts/pack-managed-distribution.mjs --out DIR [--ref REV] [--node-modules DIR]
```

Packs the CLI and Core (the npm `files` set), the `kairo-router` plugin
without its tests, the Codex hooks and adapters and the managed profiles
(`global-template`, `repo-template`, `prompts`) of one commit, read from its
git objects. Two packs of the same commit are byte-identical (sorted entries,
fixed mtime, no owners, no host paths, no gzip time or OS). The archive carries
its identity (`kairo-managed.json`, compatibility `kairo.managed-runtime/v1`)
and a `kairo-managed` marketplace file, never its own digest; the detached
receipt `kairo-managed-VERSION-COMMIT.receipt.json` next to it records the
source commit, package and plugin versions, the archive sha256 and a sha256 per
file. Prints the archive, receipt and both digests as JSON.

The runtime is self-contained: the production dependency closure that the
commit's `pnpm-lock.yaml` resolves (the root `dependencies` and
`optionalDependencies` and everything they depend on, never
`devDependencies`) is vendored under `node_modules/` as real files, read from
an installed `node_modules` (`--node-modules DIR`, default the repository's
`node_modules`; pnpm symlinks are dereferenced, `.bin` links and nested
`node_modules` are not shipped). Nothing is installed or fetched. The pack
fails when a locked package is not installed or when an installed version
differs from the lockfile. The receipt lists each vendored package under
`dependencies` with its `name`, `version` and `license` field.

`src/global/runtime/managed-runtime.js` reads the managed state
(`~/.harness/managed/runtime.json`) and reports `valid`, `absent`, `corrupt`
or `incompatible`; a missing state next to managed runtime files is `corrupt`,
never a legacy install. `installManagedRuntime` verifies the receipt and every
file, journals pre-images before its first write, repoints Codex pacing (never
adding the guard), re-pins owned wrappers and registers the plugin from the
verified runtime as the separate `kairo-managed` marketplace in the project's
local scope, disabling the legacy `kairo-router@kairo` only there. The legacy
`kairo` marketplace is never modified, and other projects are not affected. A
failed step rolls back every host; an interrupted run is recovered from its
journal; a repeated install changes nothing. `rollbackManagedRuntime` restores
the previous state exactly. Rollback is fail-closed: unless the current state is
valid and bound to the last committed install, or is exactly the state that
install wrote, it is refused with the state (`corrupt` or `incompatible`, a
missing state included, even when the damaged file still parses) or with
`valid` when the state is bound to another runtime, and the message says manual
recovery is required. Interrupted transactions are recovered first; the refusal
says nothing was changed only when there was nothing to recover, and otherwise
reports that the interrupted transaction was recovered and that the rollback
itself was refused (the error's `recovered` lists the journals). `detectManagedRuntimeDrift` (drift.js) reports
tampered runtime files, stale Codex hooks and unpinned wrappers. A router
loaded from a managed distribution runs the bound runtime and, when the state
is not valid, reports it and runs nothing.

## Test economy

- `kairo test affected [--base REF | --stdin] [--run] [--cwd ROOT]`: list affected tests and affected/total file counts; `--run` executes only that selection. CodeGraph failure reports unknown impact and recommends the full suite without running it.
- `kairo test audit (--run [--cache FILE] | --cache FILE) [--cwd ROOT]`: measure per-file wall times or read a prior cache; print the ten slowest files, total and elapsed times, failed files and report-only redundancy candidates. `--run` executes all test files once.

Use focused plus affected tests per unit, and one full run per PR/slice. See [Testing policy](https://github.com/Kal-elSam/harness/blob/main/docs/testing-policy.md) for delegation budgets, evidence and measurement limitations.

### Routing observations

`kairo team record-trace --payload JSON [--cwd PATH]` records observations without refreshing routing. Records are stored in `routing-trace.jsonl` alongside the project launch ledger. They include candidates, rejections, selected provider and model, routing decision, effective launch, fallback, quota snapshot, policy version, and consumption. Decision kinds are `valid`, `invalid`, `absent`, `denied`, and `caller_selected`. `unknown` means not observed, not zero. Effective launch evidence is `requested` for an instruction without an observed process, `dispatched` when the child process started and did not close with exit code 0, `confirmed` when the child process closed with exit code 0, or `unknown` when evidence is insufficient. An empty role is `unknown`; it is never inferred. If the parent `team exec` process is killed before the child closes, no exec trace record is written. New rows also carry `launchRecord` (`kairo.effective-launch/v1`), which keeps the recommendation, the request after quota policy, the reported model and the served model apart; `requestedModelId` in a trace row is the recommendation, not the request after policy (see "Effective launch record"). Rows carry `requestedModelId`, `dispatchedModelAlias`, `observedModelId`, `identityStatus` (`matched`, `mismatch`, `unverified`) and `identityDivergence` (`none`, `version`, `family`, `provider`, or `unverified`). A launch row (`source: "hook"` or `"exec"`) never claims an observation: a Claude alias launch is `unverified`, and `fallbackDetected` is `null` with no reason when only a same-family alias was sent, because an alias never proves a version. Provider or family differences known at launch still report `true` with a reason. After a Claude subagent stops, the hook adds one separate row with `source: "observation"` and the same `traceId` as its launch row, built from the `message.model` of the subagent's own assistant messages in its transcript (never request-shape lines or metadata files); a changed version reports `fallbackDetected: true` with a reason naming the version change, and `effectiveLaunch` then names the observed model with `confirmed` evidence. Source `hook` rows stay exactly one per launch, and every launch has its own `traceId`: a provider handover writes two hook rows with two ids, and an observation row carries the id of the launch it observes. The hook passes each observation as distinct model ids in frequency order, capped at eight, however long the transcript is. A foreground result is matched to a transcript only through the host trailer, the last `agentId:` line of the result; an id quoted earlier in the subagent's own output never selects a transcript. Codex-backed agents and `kairo-*` transport wrappers have a Claude transcript for the transport only, so they are never observed and stay `unverified`; a missing transcript path writes no observation row, while a transcript that cannot be read or names no model writes an observation row with `identityStatus` `unverified` and no observed model. Such a row may also carry `identityReason`, either `unreadable` or `no-model`; any other value is stored as `null`, so no raw error text or path is persisted. Rows expire after 8 days. For provider handovers in hook records and capacity switches in exec records, selected holds the previous route and effective holds the replacement. Failed writes are reported on stderr or by a hook toast on failures 1, 5, 25, and 125 per session, including the running count.

## Decisions and host context

Registration through `kairo decisions add` is the authoritative Decision Guard
boundary. It checks deterministic acknowledgement and source provenance, not
semantic contradictions; chat-only proposals are not controlled. Launch checks
are supplemental. Approved decisions require acknowledgement; proposed decisions
and scope-term overlap are advisory only.

```bash
kairo decisions list [--json] [--cwd PATH]
kairo decisions relevant (--text TEXT|--file PATH) [--surface PREFIX] [--json] [--cwd PATH]
kairo decisions check (--proposal PATH|--text TEXT) [--surface PREFIX] [--json] [--cwd PATH]
kairo decisions add --file PATH --id ID --title TITLE --status STATUS \
  --scope SCOPE --summary TEXT --received-at DATE --status-note TEXT \
  [--approved-at DATE] [--supersedes ID] [--related ID] [--evidence REF] \
  [--alias PHRASE] [--path PREFIX] [--json] [--cwd PATH]
kairo context hydrate [--host NAME] [--session ID] [--once [--refresh-after SECONDS]] [--source NAME] [--json] [--cwd PATH]
kairo context status [--json] [--cwd PATH]
```

Repeat `--scope`, `--surface`, `--supersedes`, `--related`, `--evidence`,
`--alias` and `--path` to supply multiple values. Files passed to `add` must
be repository-relative sources; paths are resolved relative to the Git worktree root selected by `--cwd`
(or that directory itself outside Git).
Read commands accept either one text input or one file, not both.
Statuses are `proposed`, `approved`, `superseded`, `rejected`;
`--approved-at` is required exactly for `approved`.

Proposal documents name consulted decisions in structured lines:

```text
Decision-Id: NEW-UNIQUE-ID
Decisions-Consulted: EXISTING-ID, OTHER-ID
Supersedes: EXISTING-ID
```

Checks recognize ids, accent/case-normalized curated aliases on word boundaries,
and governed path prefixes. A refusal names decisions, source paths and the
header remedy. A free mention is not acknowledgement, and neither is a
`Supersedes` line or `--supersedes`: only `Decisions-Consulted` acknowledges.
Surfaces are normalized before matching (backslashes, `.`, `..`, repeated
separators, a leading `./`, surrounding backticks, and an absolute path under
the project root become repository-relative). Free-text options (`--text`,
`--title`, `--summary`, `--status-note`, `--session`) take the next argument
verbatim even when it starts with a dash, and every option also accepts the
`--option=value` form. Registration accepts supersession only through explicit
`--supersedes`, never from the document alone, and only when the document lists
each superseded id under `Decisions-Consulted`; a proposed decision cannot
replace an approved one. The superseded entry keeps its `approvedAt` and gains
`supersededBy` with the new id. A registry file that is a symbolic link
resolving outside the project is `invalid`. Unverifiable text output names the
source state (`drift` or `missing`). It validates the resulting registry under a shared exclusive lock and
atomically publishes it. The lock reuses the architecture request-lock helper
under `.ai/tasks/.requests/`; a dead holder can be taken over.

| Exit | Meaning |
| --- | --- |
| 0 | Success (including an absent registry with empty results) |
| 1 | Usage, input or write error |
| 2 | Unacknowledged decision, duplicate identity or unknown reference |
| 3 | Unverifiable governed check/add: invalid registry or related approved source drift/missing |

`list` and `relevant` report invalid registry state without refusing.
`context hydrate` and `context status` always warn rather than fail because
of registry problems. JSON output is one object. Status includes `state`,
`digest`, `counts`, `drift` and `reasons`; hydration adds `brief` and
`suppressed`. Human output uses short plain lines.

Hydration builds a Host Context Brief of at most 2000 characters, with registry
digest/counts, the two consultation/spec-namespace rules (always present),
decisions in force (approved first, then proposed, in registry order), source
warnings, and active feature next tasks sorted by name. No decision id is
dropped silently: when the cap is reached, summaries shorten first, then only id,
status and path are printed, then as many as fit are followed by
`+N more decisions: run kairo decisions list`. Warnings and feature documents
use the remaining space and each end with a `+N more` line when cut.

Hydration is a pure read unless both `--once` and `--session` are supplied.
Then a delivery marker is written only after stdout succeeds, under the
per-project sessions directory's `context/` folder. Its filename hashes the
canonical worktree root, host and session, so linked worktrees do not suppress
each other despite sharing a project sessions directory. The brief prints
again when the registry digest changes, or, with `--refresh-after SECONDS`,
when the last delivery is older than that many seconds (the marker stores the
delivery time). Without a session id it never suppresses. `--source` identifies the calling lifecycle event; it grants no
authority and changes no suppression identity. The `kairo-router` plugin
invokes hydration for Claude Code on the first prompt after session start and
after compaction. Codex exposes no compaction signal, so its hook delivers the
brief at session start and again at most every 20 minutes
(`--refresh-after 1200`).
