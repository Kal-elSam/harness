# Changelog

All notable changes to `@kal-elsam/kairo-runtime` are documented here.
Historical entries below may reference the legacy `@kal-elsam/harness` package name.

## Unreleased

### Changed

- `sdd-core` is no longer enabled by default: a default install selects the orchestrator only, and `--components orchestrator,sdd-core` still installs it. Existing installs keep their saved component list.
- `install` and `setup` run without a component selection keep the saved selection of an existing install instead of resetting it to the defaults; the catalog defaults apply only to a new install, and an explicit `--components` or `--no-default-components` is honored as before.

- The guided setup wizard starts its component checklist from the saved selection of an existing install, so confirming it unchanged keeps the install as it was.
- `kairo sync --dry-run` (text and `--json`) and `kairo diff` list the pending SDD operations and the records the applied run writes, and `kairo sync --yes` reports what it did to the SDD files and names the receipt; exit codes are unchanged.
- `install`, `setup`, `sync` and `upgrade` report an existing SDD file kept unmodified because of a conflict, with the commands to inspect or resolve it (`sync --json`: `sdd.conflicts`).

### Added

- `kairo components retire sdd-core (--dry-run | --yes) [--json]`: an explicit, idempotent migration that stops Kairo from managing `sdd-core` in an existing install. It removes the component from the saved list and its section from the managed blocks, deletes only the skill files and assets whose hash still matches the recorded one, backs everything up first, and keeps modified, adopted and untracked files. Setup, sync and upgrade never run it; selecting `sdd-core` again with `install --components` brings it back.

## 0.37.0-beta.1 — 2026-11-10 (Kairo Runtime)

Pre-release for a pilot. Not validated on real hosts.

### Added

- Routing and core hook: launch directives (`kairo.launch-directive/v1`) negotiated through `kairo team route`, `team exec` and the service route; per-task review admission with split teams and Reviewer independence, inactive until enabled with `kairo team admission activate`; a known-Reviewer snapshot that lets the router deny a Reviewer launch while the core is unreachable; routing and launch traces that record requested and observed model identity, Codex provider evidence, directive facts and enforcement.
- Context budget and diagnosis: `kairo doctor` includes a static context diagnosis; Kairo's own static context footprint is measured and held to a budget.
- Panel: the Claude Code Kairo pane shows quota age, remaining labels, relevant providers, verifiable roles, wait reasons and a verdict count, and names the plan state.
- Onboarding and Artificial Analysis key: `kairo aa-key` stores and checks your own Artificial Analysis key.
- Guided setup and change preview: `kairo setup` walks through detect, configure, review and verify, and previews every file it will create, modify, replace or keep before writing.
- Documentation: guides for intelligence, the gentle-ai companion boundary, MCP servers (global and per project), the Kairo pane and the context budget now ship in the package.

### Changed

- Core hook: launch refusal happens at spawn only on confirmed provider exhaustion; auxiliary model prompts skip on confirmed exhaustion of the originating project; directive reuse is bound to role and original pair and revalidated with a fresh clock before spawn.

### Fixed

- Installer hardening: setup never writes through component links and fails when a step fails; `upgrade` and `sync` fail on a linked component and stop before asking; `doctor` flags links.
- A corrupt contract no longer runs as inactive on run start, `team exec` or the service.
- A missing project is classified only when Git exits 128 with non-repository text.
- A linked review through a manually assigned seat with no capability evaluation runs under the new row `P12u`: it is recorded with no governance credit and the task stays unverified; callers that cannot apply the row (older plugins) get the existing `P9` denial. `team exec`, run launches and the service route declare it.
- Without Artificial Analysis data you can assign models with verified access by hand: `kairo team assign --role ROLE --model MODEL [--yes]` (preview by default) records an explicit capability acknowledgement, `kairo team approve` accepts that seat for its own model, `kairo team show` lists empty seats and roles without a seat with the assignable models, routing and trace mark the seat capability unverified, and `kairo team rebuild` keeps still-valid manual assignments and reports the ones it cannot keep. Verified access, approved assignment, verified capability and verified result stay separate.
- Confirmations of `setup`, `sync` and `upgrade` apply only on `y`, `yes` or an empty line; any other answer, the end of input and an interrupt cancel and write nothing.
- The package no longer declares the unused `ansi-escapes` dependency and no longer ships `scripts/fixtures`.
- Relative links in the published documents resolve to published files or to the public repository.
- The update checks (`update` and `updates`) order prerelease versions correctly, so a user on `0.37.0-beta.1` is told that `0.37.0` exists.
- `upgrade` prints a setup command pinned to the running version when the registry latest is older (or unknown for a prerelease), instead of an `@latest` command that would run an older setup, and notes that setup installs the Claude Code kit.
- The documentation of what `setup` detection runs now lists the host commands and network requests that the preview and `--dry-run` really make.
- A filesystem write that throws in `setup`, `upgrade --yes` or `sync --yes` (for example `EACCES`) is now reported as a failed step with the applied and not applied lists, the backups and the recovery commands, exits with code 1 and is recorded as failed, instead of printing only the raw error.
- fix(aa): read the documented free endpoint, reuse the snapshot for 6 hours, pause 1 hour after a failed request, and correct the documented limit to 100 requests per 24 hours
- fix(team): roles sync agent names are recognized by team route; name clashes reported as name-conflict
- fix(router): deny launches of agents with no authorized route (P17 NO_AUTHORIZED_ROUTE) when governance is active and the task is linked; per-agent unrouted notice otherwise
- fix(setup): setup states why no analyst is available and names the verification step with its consumption instead of running it; approve and show explain blocked seats

## 0.36.0 — 2026-10-23 (Kairo Runtime)

Kairo is now the cost and quota layer for gentle-ai: gentle-ai defines how the team works, Kairo decides who does the work and at what cost.

### Added

- Plain team commands: `kairo team analysts`, `analyze --analyst MODEL`, `show`, `approve`, `rebuild`, `plan`, `roles init|sync|retire`, `route`, `exec`.
- Strict role cap: no model holds more than `ceil(assignable roles / qualified models)` roles; overflow only when a model is the role's only qualified option or every qualified model is full, always explained.
- Own evidence decides role fit: a passed aptitude probe wins over public benchmarks, a failed one drops the model from that role, and a measured task success rate replaces public scores once enough results exist.
- `kairo team record-outcome --result pass|fail [--retry]` and `kairo team verdict` so the orchestrator records whether delegated work was good.
- Quota phases: per-phase teams above each role quality floor, dead-time aware hand-over between providers, and `kairo team plan` (next 24 hours, `--all` for the full forecast).
- One team per repository: project identity comes from the Git common directory, shared by every branch and worktree.
- Quota tiers HEALTHY, WATCH, CONSERVE and CRITICAL from a blended pace; CRITICAL is capped at a quarter of the window.

### Removed

- The VS Code extension, the standalone Ratatui terminal UI and the Pi host. Bare `kairo` prints a notice; use `kairo status` or `kairo setup`.

### Fixed

- Bounded session telemetry reads no longer let the event loop exit while a read is pending.

## 0.35.1 — 2026-09-22 (Kairo Runtime)

Patch release. PROJECT TEAM's suggested-team screen is readable again.

### Changed

- Compact PROJECT TEAM rows now show role + model only — no inline WHY
  sentence, no provider, no `(override)`/`needs reanalysis` markers
  crammed into the picker's fixed-width column, which was the real,
  reported cause of clipped/truncated reasons.
- A full, readable detail block (Model / Via / Access / Why) now renders
  below the list for whichever role is currently selected.
- Project Analyst and Orchestrator now render as full, non-editable
  context blocks above PROJECT TEAM — Orchestrator previously wasn't
  shown in this screen at all.
- Selecting a row (arrow keys or a real mouse click) only ever updates
  the detail block; Enter is now the one explicit way to open a role's
  edit picker. A click used to silently open it too, indistinguishable
  from just browsing.

## 0.35.0 — 2026-09-22 (Kairo Runtime)

Minor release. Cursor access is now auto-detected, like every other
adapter — the manual `/project cursor available|exhausted` toggle is gone.

### Changed

- Cursor's real access is now probed automatically per pool (Cursor's own
  Composer line vs. every proxied third-party model), a minimal real
  `cursor-agent -p` probe cached 15 minutes, fail-closed to unverified on
  any ambiguous result.
- Cursor's real per-model quota gating now reuses the same entitlement
  mechanism Claude's own per-model check already uses, both in the
  Recommendation Pool and in real execution routing.
- `/project cursor` no longer accepts `available|exhausted` — it explains
  that access is detected automatically.

### Removed

- `setCursorManualQuota` and the manual quota toggle it backed.

## 0.34.0 — 2026-09-21 (Kairo Runtime)

Minor release. Fail-closed Cursor eligibility: Kairo no longer confuses
"Cursor's CLI lists this model" with "this account can actually run it
right now."

### Changed

- Cursor is now fail-closed: only an explicit, real `/project cursor
  available` record makes it eligible for recommendations/automatic
  execution. An account that never ran `/project cursor available` or
  `/project cursor exhausted` is now treated as unverified (excluded),
  not silently available — a real behavior change for any account that
  never explicitly confirmed quota.
- Cursor's `"auto"` entry (an opaque, human-only fallback) is excluded
  from scoring entirely — it can never be recommended or auto-selected
  as if it were a real, checkable named model.

## 0.33.0 — 2026-09-21 (Kairo Runtime)

Minor release. Cockpit trust recovery: fixes four independently verified
problems in `kairo start` and PROJECT TEAM.

### Added

- `runCockpitApp()` gains `ready: Promise<void>`, resolving once the
  first background snapshot (usage/model-intelligence) lands.

### Changed

- `kairo start`/`resume` now show the cockpit immediately — `tui.start()`
  no longer waits on `service.snapshot()` first (previously up to ~20s).
  The snapshot hydrates in the background with a compact loading
  indicator; `refresh()` calls coalesce instead of overlapping.
- The dashboard header shows the active session's short id.
- Pressing `r` to re-analyze the project team shows real loading progress
  immediately and can't be double-triggered.
- `Quality (reference)`/`Efficient (reference)` are hidden by default on
  the PROJECT TEAM result screen, shown only via `e` (same as Evidence).
- A persisted PROJECT TEAM suggestion or active strategy, re-displayed
  later after real access changed, now shows `NEEDS REANALYSIS` or
  `BLOCKED` instead of silently looking current — covers the Orchestrator
  assignment too, not just the analyst and project-team roles.
- A session can no longer be opened simultaneously by two processes —
  `kairo start`/`resume` now acquire the session's exclusive lock and
  release it on exit.

### Fixed

- `appendTranscriptEntry`'s read-modify-write is serialized per session
  file, so two concurrent appends (or an append racing `/clear`) can no
  longer drop or resurrect content.

## 0.32.0 — 2026-09-21 (Kairo Runtime)

Minor release. Increment 4 (final) of multi-session support: `kairo
start`/`resume`/`list` are now the real CLI surface for multiple,
independent sessions per project.

### Added

- `kairo start` always creates a brand new real session (previously it
  implicitly resumed the most recently updated one — that placeholder
  policy is now `kairo resume`'s job).
- `kairo resume [sessionId]`: an exact id or unique prefix resumes that
  session; with no id and exactly one session, resumes it directly; with
  no id and several, shows a real numbered picker.
- `kairo list [--json]`: every real session for the current project, most
  recently updated first.

### Changed

- `kairo start`'s behavior changes as described above — anyone relying on
  it silently resuming the last session should use `kairo resume`
  instead.

## 0.31.1 — 2026-09-21 (Kairo Runtime)

Patch release. Increment 3 of multi-session support: architecture
tasks/plans now carry an optional `sessionId` and the cockpit's
timeline/actions respect it. For today's single-session-per-project
usage this is inert plumbing — no observable behavior change yet.

### Added

- `createArchitectureRequestKey` folds `sessionId` into the request key,
  so two different real sessions asking the identical task text each get
  their own task instead of silently reusing each other's.
- `createArchitecturePlan` records `sessionId` on the draft/status
  document; old task records are unaffected (`readTaskRecord`'s
  validation is an allow-list, not exact-match).
- `snapshot({cwd, sessionId})` shows only that session's own tasks plus
  any task that predates sessions; `showPlan`/`decidePlan`/
  `planExecution`/`executePlan` throw when a real `sessionId` doesn't own
  the task, but never block a legacy task or an omitted `sessionId`.

## 0.31.0 — 2026-09-21 (Kairo Runtime)

Minor release. Increment 2 of multi-session support: `kairo start`'s chat
transcript, ASK history, and WorkMode now persist through a real
per-session store instead of the legacy project-wide files.

### Added

- `session-registry.js`: `getSession` (a real v2 session document, or
  `null`) and `updateSessionMode` (persists WorkMode onto that session's
  own document).
- `transcript-store.js` / `ask-history-store.js`: an optional `sessionId`
  scopes the file under `conversations/<sessionId>/`; omitted, keeps
  today's project-wide file — headless/API callers that predate sessions
  are unaffected.
- `service.js`: `askQuestion`, `submitTask`, `getSession`, `setMode`,
  `loadTranscript`, `appendTranscript`, and `clearTranscript` accept an
  optional `sessionId`; new `resolveActiveSession({cwd})` resolves the
  most recently updated real session, or creates one when none exists.
- `runCockpitApp` resolves the active session once at startup and threads
  it through every relevant call — no user-visible change yet, since
  explicit `start`/`resume`/`list` selection is a later increment; today
  "the project's session" still means "pick up where the last one left
  off".

## 0.30.3 — 2026-09-21 (Kairo Runtime)

Patch release. Hardens the Increment 1 multi-session store against
hostile/partial state — 4 bugs found by independent audit, no behavior
change (this code is still unwired from any production path).

### Fixed

- `migrateLegacySessionIfNeeded` no longer blocks forever when
  `conversations/` contains a non-session junk directory (e.g. from an
  interrupted prior attempt) — the guard now checks for a real,
  schema-valid v2 session instead of mere directory non-emptiness.
- `sessionDirFor` now validates every session id against a strict
  UUID/`legacy-<16hex>` pattern before joining it into a path, closing a
  path-traversal risk once session ids are wired to user input.
- `createSession` rejects an invalid `mode` (e.g. `"yolo"`) instead of
  silently persisting it.
- A corrupt (malformed JSON) `lease.json` is now treated as stale and
  recovered, instead of throwing an uncaught `SyntaxError` that
  permanently blocked the session lock.

## 0.30.2 — 2026-09-21 (Kairo Runtime)

Patch release. Multiple-session store, migration, and locking (no
behavior change yet).

### Added

- `session-registry.js`: multi-session storage (`createSession`,
  `listSessions`, `resolveSessionRef`) and a lazy, idempotent migration
  of the existing single-session files into a real `legacy-<projectKey>`
  session, never deleting or moving the originals.
- `session-lock.js`: an exclusive per-session lock (mkdir-atomicity +
  PID-liveness recovery + token-gated release), so a second process
  opening the same session gets a real, clear error.
- Pure additive — nothing existing is wired to this yet; today's
  single-session behavior is unchanged until the next increment.

## 0.30.1 — 2026-09-21 (Kairo Runtime)

Patch release.

### Fixed

- ASK's history budget (0.30.0) wasn't actually enforced: the single
  most-recent exchange always passed through regardless of size, so a
  genuinely long real prior answer was sent whole and unbounded on
  every subsequent turn, contradicting the documented 6000-char cap.
  Now truncated too when it alone exceeds the budget.

## 0.30.0 — 2026-09-21 (Kairo Runtime)

Minor release. ASK now has real conversation continuity.

### Changed

- Every real ASK provider call was a genuinely fresh one-shot process —
  the chat transcript persisted visually, but the model never actually
  saw more than the current message. Verified: no history reconstruction
  and no provider CLI's own native `--continue`/`--resume` flag was ever
  in use. ASK now reconstructs a bounded window (last 6 exchanges,
  capped at 6000 chars) of real prior question/answer turns into the
  actual prompt sent to the provider, explicitly marked as reference
  context, never as instructions.
- `/clear` now also clears this exchange history, so a cleared chat
  genuinely stops carrying prior context forward, not just visually.

Not yet in this release: multiple sessions (`kairo start`/`resume`/
`list` — the single-session-per-project model is unchanged), and a real
per-call signal for whether Engram/MCP context actually got used (the
status line still only reports installed/configured).

## 0.29.2 — 2026-09-21 (Kairo Runtime)

Patch release.

### Fixed

- The compact PROJECT TEAM dashboard panel could show a persisted
  role's model name with no indication it's actually blocked right
  now (denied/unverified Claude entitlement, or an ineligible
  adapter) — silently implying access that route-time execution would
  already refuse. The panel now appends a one-line inline warning for
  exactly the role(s) currently blocked; every other row is unchanged.
  Full decision evidence (quality leader, retention%, capability-floor
  reasoning) stays exclusively behind the `/project` overlay's
  explicit evidence toggle, as decided in 0.29.1.
- Verified separately: a persisted strategy's model was never actually
  launchable past its real access changing, regardless of strategy
  age — `resolveProjectRoute`'s live entitlement gate already re-checks
  every real assignment on every route, independent of when the
  strategy was approved. This release is a display fix, not an
  execution-safety fix.

## 0.29.1 — 2026-09-20 (Kairo Runtime)

Patch release. Corrects three defective behaviors introduced in 0.29.0's
Claude entitlement work, after real usage exposed them.

### Fixed

- An `unverified` Claude model (never actually probed against the
  account) was still treated as an automatic recommendation, only
  excluded from automatic *execution* — meaning it could still surface
  as a quality leader, an orchestrator, or a fallback, quietly implying
  access that was never confirmed. It's now manual-only: excluded from
  Project Analyst and PROJECT TEAM recommendations entirely, and only
  offered through the explicit role-edit catalog, with a visible
  credit/access warning attached.
- `/project analyze` ran through a separate, parallel code path from
  first analysis and overlay-driven re-analysis, with its own dead
  dashboard state (`pendingProjectAnalysis`) that could disagree with
  the real overlay flow. It now opens the exact same interactive
  overlay every time, via a single `forceReanalyze` bypass — one real
  flow instead of two that could drift apart.
- The compact PROJECT TEAM dashboard panel had grown an always-expanded
  evidence view (operational-picks intro, Orchestrator footnote,
  quality-leader/retention lines, per-role availability warnings) that
  made it noisy on every render. The panel is back to role/model/
  provider plus a concise strategy status line; all of that evidence
  (quality, retention, fallback, decision, availability) is still there
  in full, behind the overlay's explicit `e` evidence toggle — it moved
  to where a human actually asks for it, nothing was deleted.

## 0.29.0 — 2026-09-19 (Kairo Runtime)

Minor release. PROJECT TEAM selections explain themselves.

### Changed

- Every PROJECT TEAM row now has a non-empty explanation — ordinary
  leaders no longer render blank (`explainTeamDecision` from real
  `decisionEvidence`, never invented metrics).
- Compact panel and `/project` overlay show the quality leader and real
  retention% when the operational (efficient) pick differs; evidence
  toggle (`e`) reuses `teamEvidenceLines`.
- Honest subtitle: operational picks are the efficient model among
  eligible candidates. Orchestrator* footnote: Architect's quality pick
  — Kairo has no separate orchestrator capability profile yet.
- Availability warnings for denied/unverified Claude entitlement.

## 0.28.0 — 2026-09-19 (Kairo Runtime)

Minor release. `/models --verify-access` verifies Claude model entitlement on demand.

### Added

- `/models --verify-access [--refresh]` — sequential, human-triggered Claude
  entitlement probes with a real cost statement before any spawn. Without
  `--refresh`, only unverified or TTL-expired models are probed; an all-
  unverified sweep does not persist evidence.
- One-line Spanish preflight notice when Claude models still have unverified
  access (recommendable, never auto-launched).

## 0.27.0 — 2026-09-19 (Kairo Runtime)

Minor release. Claude model entitlement now gates PROJECT TEAM pools and routes.

### Changed

- Denied Claude models (e.g. Fable 5.1 on Pro with `credits_required`) are
  excluded from both the recommendation and automatic execution pools —
  orthogonal to `accessMode`, so a denied model is never mislabeled "manual".
- Unverified Claude models stay recommendable but are never auto-launchable.
- Live entitlement also blocks a persisted project-team assignment whose
  account access is denied or unverified; `snapshot()` still only reads the
  disk cache (never probes).

## 0.26.1 — 2026-09-19 (Kairo Runtime)

Patch release. Claude model entitlement probe + cache (no routing change yet).

### Added

- Live Claude per-model entitlement probe (`claude -p hi --model … --output-format
  json`) with fail-closed classification (allowed / denied / unverified) and a
  `~/.harness/claude-entitlement.json` cache invalidated by subscription type
  change or a 7-day per-entry TTL. Pure additive — recommendation and automatic
  pools are unchanged until the next increment wires entitlement into the catalog.

## 0.26.0 — 2026-09-19 (Kairo Runtime)

Minor release. ASK is now ready for every real automatic adapter.

### Changed

- ASK can now call OpenCode Go/Zen too — via Kairo's own real,
  verified read-only agent ("kairo-ask"), idempotently ensured in the
  user's global `opencode.json` (merged non-destructively). OpenCode's
  real CLI has no flag-driven read-only mode, so this is what makes a
  genuinely portable, config-independent guarantee possible. Live-
  verified: it answers correctly and genuinely refuses to write a file
  when asked directly.
- Every real automatic PROJECT TEAM adapter (Codex, Claude, Cursor,
  OpenCode Go, OpenCode Zen) is now ASK-capable — a role's real
  assignment routes to ASK regardless of which one it lands on.

## 0.25.0 — 2026-09-19 (Kairo Runtime)

Minor release. Cursor joins ASK.

### Changed

- ASK can now call Cursor, via its real, documented read-only mode
  (`cursor-agent --mode ask`, verified live) — never combined with
  `--force`/`--yolo`. PROJECT TEAM roles assigned to Cursor (Architect/
  Builder/Debugger in this project's own team) are now real ASK
  candidates, not just execution candidates.
- OpenCode (Go/Zen) stays excluded from ASK: verified its CLI has no
  portable, flag-driven read-only mode — its permission model is
  project/user-config-driven, so a read-only call can't be guaranteed
  safe across different installs.

## 0.24.0 — 2026-09-18 (Kairo Runtime)

Minor release. ASK mode joins PROJECT TEAM.

### Changed

- ASK mode now checks PROJECT TEAM's Explorer role first (read-only
  investigation is exactly Explorer's job), via the same routing real
  execution already uses — instead of always going through a fully
  separate, generic quota/effort heuristic. Falls back to that
  heuristic only when there's no active team yet, or Explorer's real
  assignment isn't one ASK can actually invoke (Cursor/OpenCode
  Go/Zen aren't ask-capable yet). Role is always Explorer, never
  inferred from the question's text.

### Fixed

- A flaky timing test in `quick-ask.test.js` (from 0.23.2) used
  margins too tight to reliably survive full-suite load; widened them.

Not yet in this release: PLAN mode routing through the Orchestrator
role (plan creation is currently structurally Codex-only, a bigger
change than a routing choice), and AGENT mode (an open product
question on whether it should skip the plan→approve gate).

## 0.23.2 — 2026-09-18 (Kairo Runtime)

Patch release.

### Fixed

- Routing eligibility (`checkCandidate`, shared by real execution
  routing, ASK routing, and the FIT widget) and ASK's own ordering
  only ever read the primary (5h) quota window — a provider whose
  weekly window was nearly exhausted still got picked first and was
  never excluded, as long as its 5h window looked healthy. Now takes
  the worse of the two windows everywhere, fail-closed, matching the
  same principle already applied to OpenCode Go's own windows.
- `askCodex`/`askClaude` (the ASK-mode question path) used a fixed 30s
  deadline from process start. Codex's ASK path always uses the
  provider's single default model regardless of question complexity
  (no effort-based tiering for Codex today), so a heavier default
  model plus a cold sandboxed `codex exec` start can genuinely exceed
  30s with real quota to spare — a real, slow answer, not a hang. Both
  ask calls now reset their timeout on every real stdout/stderr chunk
  instead, never an absolute one, so only a genuine hang still times
  out.

## 0.23.1 — 2026-09-18 (Kairo Runtime)

Patch release.

### Fixed

- A plain chat question's action label and any failure message said
  generic "Asking Kairo" throughout the wait, even though one specific
  real adapter (Codex or Claude) is what's actually being asked and
  can actually fail — Kairo is the system, never the one answering.
  Adds `service.planAsk`, a read-only preview of ASK mode's routing
  decision (reusing the same cached probes `submitTask` already uses),
  so the cockpit now names the real provider/model from the start of
  the wait instead of only leaking it incidentally through a raw error
  message on failure.

## 0.23.0 — 2026-09-18 (Kairo Runtime)

Minor release. First slice of PROJECT TEAM's automatic model-fallback
cascade.

### Changed

- When a role's assigned model is unavailable but a real, currently-
  eligible fallback exists, the cockpit no longer stops for an extra
  y/n confirm on the substitution. The human already asked for this
  task to execute now (picked the role, pressed execute) — Kairo runs
  the real fallback automatically and narrates the substitution into
  the transcript, so it stays visible without a confirmation prompt.
  ROUTED, MANUAL_HANDOFF, and WAIT_FOR_PROJECT_TEAM with no real
  alternative are all unchanged — still explicit confirm steps.

Not yet in this release: showing which model is currently running for
a role directly in the PROJECT TEAM view, auto-reverting to the
originally-assigned model once it becomes eligible again, and
retrying a run that starts on the assigned model and then fails or
hangs mid-execution.

## 0.22.1 — 2026-09-18 (Kairo Runtime)

Patch release.

### Fixed

- Execution links no longer hardcode `provider: "claude"` on every
  write regardless of which real adapter (Codex, Cursor, OpenCode Go,
  Claude) actually executed the task. `provider` now mirrors the
  link's own real `agentId`, matching what `service.js`'s
  `executionFor` already treated as ground truth at read time. The
  cockpit reads this field directly for its provider display, so every
  task's shown execution provider had always silently said "claude"
  regardless of what actually ran it.

## 0.22.0 — 2026-09-18 (Kairo Runtime)

Minor release. Promotes OpenCode Go to a real automatic execution
provider.

### Changed

- OpenCode Go's accessMode flips from "manual" to "automatic" — its own
  dedicated `/zen/go/*` gateway is a real, separate endpoint from Zen's,
  resolving the earlier billing-attribution concern for Go specifically.
  OpenCode Zen keeps its own real, unresolved Go/Zen billing-attribution
  gap and stays manual.
- Adds an adapter-declared idle timeout (60s for OpenCode, reset on
  every real output chunk — never an absolute one, so a real
  long-running task is never killed just for taking a while) as the
  safety net for a live-reproduced CLI hang: a genuine hang now becomes
  a bounded, detectable failure instead of an indefinite one.

### Fixed

- Three previously-latent bugs, never exercised since Go was never
  launchable before: `resolveExecutionAdapter` threw for
  "opencode-go"/"opencode-zen"; real task execution launched with the
  catalog's bare model id instead of the real "opencode-go/&lt;id&gt;"
  form the CLI needs to route deterministically; the usage/quota
  tracking store rejected "opencode-go"/"opencode-zen" as valid
  providers despite their genuinely separate budgets.

## 0.21.0 — 2026-09-18 (Kairo Runtime)

Patch-level polish. When a role resolves to a manual-only provider
(OpenCode Go), the `planExecution` preview now carries the exact
real task text an automatic run would use, and the cockpit pushes it
into the transcript ready to paste into that provider's own chat —
instead of only naming the assigned model.

### Added

- `buildExecutionTaskPrompt` (service.js) is the one real formula for a
  task's launch text, shared by `executePlan` (real automatic runs)
  and `planExecution`'s `MANUAL_HANDOFF` preview (`taskPrompt`).

## 0.20.0 — 2026-09-18 (Kairo Runtime)

Minor release. Promotes Cursor to a real automatic execution provider.

### Changed

- Cursor's accessMode flips from "manual" to "automatic"
  (`model-candidate-catalog.js`). Its own execution adapter already
  builds a real, auditable non-interactive launch (`cursor-agent -p
  --output-format stream-json`) and parses its structured event stream
  — the same shape as Codex/Claude, and an officially documented,
  supported use of the Cursor CLI. Real task routing now judges Cursor
  by the exact same launchable/eligibility gate as Codex/Claude, for
  both execution and recommendations — no more special-cased
  manual-only rejection in `execution-router.js`'s `checkCandidate`.
- Cursor's own opaque "auto" router model still stays manual (its
  identity is non-deterministic, unlike a named model). OpenCode Go is
  unaffected — it remains manual for its own, real, already-confirmed
  Go/Zen billing-attribution ambiguity.

## 0.19.0 — 2026-09-18 (Kairo Runtime)

Patch-level polish on top of 0.18.0's PROJECT TEAM work: fixes the
provider column's alignment and adds a way back to the interactive
analyst picker once a strategy already exists.

### Added

- `r` key inside the `/project` overlay (RESULT/ACTIVE/STALE states)
  forces a genuinely fresh analysis, landing back on the real
  interactive analyst picker — previously only reachable on a
  project's very first `/project` run.

### Fixed

- The PROJECT TEAM view's provider column (`CockpitView.teamRoleLabel()`)
  now pads every row's model name to a shared width
  (`teamModelColumnWidth()`), so the " · Provider" separator lines up
  across rows regardless of how much individual model names vary in
  length.

## 0.18.0 — 2026-09-18 (Kairo Runtime)

Minor release. Provider visibility and quota-aware improvements to the
`/project` PROJECT TEAM view.

### Added

- The PROJECT TEAM view (dashboard panel and `/project` overlay) now
  shows the real provider alongside each role's model
  (`CockpitView.teamRoleLabel()`), so it's clear which subscription
  actually serves each role.
- `/project cursor exhausted|available` — a manual, human-reported
  toggle for Cursor's quota state, persisted through the same
  per-provider usage store Codex/Claude/OpenCode Go already use. Cursor
  exposes no real, zero-cost local usage/billing read, so this is the
  one honest signal Kairo can act on; an exhausted Cursor is excluded
  from team recommendations until cleared.
- An early "LOW" warning tag (`LOW_QUOTA_WARN_PERCENT`, 20% remaining)
  for Codex/Claude/OpenCode Go quota windows, shown in the compact usage
  bar and `/usage`, strictly before the existing 5% hard-exclusion
  threshold takes effect.

### Fixed

- The `/project` overlay's modal frame now uses a distinct,
  high-contrast border instead of sharing the dashboard card's
  low-contrast outline, and compacted its per-line spacing so a full
  six-role team stays within the overlay's height budget.

## 0.17.0 — 2026-09-17 (Kairo Runtime)

Minor release. Execution-worktree isolation (real git worktrees, per-role
commit transactions, preview + `git merge --ff-only` apply, cancellation
and crash recovery), a per-provider budget/usage state machine, automatic
Builder→Debugger→Tester orchestration, and several real `/project`
cockpit UX fixes.

### Added

- Execution-worktree isolation (`execution-worktree-manager.js`): real
  `git worktree add`-backed isolation per task, a per-role commit
  transaction (`beginRoleRun`/`completeRoleRun`) that only ever commits
  a role's own validated diff (Kairo owns every real commit, never the
  agent), `previewWorktreeMerge`/`applyWorktreeMerge` (confirmation
  bound to an exact `{baseSha, finalHeadSha, fingerprint}`, applied only
  via `git merge --ff-only`), and `cancelWorktree`/`reconcileWorktrees`/
  `discardWorktree` for cancellation and crash recovery.
- `controlledHeadSha`: every state-changing boundary (not just ACTIVE)
  verifies the worktree's real HEAD against the last commit Kairo itself
  produced, closing a rogue-commit bypass reachable while a worktree sat
  idle in PENDING.
- Per-provider budget/usage state machine (`usage-manager.js`):
  cumulative token/cost tracking per provider, a
  HEALTHY/MODERATE/CONSERVE/CRITICAL/EXHAUSTED classification against a
  configurable `profile.providerTokenBudgets`, and one real enforcement
  point — a new run is refused once its provider is EXHAUSTED.
- `runOrchestratedChain` (`execution-worktree-orchestrator.js`):
  automatic Builder→Debugger→Tester chaining inside one execution
  worktree, stopping immediately on any real failure. Injects matching
  real project skills (`docs/skills`, `.claude/skills`, etc. — the same
  catalog ASK-mode routing already reads) into each role's task by
  name/path, never their body content.
- `/project` cockpit overlay: the PROJECT TEAM panel now shows the real
  decision reason behind each role's model, a real bordered panel, the
  cockpit's own live spinner during every in-flight action, and real
  mouse support (clicks now reach the analyst/role picker lists).

### Fixed

- Dashboard and `/project status` showed `qualityTeam` (comparative
  reference) under a "PROJECT TEAM" title while the interactive overlay
  showed the real operational `projectTeam` — both now read the same
  real operational team.
- MCP snapshot writes require `--workspace-bound` plus an absolute `--cwd`
  that matches `process.cwd()` or the unique `WORKSPACE_FOLDER_PATHS` folder.
  Bound servers expose only `kairo_publish_work_snapshot`; the Cursor
  extension ships that runtime as `dist/kairo-workspace.cjs` and spawns
  absolute Node ≥20 — never PATH `kairo`. See [MCP](docs/mcp.md).

## 0.16.0 — 2026-08-13 (Kairo Runtime)

Minor release. Public `kairo control-plane` command and
`kairo.control-plane/v1` Gentle companion report. Publish tag:
`kairo-runtime-v0.16.0`. Extension VSIX stays out of this unit.

### Added

- `kairo control-plane [--json] [--client cursor]`: atomic panel report
  (work + Gentle workflow + team + attention) as `kairo.control-plane/v1`.
- Negotiate `gentle-ai.review-integration/v2` (protocol 2.0 and 2.1) before
  any workflow fetch. Provider states: `connected`, `upgrade_required`,
  `unavailable`, `incompatible`.
- Official `review status` from Gentle's announced bootstrap argv; pass
  `next_transition` through unaltered. Receipt/gate only when Gentle publishes
  them.
- `sdd-status --json` projection copies `changeName` / `nextRecommended` only.

### Docs

- Gentle companion boundary: Kairo observes `gentle-ai.review-integration/v2`
  and projects official `next_transition` / `sdd-status --json`. Freeze
  `kairo review`, Cockpit receipts, orchestrator, and intelligence routing so
  they do not feed the panel Workflow. Propose upstream `gentle-ai observe --json`
  in Kairo docs only (`docs/gentle-companion.md`).

## 0.15.0 — 2026-08-12 (Kairo Runtime)

Minor release. Declared Fleet board + model configure, and the Cursor
observable companion (work snapshots, MCP publish, `kairo next`, managed
rule, honest panel). Publish tag: `kairo-runtime-v0.15.0`. Extension
marketplace delivery stays out of this unit.

### Added

- Contract `kairo.work-snapshot/v1` and MCP tool `kairo_publish_work_snapshot`
  to enroll the current Cursor conversation with Goal / Progress / Now /
  Constraints / Next.
- `kairo next` / `kairo.next/v1`: selected work snapshot plus integration
  state (`active` / `enrolled` / `showRepair`) for the IDE panel.
- `kairo mcp install [--yes]`: consent-gated registration of Kairo MCP in
  `~/.cursor/mcp.json` (plan first; atomic write + backup) and managed
  Cursor rule `~/.cursor/rules/kairo-work-snapshot.mdc` (`alwaysApply`).
- Panel **0.7.0**: honest companion surface — Repair only when integration
  is broken; otherwise active/enrolled without false prompts.
- MCP workspace binding: prefer Cursor env (`VSCODE_CWD` /
  `WORKSPACE_FOLDER_PATHS`) over process cwd; canonicalize macOS `/tmp` vs
  `/private/tmp` before hashing `projectKey`.
- Panel **0.6.5**: One **Configure all** for multi-agent (Claude + OpenCode +
  Cursor agents). **Codex aparte** (`--codex-model`). `kairo fleet models`
  shows available vs enabled per tool. Cursor desk: open agents/skills/rules.
  Profile at `~/.harness/fleet-models.json` (seeded from disk; preserves
  tuned OpenCode). `--from gentle` remaps OpenCode tiers when you want that.
- Panel **0.6.4**: Fleet Details puts configure buttons first (Edit per
  minion on Claude/OpenCode; Cursor offers Claude/OpenCode configure +
  optional Pixel Agents). `fleet configure` defaults to Claude only (no
  surprise OpenCode overwrite).
- `kairo fleet configure`: Gentle-style model assignments across OpenCode +
  Claude (+ Codex when `codex_default` set). Plan / `--yes` + backups. Panel
  **Models** button. Cursor Auto remains IDE-managed.
- Panel **0.6.2**: Fleet floor (compact platform desks). Working floor only
  shows live agents — no idle OpenCode wall. CLI `kairo fleet` compact by
  default (`--verbose` for full minion list).
- Panel **0.6.3**: Configure models toolbar + desk actions for sync/set.
- `kairo fleet [--json]`: declared orchestrator→minion fleet topology from
  OpenCode config (Gentle + SDD models); Cursor Auto marked opaque.
  MCP tool `kairo_fleet`; `kairo connections --json` includes `fleets`.
- Panel **0.5.0**: Fleet tree under connections (platform · orchestrator ·
  model, indented minions). Details note: declared config, not live tokens.
- `kairo connections [--json]`: Gentle / Hermes / Engram / Graphify / Agent
  connection chips for the IDE panel (companion probes + MCP registration).
- VS Code / Cursor panel **0.3.0**: connection chips, Connect Agent button,
  Entries + Details webview. Docs: `docs/mcp.md`.
- Panel **0.3.1**: soften "not installed / unconfigured" entries to `note`;
  fix false Engram conflict when Claude uses `~/.claude/mcp/engram.json`
  without `mcpServers.engram` in settings.json.
- Panel **0.3.2**: **Setup** button + per-connection actions (Configure /
  How to install / Update graph). Optional tools labeled; Kairo never
  auto-installs Gentle/Hermes/Graphify.
- Panel **0.3.3**: every Entry shows resolve buttons in Details (Fix SDD,
  Repair, Update graph, Why optional?). Hermes chip offers **Start Hermes
  gateway**. Conflicts sort first so buttons are visible immediately.
- Panel **0.3.4**: Hermes tip documents `API_SERVER_ENABLED=true` — gateway
  alone without API Server does not expose :8642.
- Check **resolutions[]** contract + panel **0.4.0**: status checks can declare
  clickable fix buttons. For `sdd-core:skills` conflicts:
  - `kairo components diff sdd-core` (read-only)
  - `kairo components adopt sdd-core` (keep disk; record adopted hashes)
  - `kairo components configure sdd-core --overwrite-conflicts` (backup + replace)
  Destructive overwrite asks for a modal confirm in the IDE panel.
- Panel **0.4.1**: adopt/overwrite buttons apply with `--yes` (click = consent).
  Previous `--dry-run` left CONFLICT unchanged after clicking Conservar el mío.
- Panel **0.4.2**: status/connections/terminal use the open workspace folder as
  `cwd`, so graphify-out/ is detected (was falsely "not found" from IDE cwd).

### Fixed

- Cockpit Home opened with focus on the tab bar, so the two Home buttons never
  showed a selection mark and the arrow keys moved between tabs instead. Home
  now starts on the buttons.

### Changed

- Home buttons render as `› [1] Label` with `← Press Enter` on the focused
  option; press `1` / `2` to run a button without arrow navigation.
- Home footer names each key (`1·2 Select · Enter Run · ? Help · Esc Exit`)
  instead of listing bare keys.
- Home shows at most two plain-language needs; the rest collapse into the
  `More info (n)` disclosure, which absorbs the duplicated "n more" line.

## 0.14.0 — 2026-08-07 (Kairo Runtime)

Minor release. Simpler Cockpit, one-command CLI self-update, pnpm for
contributors, and a minimal IDE status panel. Publish tag:
`kairo-runtime-v0.14.0`.

### Added

- Cockpit Home with three tabs (Home · Settings · History) and two clear
  actions (prepare/repair + Configure). Secondary destinations stay in `/`.
- `kairo update`: update the Kairo CLI from npm (`--yes` applies). Workspace
  template refresh stays at `kairo update --scope=workspace`.
- VS Code / Cursor extension scaffold in `packages/kairo-vscode`: status bar +
  explorer tree from `kairo status --json`; sync/doctor/cockpit open a terminal
  (no silent writes). Local VSIX via `npm run package`.

### Changed

- Local development and CI use **pnpm 10.x** (`packageManager` pinned). End-user
  installs and `npm publish` (OIDC Trusted Publishing) stay on npm.
- Install scripts blocked by default (`pnpm.onlyBuiltDependencies: []`);
  `.npmrc` sets `strict-dep-builds` and `minimum-release-age=1440`.

## 0.13.1 — 2026-08-07 (Kairo Runtime)

Patch release. Docs/UX/license polish for npm adoption. Publish tag:
`kairo-runtime-v0.13.1`.

### Changed

- Cockpit Overview: plain-language purpose + one next step; companion system
  dumps moved off the first screen (Details only).
- License: `UNLICENSED` → **MIT** (root `LICENSE`; also `@kal-elsam/harness` bridge).
- npm README trimmed to a short product page; long reference moved under `docs/`.
- `kairo help` shows four day-to-day commands; `kairo help --all` lists the rest.

## 0.13.0 — 2026-08-07 (Kairo Runtime)

Minor release. Obsidian Knowledge Hub: human knowledge surface under `Kairo/`
with consent-gated publish and Cockpit status (no auto-sync). Publish tag:
`kairo-runtime-v0.13.0`.

### Added

- Obsidian vault adapter: absolute vault path only; access limited to `Kairo/`;
  refuses escaping symlinks, `.obsidian`, attachments, and secret basenames.
- Knowledge preview from injectable Engram/Graphify *export* adapters (never
  internal DBs); Markdown proposals with frontmatter + wikilinks.
- Consent-gated publisher: atomic write, backups under `.kairo-backups/`,
  refuse overwrite of manual notes; dry-run / missing consent never writes.
- Knowledge views: projects / decisions / architecture / sessions / reviews
  index helpers + index-note proposals (publish via consent only).
- Cockpit companion `signals.obsidian.vault` + display lines (wide/compact/
  minimal). Unconfigured without absolute `obsidianVaultPath`; no write CTAs.

### Compatibility

- Obsidian is a human UI — not a fourth authority beside Engram/Graphify/Kairo.
- No automatic vault sync; no silent writes.
- Companion overlays remain secondary to governance health/CTA.

## 0.12.0 — 2026-08-07 (Kairo Runtime)

Minor release. Observe-and-recommend companion surfaces: Hermes activity,
local system resources + advisor, pinned agent-skills bundle, and read-only
ecosystem update checks. Publish tag: `kairo-runtime-v0.12.0`.

### Added

- HermesProvider companion: loopback probe, session activity signal, Cockpit
  overlay lines (wide/compact/minimal). Observe-only — no start/stop control.
- Local Resource Advisor: macOS system resource sampling (memory/swap/disk/
  processes), deterministic recommendations, Cockpit display. No mutators.
- Pinned complementary agent-skills component under
  `global-template/components/agent-skills/` (rev `d2478bf0…`).
- Ecosystem Update Advisor (check surface): `loadEcosystemUpdates`,
  `kairo updates check`, companion `signals.ecosystem.updates`, Cockpit
  Updates lines. Read-only — consent-gated apply deferred.

### Compatibility

- Auto-detect only; apply/publish still requires explicit consent.
- Companion overlays remain secondary to governance health/CTA.
- No permanent daemon; no silent writes from these surfaces.

## 0.11.0 — 2026-07-31 (Kairo Runtime)

Minor release. Cockpit visual identity: amber/ice brand palette, borderless
shell composition, responsive ASCII wordmark on Overview, and operational
panel titles with ice focus. Publish tag: `kairo-runtime-v0.11.0`.

### Changed

- Brand theme: amber for brand chrome, ice for interactive focus — replaces
  cyan/magenta nested frames.
- Borderless Cockpit shell: compact header, segmented nav, single-line footer
  without nested panel borders.
- Overview product cover: static Kairo ASCII wordmark beside status on
  wide/compact layouts; textual brand line on minimal.
- Shared `ViewTitle` / section labels on Governance, Activity, Orchestration,
  Usage, Settings, and Alerts with ice focus affordances.
- Loading/error splash colors respect `NO_COLOR` via terminal capabilities.

### Compatibility

- No models, keys, CLI, or public API contract changes.
- Keyboard-first, local, single-user; Ink + React retained.
- `NO_COLOR`, ASCII glyph fallbacks, and existing shell chrome contracts preserved.
- README unchanged for this slice.

## 0.10.0 — 2026-07-31 (Kairo Runtime)

Minor release. Terminal-first Ink UX Control Plane: semantic primitives across
the six primary Cockpit surfaces, Setup, Alerts, and NO_COLOR-safe shell chrome.
Publish tag: `kairo-runtime-v0.10.0`.

### Added

- Semantic Ink primitives (ActionList, Callout, Confirm, Details, Receipt, KeyBar,
  Stepper) with clear ownership: Callout=status · section owns data · footer/KeyBar=keys.
- Six primary surfaces on the shared model: Overview, Governance, Activity,
  Orchestration, Usage, Settings.
- Semantic SetupApp (Detect → Agents → Components → Preview → Confirm) with real
  handoff from Overview setup CTA.
- Semantic Alerts inbox with windowed focus (compact 3 / wide 8); Enter resolve /
  D dismiss unchanged.
- Semantic Settings browse → preview → confirm → receipt (`wroteFiles: false`);
  confirm records intent only — does not install packages.
- Semantic Usage / Tokens: measured budget pairs, profile limits, finite run
  tokenUsage fields only; never invents totals, costs, or savings.

### Changed

- Cockpit shell chrome respects `NO_COLOR` and ASCII glyph fallbacks.
- Progressive disclosure: paths/IDs stay in Details; lists keep domain navigation
  beyond visual caps with honest remainders (`… N more`).

### Compatibility

- Keyboard-first, local, single-user; Ink + React retained.
- Bare `kairo` and explicit CLI commands unchanged.
- Web loopback / `kairo ui` deferred out of this milestone.
- IDEs / Modules / Diagnostics lists and Launch/detail remain legacy string panels
  for a follow-up 0.10.x or next milestone.

## 0.9.0 — 2026-07-30 (Kairo Runtime)

Minor release. Local AI Control Plane: task-oriented Cockpit, alerts inbox,
opt-in monitor, curated Settings. Publish tag: `kairo-runtime-v0.9.0`.

### Added

- Responsive single-panel Cockpit (TopBar + nav strip + main panel + full-width
  footer); wide / compact / minimal; SYSTEM side column retired.
- Six destinations: Overview, Governance, Activity, Orchestration, Usage, Settings.
- Action palette (`/`) for destinations and refresh.
- Alert contracts + store + Cockpit inbox (resolve / dismiss).
- `kairo monitor enable|disable|status|tick` with macOS LaunchAgent autostart;
  drift / orphan / failed runs → alerts; notify only on new claims.
- Settings curated catalog (`pi-usage-widget@0.2.1`, MIT): browse → preview →
  confirm shows an in-session confirmation receipt; does not persist or install
  anything.

### Compatibility

- Keyboard-first, local, single-user; Ink + React retained.
- Monitor autostart is opt-in; unsupported OS degrade without false “installed”.
- Settings confirm shows an in-session receipt only; neither persists nor installs.
- Orchestration / Usage stay summaries; Cockpit does not drive Pi orchestration.

## 0.8.0 — 2026-07-28 (Kairo Runtime)

Minor release. Context Orchestration for Pi: durable DAG, isolated minions,
budgets, cancel cascade, recovery receipts. Publish tag: `kairo-runtime-v0.8.0`.

### Added

- `kairo run --agent pi --strategy orchestrated` with managed minion extension.
- Ephemeral Pi minions (read-only tools, path allowlist, no nested depth > 1).
- Context budgets at 70% compact / 90% stop; task retries (max 2); cascade cancel.
- Durable orchestration state under `~/.harness/runs/<root>/orchestration/state.json`
  and write-once `receipt.json` (secret-free; `recovered` on interrupt).
- Supervisor-injected `KAIRO_ORCH_*` identity; root lineage from persisted state.

### Compatibility

- Orchestrated requires Pi + managed extension; direct strategy unchanged.
- No same-root resume; Cockpit does not drive orchestration in this release.

## 0.7.0 — 2026-07-27 (Kairo Runtime)

Minor release. Bounded native review via explicit Codex or Pi agent, Git-scoped
snapshots, fail-closed limits, secret-free receipts, CLI, and a read-only Reviews
subview inside Cockpit Runs. Publish tag: `kairo-runtime-v0.7.0`.

### Added

- Git snapshot contracts for working-tree / `--base` / `--commit` with fingerprints,
  fail-closed limits, private-path consent, and binary exclusion.
- Atomic write-once receipts under `~/.harness/reviews/<id>/receipt.json` (no prompt,
  diff, or transcript persistence).
- Bounded Codex (`exec review`) and Pi (JSON mode, ephemeral session, tools
  `read,grep,find,ls`) drivers.
- CLI: `kairo review --agent codex|pi` and `kairo reviews list|show` with `--json`
  and `--fail-on high|medium|low`.
- Cockpit Runs hub item **Reviews** with read-only list and receipt detail.
- Public adapter field `reviewCompatible` (true for Codex and Pi; false for Cursor,
  Claude, and OpenCode until audited).

### Compatibility

- One reviewer per run; Codex + Pi only in v1; Git required; `--agent` always explicit.
- No Intelligence routing, auto-fix, background reviews, or dual review.
- Receipts remain secret-free; Cockpit never launches reviews in this release.

## 0.6.0 — 2026-07-21 (Kairo Runtime)

Minor release. First-class Pi managed adapter and auditable runtime while Kairo
remains the control plane. Publish tag: `kairo-runtime-v0.6.0` (leave any legacy
`v0.6.0` tag untouched).

### Added

- Pi managed adapter at `~/.pi/agent/AGENTS.md` with opaque auth and separate
  config-dir vs CLI detection. Setup/status/doctor/sync/uninstall/JSON/Control
  Center now surface five agents.
- Pi in SDD managed/shared destinations: nine skills materialize once under
  `~/.agents/skills` (shared with Cursor/Codex/OpenCode); teaching persona gates
  through the Pi managed AGENTS.md section.
- Engram slug `pi` via official `engram setup pi`. Positive evidence requires
  `settings.json` packages (`npm:gentle-engram`, `npm:pi-mcp-adapter`) and
  `mcp.json` `mcpServers.engram`. Success reports `restart_required`; Pi-installed
  packages remain provider-owned residue on rollback.
- Runtime: `kairo run --agent pi --task "…" [--permissions read-only] [--follow]`
  launches `pi --mode json --no-session`, maps official NDJSON tool/usage/lifecycle
  events without persisting full args/results/secrets, and probes `pi --help` for
  `--mode` / `--no-session` compatibility.

### Compatibility

- Custom `PI_CODING_AGENT_DIR` is out of scope: config plan/apply/uninstall fail
  before writes; runtime launches remain available.
- Auth stays unknown/opaque — Kairo never reads credentials or asserts
  subscription/entitlement/balance.
- Pi is not an Intelligence backend and is never auto-installed.
- Adding `pi` to existing state v4 agent arrays needs no migration.

## 0.5.1 — 2026-07-21 (Kairo Runtime)

Patch release. Atomic JSON replacement for run coordination files so the main
process and detached supervisor never observe truncated state. Publish tag:
`kairo-runtime-v0.5.1`.

### Fixes

- Write `state.json`, `cancel.signal.json`, and `supervisor.lock.json` via
  temp + `O_EXCL` + fsync + atomic rename (cleanup temp on any failure).
- Readers only ever see the previous or next complete JSON; concurrent writers
  leave parseable JSON with no residual temps.
- Preserve in-process write ordering and cancel-signal + fresh read before
  terminal state so `stopRun` against a concurrent supervisor ends `CANCELLED`.

### Compatibility

- No schema, path, event JSONL, handoff, or public API changes.
- Atomic replace only — not distributed locking or compare-and-swap.

## 0.5.0 — 2026-07-20 (Kairo Runtime)

Minor release. Governance-first control plane: read-only scan, evidence-backed
proposals, strict context budgets, Control Center presentation, and confirmed
preview/apply/recovery. Publish tag: `kairo-runtime-v0.5.0`.

### Added

- Control-plane snapshot + Control Center cockpit (health, coverage, CTA, notes).
- Evidence-backed `proposals[]` derived only from status, checks, diff, adapters,
  and policy (no proposal without evidence; optional intelligence absence is neutral).
- Changes preview → confirm → apply → re-scan → receipt/rollback (managed assets only).
- Activity & recovery snapshot restore with safety backups.
- Operational SDD Core: `kairo components configure|verify|rollback sdd-core`
  materializes nine canonical skill directories (`SKILL.md` + `references/contract.md`),
  optional `--persona teaching` per managed agent (`personaAgentIds`, off by default),
  real verify health (`configured|missing|drifted|conflict`), receipts under
  `~/.harness/integrations/sdd-core/`, and bounded rollback that refuses incomplete
  evidence and never clobbers mismatched `afterHash` destinations.
- Lifecycle auto-materialization: when `sdd-core` is selected/installed,
  `install` / `setup` / `sync` / `upgrade` reuse `sdd-core.apply` with
  `preservePersona` (no second consent prompt; teaching never auto-activates).
  Results expose `integrations.sdd` (partial/conflicts/receipt) and aggregated
  `sessionRefreshRequired`.
- SDD state v4: durable `state.sdd` with explicit `personaAgentIds`, tracked files
  (relativePath + skillHash), fail-closed future `stateVersion`, and partial
  receipt reconciliation (track only applied/verified-noop; rollback mutates
  then reconciles even when global `ok=false`).
- Engram Operational Lifecycle: `kairo components configure|rollback engram-memory`
  delegates to official `engram setup <agent>` with dry-run, consent, receipts under
  `~/.harness/integrations/engram/`, and bounded rollback. Supported Engram range
  `>=1.19.0 <2.0.0`; older binaries get upgrade guidance only (no silent update).
  Doctor/status show binary/version and per-agent config evidence; Engram issues
  degrade only `engram-memory`.
- Component Manifest v2: `schemaVersion`, `kind`, `capabilities`, `dependencies`,
  `healthChecks`, with validation (IDs, versions, safe paths, duplicates, cycles)
  and deterministic topological resolution.
- Public component health states (`healthy` / `degraded` / `drifted` / `missing`)
  on `status`, `doctor`, components listing, and JSON (`componentHealth`).
  Engram/Graphify/SDD integration warnings degrade the component without failing
  global doctor when only that component is affected.
- OpenCode Go / Zen as first-class Intelligence backends via `OPENCODE_API_KEY`
  (`opencode-go`, `opencode-zen`) with an explicit transport registry
  (`chat_completions`, `responses`, `runtime`).
- OpenCode CLI runtime backend (`opencode`) for Anthropic/Google models without
  direct HTTP transport, using `opencode run --format json` plus an analysis-only
  preamble (intent signal, not a universal non-mutation guarantee).
- Safe OpenCode evidence: CLI install + `opencode auth list` providers + `/models`
  probe. States distinguish `configured`, `authenticated`,
  `entitlement_unverified`, and `limit_reached` without reading `auth.json` or
  claiming subscription/balance from a key alone.
- Ephemeral `--backend` / `--model` overrides for `intelligence models|route|ask`
  (does not persist `preferredBackend` / `preferredModel`).
- Doctor advisory check for intelligence providers (optional; never fails health).

### Changed

- Context compiler: `stableBudgetTokens` covers AGENTS.md + stable docs as one
  budget; `requestBudgetTokens` is shared across requested files; truncation
  markers stay inside the limit; evidence records `excluded_budget` and usage.
- Control Center / Changes show proposals with severity, destination links, and
  evidence sources (no sensitive dumps; Runs remain secondary).
- Bundled component catalog migrated to Manifest v2; workspace v1 catalogs
  continue to normalize in-memory. SDD catalog assets ship full skill directories
  (including `references/`) plus `personas/teaching.md`.
- SDD configure/rollback use the shared apply-confirmation policy: non-interactive
  apply without `--json` requires `--yes`/`--confirm`/`--no-preflight`; `--json`
  skips the prompt/consent gate. Conflicts are never overwritten.
- Default cloud routing precedence: Ollama → OpenCode Go → OpenCode Zen →
  OpenRouter. Go limit failures never auto-spend Zen credits.
- Health guidance treats API-key presence as configured credentials, not proven
  authentication, and recommends Ollama, OpenCode CLI, `OPENCODE_API_KEY`, and
  `OPENROUTER_API_KEY`.
- Engram and Graphify remain external integrations: proposals only when config,
  version, or freshness evidence exists; never claim active runtime.

### Compatibility

- Additive snapshot/context fields only (`proposals`, budget usage,
  `excluded_budget`). Existing CLI commands and state formats remain compatible.
- No autonomous writes; preview/apply still require confirmation.

## 0.4.3 — 2026-07-13

Patch release. Fix System health crash on real profile.sources.

### Fixes

- Format `profile.sources` from the real `{ global, project }` contract as
  `global`, `project`, or `none` instead of calling `.join()` on the object.

### Compatibility

- Runtime, commands, and persisted formats unchanged.

## 0.4.2 — 2026-07-13

Patch release. Prefer launchable agents over missing global-state markers in Home CTA.

### Fixes

- Home readiness/NEXT prefer New run whenever any agent is launchable, even if
  `~/.harness/state.json` is absent or `diagnostics.detected` is still 0.

### Compatibility

- Runtime, commands, and persisted formats unchanged.

## 0.4.1 — 2026-07-13

Patch release. Prefer launchable agents over empty diagnostics.detected in Home readiness/CTA.

### Fixes

- Home readiness and NEXT treat launchable agents as ready-to-work even when `diagnostics.detected` is still 0.

### Compatibility

- Runtime, commands, and persisted formats unchanged.

## 0.4.0 — 2026-07-13

Minor release. Informative Home and clearer cockpit navigation.

### Features

- Replace Overview/Mission Control with Home that explains Kairo, derives readiness
  (`Needs setup` / `Needs attention` / `Limited` / `Ready to work`), and recommends a
  real next action with an Enter destination.
- Prefer **New run** when any agent is launchable; missing intelligence is an optional
  limitation, not a blocker.
- Rename navigation: Home, Running now, History, Agents, New run, System health — with
  contextual descriptions, status summaries, and selected ≠ currently open section.
- System health separates agents, intelligence, authentication, and configuration.
- Readable recent/active run lines; empty states explain absence and suggest next steps.
- Wide/compact/minimal preserve critical Home information; list windowing covers agents
  and diagnostics; load errors offer `R Retry` while Esc remains available.

### Compatibility

- Internal view ids, explicit commands, runtime, profiles, and run formats are unchanged.
- UI copy remains English. `NO_COLOR`, `HARNESS_ASCII=1`, and `HARNESS_INK=0` stay supported.

### Docs

- Quick Start describes Home, renamed navigation, and layout parity.

## 0.3.1 — 2026-07-13

Patch release. Predictable cockpit navigation focus and contextual footer hints.

### Fixes

- Informational views (Overview, Diagnostics, Providers, Help) keep navigation focus
  so ↑↓/Enter switch sections without requiring Tab.
- Esc returns deterministically: nested run detail → list → Overview → exit.
- Tab only switches regions when content is interactive (runs lists, launch).
- Footer lists only keys that work in the current context.

### Compatibility

- Runtime, persisted formats, and explicit commands are unchanged.

## 0.3.0 — 2026-07-13

Minor release. Full-screen responsive cockpit TUI for interactive shell and setup.

### Features

- Idempotent alternate-screen session across onboarding → setup → cockpit, with
  restore on normal exit, Ctrl+C, SIGTERM, SIGHUP, and errors.
- Deep-space cockpit shell: navigation, mission control, and system strip with
  textual status labels (never color-only).
- Responsive layouts: wide (≥100×28), compact (≥72×20), minimal (60–71 or short),
  live resize, truncated lists with `… more`; `<60` columns keep the explicit TTY gate.
- Region navigation: arrows within a region, Tab between regions, Enter to open,
  Esc to return (exit only from Home), `R` refresh, `C` cancel, `?` help.
- Setup Ink UI shares the cockpit theme/panel language without changing setup logic.

### Compatibility

- Bare `kairo` routing, `kairo shell`, setup flags, explicit commands, JSON, and
  non-TTY flows are unchanged. `state.json`, profiles, and run formats are unchanged.
- `NO_COLOR`, limited Unicode (`HARNESS_ASCII=1`), and `HARNESS_INK=0` remain supported.
- Direct dependency: `ansi-escapes`.

### Docs

- Quick Start and help describe the cockpit, breakpoints, and keybindings.

## 0.2.3 — 2026-07-13

Patch release. First-run onboarding and guided returning dashboard.

### Features

- Bare interactive `kairo` routes by `~/.harness/state.json`: missing → onboarding
  (welcome → diagnosis → confirmed setup) then dashboard; present → operations dashboard.
- Dashboard shows a stable purpose line and a contextual next step (configure,
  enable intelligence, launch a run, or review problems).
- Explicit commands, setup flags, and non-TTY flows keep prior behavior.

### Docs

- Quick Start and `--help` describe first-run vs returning routing.

## 0.2.2 — 2026-07-10

Minor release. Kairo Runtime MVP: launch, supervise, and audit agent CLI runs with
privacy-first persistence and cross-process supervision.

### Features

- CLI: `kairo run`, `kairo runs list|show|stop` with `--no-wait`, `--model`, and opt-in transcript capture.
- Execution adapters for Cursor, Codex, and Claude Code; OpenCode inspect-only in v1.
- Persisted audit trail under `~/.harness/runs/<runId>/` (`state.json`, `events.jsonl`).
- Detached supervisor via `spawn` (no fork IPC); `starting` grace for cross-process recover.
- TUI operations dashboard with multi-step launch wizard (agent, task, model, permissions).
- Smoke script: `scripts/runtime-mvp-smoke.sh` with `SMOKE_MODEL` override.

### Security

- Task content is not stored in audit artifacts; only `taskDigest` + `taskLength`.
- Ephemeral `handoff.json` is consumed or cleaned on cancel, fail, or recover.

## 0.2.1 — 2026-07-10

Patch release. Fixes the orchestrator Diagnostics menu entry so it opens a
dedicated read-only view instead of silently staying on Home.

### Fixes

- Orchestrator **Diagnostics** maps to a `DIAGNOSTICS` view with summary, intelligence
  availability, agent capabilities, and recommendations.
- Home keeps the compact snapshot; `Esc` still returns to the menu from subviews.
- Menu navigation uses shared pure helpers covered by `test/orchestrator-state.test.js`.

## 0.2.0 — 2026-07-09

Minor release. Harness Engineering intelligence layer: governed project context,
local-first backends, cloud opt-in, token budgets, and provider-neutral routing.

### Features

- Pluggable intelligence backends: Ollama (local) and OpenRouter (`openrouter/free` candidate).
- Custom OpenAI-compatible HTTP providers via profile `customProviders` (`baseUrl` + `apiKeyEnv` only).
- Context compiler builds evidence-based `ContextPack` (stable + per-request) without dumping the repo.
- Routing prefers user overrides, then Ollama, then OpenRouter free after explicit cloud consent.
- Privacy gates: private paths excluded by default; cloud invoke requires consent + confirmation.
- Token budgets and usage telemetry (input/output/cached/model/fallback).
- CLI: `kairo intelligence status|models|context|route|ask`.
- Orchestrator shell menu includes Intelligence diagnostics.
- Profile fields: `preferredBackend`, `preferredModel`, `cloudConsent`, token budgets, `customProviders`.

### Security

- Credentials are read only from environment variables (`OPENROUTER_API_KEY`, `OLLAMA_HOST`, named `apiKeyEnv`).
- Profiles and disk state never store API keys, tokens, or secrets.
- Without a backend or consent, Kairo remains in diagnostics/configuration mode.
- Remote custom providers cannot use `apiKeyEnv` in 0.2.0, preventing a project profile from redirecting a bearer credential to an arbitrary host.

### Notes

- `openrouter/free` is a dynamic router candidate, not a permanently hardcoded model lock.
- Kairo owns reasoning governance; providers only supply inference.
- Agent CLI capability registry from 0.1.5 remains unchanged for setup/install/status/doctor.
- Deferred to 0.2.1 (MEDIUM): broader secret-key coverage (`accessKey`, `awsAccessKeyId`,
  `passwd`); tighten link-local / metadata host classification in `customProviders` baseUrl
  validation (`169.254.0.0/16`).

## 0.1.5 — 2026-07-09

Minor release. Interactive orchestrator foundation: shell, diagnostics, capability
registry, and profile resolution without changing the safe-by-default confirmation model.

### Features

- Bare `kairo` opens an interactive orchestrator shell on capable TTY sessions.
- `kairo orchestrator [--json]` exposes read-only capability diagnostics.
- Capability registry probes installed agent CLIs and reports availability states.
- Global and project profile resolution for coordinator routing preferences.
- Action planner with human confirmation for sensitive setup operations.

### Fixes

- `resolveSuggestedInvocation()` accepts injectable `env` for package-manager detection;
  tests no longer mutate global `process.env`.

### Notes

- Does not yet expose model-ID discovery or full Harness Engineering governance (0.2.0).
- Kairo never stores tokens or credentials.

## 0.1.4 — 2026-07-09

Patch release. Fixes public installer smoke for Kairo Runtime versions.

### Fixes

- `install-script-url` resolves `0.1.x` versions to `kairo-runtime-v*` tags instead of legacy `v*`.
- Legacy `@kal-elsam/harness` tags (`0.29.x` and above) still use `v*` refs.
- `install.sh` runs `npm install -g --force` so bootstrap upgrades replace legacy global bins safely.

## 0.1.3 — 2026-07-09

Patch release. Adds opt-in Engram and Graphify components for persistent memory and
context-graph workflows.

### Features

- Bundled opt-in components: `engram-memory` and `graphify-context` (not enabled by default).
- Install with `kairo setup --components orchestrator,sdd-core,engram-memory,graphify-context`.
- Managed sections and contract assets under `~/.harness/components/`.
- Non-invasive doctor/status checks for Engram MCP availability and Graphify CLI/graph freshness.
- Authority order documented: user > AGENTS.md > repo docs > Engram > Graphify.

### Notes

- Does not auto-install Engram, Graphify, MCP servers, or git hooks.
- Kairo remains the coordinator; the repository stays the source of truth.

## 0.1.2 — 2026-07-08

Patch release. Bootstrap installer now installs the global `kairo` CLI.

### Fixes

- `install.sh` runs `npm install -g @kal-elsam/kairo-runtime` before setup so
  `kairo status` works immediately after install.
- Post-install next steps and README use `kairo` as the primary command.
- Installer smoke tests verify `kairo` from npm global bin instead of `npx`.

## 0.1.0 — 2026-07-07

First public release of **Kairo Runtime** under `@kal-elsam/kairo-runtime`.

### Rebrand

- Product identity: Kairo Runtime — Local Agent Operating System.
- Preferred CLI: `kairo` and `kairo-runtime`.
- Legacy CLI aliases retained: `harness`, `agentic-harness`, `sgs-harness`, `harness-sgs`.
- Legacy state paths unchanged: `~/.harness`, `HARNESS_HOME`, `harness:managed:*`.
- Command headers and setup copy use Kairo Runtime branding.
- Bridge package `@kal-elsam/harness` remains out of scope for this release.

## 0.29.1 — 2026-07-07

Patch release. Fixes Ink setup preview hang and release provenance checks.

### Fixes

- Ink `Plan preview` no longer stalls indefinitely on "Building preview…" when the
  preview effect re-runs after setting `previewLoading`.
- `release:published` accepts `origin/main` ahead of the published tag/commit as long
  as main contains the release `gitHead`.

## 0.29.0 — 2026-07-07

Minor release. Ink setup opens with a branded splash screen before agent detection.

### Splash screen

- New `SPLASH` step precedes agent detection in the Ink setup flow.
- Full ASCII `HARNESS` logo with tagline `Agent Engineering Platform`, subtitle
  `Local Agent Operating System`, and `Press Enter to continue` hint.
- Narrow terminals automatically use a compact logo variant.
- `Enter` advances to detection; `Esc` cancels as before.
- `--simple`, non-TTY/CI, and `--yes`/`--confirm` paths are unchanged (no splash).

## 0.28.0 — 2026-07-07

Minor release. Interactive setup uses Ink for a full terminal UI.

### Ink setup experience

- Bare `harness` / `harness setup` in a TTY opens an Ink app: header, agent cards,
  visual selectors, plan preview, confirmation, and branded success output.
- `harness setup --simple` keeps the Clack prompt flow; dumb terminals fall back
  to Clack automatically.
- Brand tokens from `src/global/brand/` are reused; no duplicated style system.
- `--json`, non-TTY/CI, `--yes`, `--confirm`, `--dry-run`, and explicit flags
  keep the existing textual engines unchanged.

### Dependencies

- Added `ink` and `react` for the interactive setup renderer.

## 0.27.0 — 2026-07-07

Minor release. Premium terminal identity for the interactive setup wizard.

### Brand layer

- New `src/global/brand/` tokens: name, tagline, agent labels (Cursor, Codex,
  OpenCode, Claude Code), and semantic colors (success, warning, danger, muted,
  accent).
- New `src/global/clack/theme.js` formats splash, agent detection card, plan
  preview, and result summary for the Clack wizard.

### Setup wizard UX

- Intro: `HARNESS — Local Agent Operating System` with compact welcome splash.
- Agent detection card with human hints (`ready`, `not detected`, `managed later`).
- Plan preview grouped into Agents, Components, Managed writes, and Preserved
  content — less technical noise on the happy path.
- Non-TTY, `--json`, `--yes`, and explicit flags keep the existing textual CLI.

## 0.26.0 — 2026-07-07

Minor release. Interactive setup now uses `@clack/prompts` instead of the homemade TUI.

### Setup wizard (Clack)

- `harness` / `harness setup` in a TTY opens a polished Clack wizard: intro branding,
  agent detection, multiselect for agents/components, managed-change preview, and
  explicit confirmation.
- `--json`, non-TTY/CI, `--yes`, `--confirm`, `--dry-run`, and explicit
  `--agents` / `--components` flags keep the existing non-interactive flow.
- Removed the custom TUI in `src/global/tui/*` (key-reader, ANSI paint, multi-select).
- **Node.js** minimum is now `>=20.12.0` (`@clack/prompts` requirement).

## 0.25.0 — 2026-07-07

Minor release. Bare `harness` is now the recommended interactive entrypoint.

### Default entrypoint

- `harness` with no subcommand routes to `harness setup` (interactive TUI in a TTY).
- `harness --dry-run` previews the setup plan without writing agent configs or
  `~/.harness` state.
- `harness install` remains the explicit technical path for CI, scripts, and
  non-interactive configure.
- `harness --scope=workspace` still routes to workspace `init` (legacy opt-in).

## 0.24.0 — 2026-07-07

Minor release. Interactive TUI for `harness setup`.

### Setup TUI

- `harness setup` opens a step-by-step terminal UI in interactive terminals.
- Non-TTY, flags (`--yes`, `--confirm`, `--agents`, `--components`), and dumb
  terminals keep the existing textual CLI flow.
- TUI reuses detect/plan/apply logic; preview shows managed markers, paths, and
  planned changes before writes.

## 0.23.1 — 2026-07-06

Patch release. Terminal UX polish with no write-behavior changes.

### Terminal UX

- Dry-run output now says `Backups planned` instead of `Backups` in setup/install
  plans and sync repair previews.
- `harness help` lists all current `--json` supported commands and points long
  examples to README.md (less noise in the main help screen).
- New `npm run ux:smoke` script captures and validates key terminal flows:
  help, setup dry-run, status (missing/ok/drift), sync dry-run, history, report,
  and common error messages.

## 0.23.0 — 2026-07-06

Minor release. Read-only diagnostics report for local support bundles.

### Diagnostics report

- New `harness report` command combines CLI version, adapters, effective policy,
  status summary, diff/drift preview, and recent history in one read-only bundle.
- `harness report --json` emits a stable envelope for CI and tooling.
- `harness report --out <file>` writes only to the explicit user path (never
  `~/.harness` by default); human text or JSON depending on flags.
- `harness report --limit <n>` controls how many history events are included
  (default 20).
- Corrupt `history.jsonl` lines surface as warnings without failing the report.
- No telemetry, no config writes, no full config contents — paths, states, and
  managed section summaries only.

## 0.22.0 — 2026-07-06

Minor release. History querying and last-operation UX for the audit log.

### History querying

- `harness history` adds read-only filters: `--command`, `--action`, and `--limit`.
- New `harness history last` shows the most recent matching event (`--json` supported).
- Filters combine before `--limit` (most recent N of the filtered set).
- `history last` with no entries exits 0 and reports a clear empty state.
- All history queries are read-only; `history.jsonl` stays append-only.

## 0.21.0 — 2026-07-06

Minor release. Local operation history / audit log for managed commands.

### Operation history / audit log

- New append-only audit file: `~/.harness/history.jsonl` (one JSON object per line).
- New `harness history` command with `--json` and `--limit <n>`.
- Records managed operations: `setup`, `sync`, `upgrade`, `rollback --apply`,
  `uninstall`, `policy set`, and `policy reset`.
- Each event captures timestamp, command, action, wrote, dryRun, policy,
  consentSource, agents, components, checksBefore/checksAfter when applicable,
  backupsCreated, snapshotsUsed (rollback), and cliVersion.
- `--dry-run` and upgrade preview do not write `~/.harness` or history entries;
  persistent audit starts on real apply, interactive cancellation, rollback apply,
  uninstall, or policy changes.
- Cancelled interactive operations log `action: cancelled`.
- Consent failures before writes do not create history entries.
- Corrupt lines in `history.jsonl` are skipped with warnings; valid events still display.

## 0.20.0 — 2026-07-06

Minor release. Policy visibility and consent audit in control-plane output.

### Policy visibility and consent audit

- `harness status` prints a `Policy` section and `status --json` adds a stable
  `policy` field (`source`, `profile`, `applyMode`, `preflight`, agents,
  components, path).
- `harness explain` includes effective policy and `~/.harness/policy.json` path.
- `setup`, `sync`, and `upgrade` preflight output shows `Consent source` and
  `Policy profile` without changing 0.19.0 write behavior.
- `harness policy --json` keeps backward compatibility and adds `effective`.
- Without a policy file, output clearly reports defaults / no policy file.

## 0.19.0 — 2026-07-06

Minor release. Local policy profiles for setup, sync, and upgrade.

### Local policy profiles

- New `harness policy` command to view and edit operation preferences stored in
  `~/.harness/policy.json` (`policy --json`, `policy set <key> <value>`,
  `policy reset`).
- Supported profiles: `safe` (interactive prompt), `ci` and `fast` (apply via
  policy consent with preflight, no prompt).
- Safe defaults when a policy file exists: `applyMode: prompt`, `preflight: true`,
  `agents: detected`, `components: [orchestrator, sdd-core]`.
- Precedence: CLI flags override policy; policy overrides internal defaults.
- Without a policy file, 0.18.0 behavior is unchanged.
- `policy reset` removes only `policy.json`; state, adapters, and components are
  preserved.

## 0.18.0 — 2026-07-06

Minor release. Explicit apply confirmation in interactive terminals.

### Apply confirmation policy

- Interactive terminals now show managed preflight and prompt before applying
  `setup --yes`, `sync`, and `upgrade --yes`.
- Non-interactive mode requires `--yes`, `--confirm`, or `--no-preflight` before writes.
- `setup --confirm` applies with preflight and no prompt using defaults or explicit flags.
- Non-interactive `harness setup` without consent flags is rejected before writing state.
- New `--confirm` applies after preflight without an interactive prompt.
- `--json` and `--dry-run` behavior unchanged.

## 0.17.0 — 2026-07-06

Minor release. Managed preflight summary before apply commands.

### Preflight diff before apply

- `harness setup --yes`, `harness sync`, and `harness upgrade --yes` now print a
  managed preflight summary (planned creates/updates/repairs, managed markers, and
  user-owned preserved content) immediately before writing configs or state.
- New `--no-preflight` skips the extra output for CI and trusted scripts.
- `harness diff`, `--dry-run`, and `--json` behavior unchanged.

## 0.16.0 — 2026-07-06

Minor release. Read-only managed diff preview before apply commands.

### Managed diff preview

- New `harness diff` and `harness diff --json` preview missing/stale assets and
  managed sections that `harness sync` would repair.
- Without state, recommends `harness setup --dry-run`.
- Healthy ecosystems report no managed changes; user-owned content outside markers
  is reported as preserved.
- Read-only: never writes configs or `~/.harness` state.

## 0.15.0 — 2026-07-06

Minor release. Read-only audit command for managed ecosystem changes.

### Explain / audit managed changes

- New `harness explain` and `harness explain --json` show managed adapters, config
  files, installed components, backups, managed markers, and user-owned preserved
  content outside Harness markers.
- Read-only: never writes agent configs or `~/.harness` state.

## 0.14.2 — 2026-07-06

Patch release. Ships the installer smoke fix from `e62b25a` in the npm tarball.

### Fix

- `scripts/installer-smoke-test.sh` runs from an isolated temp workspace so `npx` does
  not resolve the monorepo package when validating post-publish from the harness repo.

## 0.14.1 — 2026-07-06

Patch release. Post-publish smoke for the one-liner installer path.

### Installer smoke

- New `scripts/installer-smoke-test.sh` validates the real user flow:
  `curl .../install.sh | sh` with isolated `HARNESS_HOME` and a temporary npm cache.
- Preview (`--version <x>`) must not write `~/.harness`.
- Apply (`--yes --agents all`) must reach `status --json` with `overall=ok` and clean
  uninstall of managed sections.
- Run manually after publish: `npm run smoke:installer -- --version x.y.z`.

## 0.14.0 — 2026-07-06

Minor release. Installer post-apply guidance and a safe `harness upgrade` command.

### Installer status + upgrade UX

- After `install.sh --yes`, next steps now highlight `harness status`, `harness sync`,
  and `npx @kal-elsam/harness@latest setup --yes`.
- New `harness upgrade --dry-run` previews convergence with the installed CLI and shows
  the latest npm command without writing configs.
- `harness upgrade --yes` applies only with an explicit flag (no silent auto-update).

## 0.13.0 — 2026-07-06

Minor release. Bootstrap installer can apply setup explicitly while keeping the
safe default preview.

### Bootstrap apply mode

- `scripts/install.sh` default unchanged: ends with `harness setup --dry-run`.
- Explicit apply: `curl ... | sh -s -- --yes` runs `harness setup --yes`.
- Passthrough to setup: `--version`, `--agents`, `--components`,
  `--no-default-components`.
- Security unchanged: no `sudo`, no shell profiles, no AI app installation — only
  managed sections.

### Recommended entry

```bash
curl -fsSL https://raw.githubusercontent.com/Kal-elSam/harness/main/scripts/install.sh | sh
curl -fsSL https://raw.githubusercontent.com/Kal-elSam/harness/main/scripts/install.sh | sh -s -- --yes
```

## 0.12.1 — 2026-07-04

Patch release. Fixes registry smoke validation for the adapter matrix.

### Fix

- `scripts/registry-smoke-test.sh` sorts expected adapter ids before comparing
  managed agents, so post-publish smoke passes reliably.

## 0.12.0 — 2026-07-04

Minor release. Adapter matrix confidence for Cursor, Codex, OpenCode, and Claude Code.

### Adapter matrix

- `harness adapters` and `harness adapters --json` show the official supported
  adapter matrix: `id`, `label`, `rootDir`, `configFile`, `detected`, `managed`,
  `managedTargets`.
- Harness does not install Cursor/Codex/OpenCode/Claude; it configures managed
  sections in their config files only.

### Explicit all-agents selection

- `harness setup --agents all` and `harness install --agents all` force all four
  supported adapters, even when some roots are not detected.
- Default unchanged: detected agents when present, safe fallback to all when none
  are detected.

### Registry smoke

- Creates all four agent roots and validates `adapters --json`, `status --json`,
  drift repair (including OpenCode), and `uninstall`.

## 0.11.0 — 2026-07-04

Minor release. Product-style bootstrap installer UX. npm remains the distribution
mechanism; users enter through a one-liner that runs `harness`.

### Bootstrap installer

- Public script: `scripts/install.sh`
- One-liner:
  `curl -fsSL https://raw.githubusercontent.com/Kal-elSam/harness/main/scripts/install.sh | sh`
- Detects Node/npm, prints the plan, runs `@kal-elsam/harness` via `npx` or
  `npm exec`, and finishes with `harness setup --dry-run`.
- `--dry-run` prints the plan without downloading or executing the package.
- Safe by design: no `sudo`, no shell profile changes, no agent config or
  `~/.harness` writes (preview only). Clear errors when Node/npm are missing.

### Version docs

- `harness --version` and README/help document installed vs published version.
- Update path: `npx @kal-elsam/harness@latest sync`.

### Recommended entry

```bash
curl -fsSL https://raw.githubusercontent.com/Kal-elSam/harness/main/scripts/install.sh | sh
npx @kal-elsam/harness setup
npx @kal-elsam/harness status
```

## 0.10.0 — 2026-07-04

Minor release. Machine-readable control-plane output and registry smoke parity
with the recommended `setup` / `status` / `sync` flow.

### JSON output

- `harness status --json`, `harness sync --dry-run --json`, and `harness doctor --json`
  emit a stable envelope for CI, tooling, and debugging.
- Stable fields: `ok`, `overall`, `agents`, `components`, `checks`, `backups`,
  `nextAction`, `cliVersion`.
- Human-readable output remains the default.
- Exit codes are unchanged: non-zero when the ecosystem is not healthy.

### Registry smoke

- `scripts/registry-smoke-test.sh` exercises `setup --dry-run`, `setup --yes`,
  `status`, drift simulation, `sync`, `status --json` (expects `overall=ok`),
  and `uninstall`.

### Docs / messaging

- Primary day-to-day repair path is `harness sync`; `update` remains a technical alias.
- Doctor and managed-section guidance point at `sync` instead of `update`.

### Recommended flow

```bash
harness setup
harness status
harness sync
harness status --json
```

## 0.9.0 — 2026-07-03

Minor release. Adds `harness sync` as the primary convergence command.

### Sync command

- `harness sync` detects managed state, repairs drift/missing/stale with the same
  safe engine as `update`, and prints a status summary.
- `harness sync --dry-run` reports planned repairs without writing.
- No global state → recommends `harness setup` and writes nothing.
- Already OK → writes nothing.
- `update` remains as a technical/compatibility alias; `sync` is the day-to-day UX.

### Recommended flow

```bash
harness setup
harness status
harness sync
```

## 0.8.0 — 2026-07-03

Minor release. Product pivot to a local AI ecosystem configurator, plus portable
workspace component pack/import.

### Terminal setup & control plane

- `harness setup --dry-run` is the recommended entry: detects Cursor/Codex/OpenCode/Claude,
  prints the agent-global plan, writes nothing, never touches the workspace.
- `harness setup` applies the same safe agent-global result as `harness install`.
- `harness status` control plane: detected agents, installed components, ok/missing/stale,
  backups, and next action (`install`, `doctor`, `update`, `rollback`).
- Non-interactive install remains: `harness install --agents … --components …`.
- Workspace install is opt-in/legacy (`--scope=workspace`); agent-global is the primary path.
- Mental model: Harness is the local configurator/orchestrator. npm is distribution only.
  Terminal UX prioritizes clear non-interactive modes (Pi-inspired clarity, no Pi runtime).

### Advanced: component distribution

- `harness components pack <id> --out <file>` builds a `.tgz` with a one-component
  `catalog.json` and declared assets only.
- `harness components import <file>` installs into `.harness/components/` of the current
  workspace without touching `~/.harness` or running package scripts.
- Import refuses overwrites, bundled IDs, path traversal, symlinks, and undeclared assets.
- Pack/import is an advanced capability, not the product identity.

### Primary flow

```bash
harness setup --dry-run
harness setup
harness status
harness install --agents cursor,codex --components orchestrator,sdd-core
```

## 0.7.0 — 2026-07-03

Minor release. Adds public authoring commands for workspace components.

### Component authoring CLI

- `harness components validate [--cwd <path>]` validates `.harness/components/catalog.json`
  with the same loader used by install/doctor.
- `harness components init <id> --label "<label>"` scaffolds catalog entry, component directory,
  and `README.md` (`version: "0.1.0"`).
- Does not overwrite existing IDs, rejects bundled IDs, and never writes to `~/.harness`.

### Authoring flow

```bash
harness components init team-rules --label "Team Rules"
# edit .harness/components/team-rules/README.md
harness components validate
harness install --components team-rules
```

## 0.6.0 — 2026-07-03

Minor release. Adds opt-in workspace component sources for local custom components.

### Workspace component catalog

- Optional workspace catalog at `.harness/components/catalog.json` with assets under
  `.harness/components/<component-id>/`.
- `harness components` lists bundled and workspace components separately.
- `harness install --components <ids>` resolves bundled and workspace IDs from the current cwd.
- Workspace components use a generic managed section (label, installed assets, optional instructions).

### Validation and safety

- Workspace IDs must be unique and cannot override bundled components.
- Asset paths must be relative, stay inside the component directory, exist on disk, and cannot
  escape the workspace via symlinks.
- `doctor` detects drift for installed workspace assets; `uninstall` removes copied assets and
  managed sections.

## 0.5.0 — 2026-07-03 (legacy `@kal-elsam/harness` package)

Historical minor release under the legacy package name (not Kairo Runtime 0.5.0).
Adds a public component catalog and inspection command.

### Component catalog

- Bundled components are declared in `global-template/components/catalog.json`
  (id, label, version, defaults, asset files, adapter hints).
- `component-registry.js` loads from the catalog instead of hardcoded imports.
- Default install still ships `orchestrator` and `sdd-core`; existing state remains valid.

### New command

- `harness components` lists bundled components, defaults, assets, and adapter hints.

### Node compatibility

- Catalog loader uses `readFileSync` + `JSON.parse` for Node `>=18.18` compliance.
- CI matrix includes Node 18.

## 0.4.2 — 2026-07-03

Patch release. Release confidence tooling only; no harness CLI behavior changes.

### Registry install verification

- Added `npm run smoke:registry` to install `@kal-elsam/harness` from the npm
  registry in an isolated temp workspace and exercise the published CLI.
- Documented post-publish steps: `release:published` and `smoke:registry`.

### Release provenance

- Attribution guard supports `--range` for CI/PR scans.
- Added `npm run release:published` to verify npm `gitHead`, tags, and `origin/main`.
- Published tarball now includes `scripts/` used by npm release/smoke commands.
- CI and publish workflows run attribution checks; publish runs `release:check` before `npm publish`.

## 0.4.1 — 2026-07-03

Corrective release. No functional changes from `0.4.0`.

- Release metadata and process hardening.
- Documented prohibition on `Co-authored-by` / AI attribution in release commits.
- Added `npm run release:check` to fail when `HEAD` contains attribution trailers.

## 0.4.0 — 2026-07-03

### Agent-global default install

- `harness install` defaults to `agent-global` scope: configures local agent roots
  (Cursor, Codex, OpenCode, Claude) under `~/.harness` without touching project
  files.
- Managed marker sections in agent configs with backup-before-change safety.
- `HARNESS_HOME` override for sandboxed installs and testing.

### Adapter contract

- Unified adapter registry with detection, planning, and managed config targets.
- Explicit `--agents` / `--adapters` selection; falls back to all supported
  agents when none are detected locally.

### Component system

- Pluggable components with `orchestrator` and `sdd-core` installed by default.
- `--components` selection and `--no-default-components` for core-only installs.
- Component assets under `~/.harness/components/` with managed sections in agent
  configs.

### Drift detection and safe sync

- `harness doctor` detects missing assets, stale hashes, and drifted managed
  sections; exits non-zero on failure.
- `harness update` repairs managed drift without overwriting user-owned content
  outside harness markers.

### Backup and rollback

- `harness backups` lists config snapshots under `~/.harness/backups/`.
- `harness rollback --to <snapshot>` previews restores (dry-run by default).
- `harness rollback --to <snapshot> --apply` restores backed-up configs with a
  safety snapshot before overwriting existing files.

### Smoke and release hardening

- `npm run smoke` validates the packed tarball (not just source) end to end.
- CI and publish workflows require smoke tests before release.
- Publish workflow runs smoke before `npm publish` via npm Trusted Publishing.
